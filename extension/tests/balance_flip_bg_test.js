/* 后台集成测试：sim:arb-config / sim:arb-prices（离线 mock fetch + chrome.storage）
 * 运行：node tests/balance_flip_bg_test.js
 */
'use strict';
const assert = require('assert');
const path = require('path');

global.self = global;
global.importScripts = () => {};
require('../balance-flip.js');

const localStore = {};
const syncStore = {};
let onChangedCb = null;
let onMessageCb = null;

function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
let hangSync = false;
let noopLocalSet = false;
function area(store, opts) {
  opts = opts || {};
  return {
    get(keys, cb) {
      if (opts.hang && opts.hang()) return;
      const out = {};
      (Array.isArray(keys) ? keys : [keys]).forEach(k => { if (k in store) out[k] = clone(store[k]); });
      setTimeout(() => cb && cb(out), 0);
    },
    set(obj, cb) {
      if (opts.noop && opts.noop()) { setTimeout(() => cb && cb(), 0); return; }
      Object.keys(obj).forEach(k => { store[k] = clone(obj[k]); });
      setTimeout(() => cb && cb(), 0);
    },
    remove(k, cb) {
      delete store[k];
      setTimeout(() => cb && cb(), 0);
    },
  };
}
global.chrome = {
  storage: {
    local: area(localStore, { noop: () => noopLocalSet }),
    sync: area(syncStore, { hang: () => hangSync }),
    session: area({}),
    onChanged: { addListener(fn) { onChangedCb = fn; } },
  },
  runtime: {
    getPlatformInfo() {}, lastError: null,
    onInstalled: { addListener() {} }, onStartup: { addListener() {} },
    onMessage: { addListener(fn) { onMessageCb = fn; } },
  },
  alarms: { create() {}, clear() {}, onAlarm: { addListener() {} } },
  tabs: { sendMessage() {}, onRemoved: { addListener() {} } },
  notifications: { onClicked: { addListener() {} }, create() {}, clear() {} },
};

const seen = [];
let failCsqAuth = false;
global.fetch = async (url, opts) => {
  url = String(url);
  seen.push({ url, opts });
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  if (url.includes('open.er-api.com')) return json({ rates: { UAH: 40, CNY: 1 } });
  if (url.includes('api.csqaq.com')) {
    if (failCsqAuth) return json({ code: 401, msg: 'bad token' }, 401);
    const b = JSON.parse(opts.body);
    if (b.page_index === 1) {
      return json({ code: 200, data: [{
        market_hash_name: 'Item X', name: '物品 X',
        buff_sell_price: '100', buff_sell_num: '30',
        yyyp_sell_price: '105', yyyp_sell_num: '8',
        steam_sell_price: '130', steam_buy_price: '120',
      }] });
    }
    if (b.page_index === 2) {
      return json({ code: 200, data: [{
        market_hash_name: 'Left Wheel Case', name: '左轮武器箱',
        buff_sell_price: '13.82', buff_sell_num: '3442',
        yyyp_sell_price: '0', yyyp_sell_num: '0',
        steam_sell_price: '19.5', steam_buy_price: '18.42',
      }] });
    }
    return json({ code: 200, data: [] });
  }
  if (url.includes('open.steamdt.com')) {
    assert.strictEqual(opts.headers.Authorization, 'Bearer SDK');
    return json({ success: true, data: [{ marketHashName: 'Item X', dataList: [{ platform: 'BUFF', sellPrice: '99', sellCount: 7 }] }] });
  }
  throw new Error('unexpected fetch ' + url);
};

require('../background.js');

const send = (msg) => new Promise((resolve) => onMessageCb(msg, {}, resolve));
async function waitCsDone() {
  for (let i = 0; i < 40; i++) {
    const snap = await send({ type: 'sim:arb-prices', source: 'csqaq', currencyName: 'UAH', priceUnit: 1, peek: true });
    if (snap && snap.ok && !snap.loading) return snap;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('CSQAQ 分页抓取超时');
}

(async () => {
  // 1. 未配置状态：不返回明文
  let r = await send({ type: 'sim:arb-config' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.configured, { csqaq: false, steamdt: false });
  assert.ok(!('csqaqToken' in r));

  // 2. 空值忽略；正常保存回读 + 镜像 sync
  r = await send({ type: 'sim:arb-config', set: { csqaqToken: '   ' } });
  assert.strictEqual(r.configured.csqaq, false);
  r = await send({ type: 'sim:arb-config', set: { csqaqToken: 'CQTOKEN' } });
  assert.strictEqual(r.configured.csqaq, true);
  assert.strictEqual(r.synced.csqaq, true);
  assert.strictEqual(localStore.sim_secret_cfg_v1.fields.csqaqToken.v, 'CQTOKEN');
  assert.strictEqual(syncStore.sim_secret_cfg_v1.fields.csqaqToken.v, 'CQTOKEN');
  assert.ok(!JSON.stringify(r).includes('CQTOKEN'), '状态响应不得包含 Token');

  // 3. CSQAQ 取价：请求头 ApiToken、CNY→UAH、求购价 ×0.87 保留3位小数、后台全量分页（首屏先返回，再 peek 到 done）
  const before = seen.length;
  const cq = await send({ type: 'sim:arb-prices', source: 'csqaq', currencyName: 'UAH', priceUnit: 1 });
  assert.strictEqual(cq.ok, true, JSON.stringify(cq));
  assert.strictEqual(cq.rows.length, 2);
  assert.strictEqual(cq.loading, true, '首屏先返回第 1 页，后续页后台继续抓取');
  const buff = cq.rows.find(x => x.src === 'buff');
  assert.strictEqual(buff.extPrice, 100 * 40);
  assert.strictEqual(buff.received, Math.round(120 * 0.87 * 40), '主口径按 Steam 求购价 ×0.87 到手');
  assert.strictEqual(buff.receivedBuy, Math.round(120 * 0.87 * 40));
  assert.strictEqual(buff.steamBuyPrice, 120 * 40);
  assert.ok(buff.costRatio > 0 && buff.costRatio < 1.2);
  const firstCall = seen.slice(before).find(x => x.url.includes('csqaq'));
  assert.strictEqual(firstCall.opts.headers.ApiToken, 'CQTOKEN');
  assert.ok(!firstCall.url.includes('CQTOKEN'), 'Token 不得进入 URL');
  assert.strictEqual(JSON.parse(firstCall.opts.body).sort_by, 1, '请求按 Steam 求购价排序');
  const cqDone = await waitCsDone();
  assert.strictEqual(cqDone.ok, true);
  assert.strictEqual(cqDone.loading, false);
  assert.strictEqual(cqDone.done, true);
  assert.strictEqual(cqDone.rows.length, 3, '第 2 页的武器箱等后续物品必须补齐');
  assert.strictEqual(cqDone.pages, 2, '统计有数据的页数；第 3 页为空后停止');
  assert.ok(cqDone.rows.some(x => x.displayName === '左轮武器箱'), '后续页武器箱进入结果');
  const caseRow = cqDone.rows.find(x => x.displayName === '左轮武器箱');
  assert.strictEqual(caseRow.steamBuyPrice, Math.round(18.42 * 40));
  assert.strictEqual(caseRow.costRatio.toFixed(3), '0.862', 'CSQAQ 口径武器箱比例 0.862');
  const cqCalls = seen.filter(x => x.url.includes('csqaq')).length;
  assert.strictEqual(cqCalls, 3, '第 1/2 页有数据、第 3 页空后停止');
  // 第二次命中 10 分钟缓存，不再请求
  const cq2 = await send({ type: 'sim:arb-prices', source: 'csqaq', currencyName: 'UAH', priceUnit: 1 });
  assert.strictEqual(cq2.ok, true);
  assert.strictEqual(cq2.loading, false);
  assert.strictEqual(seen.filter(x => x.url.includes('csqaq')).length, cqCalls, 'CSQAQ 结果应命中缓存');

  // 3b. 并发强制刷新（多标签页同时进入倒余额）：复用同一次分页抓取，不并发打 CSQAQ
  const beforeConc = seen.filter(x => x.url.includes('csqaq')).length;
  const [c1, c2] = await Promise.all([
    send({ type: 'sim:arb-prices', source: 'csqaq', currencyName: 'UAH', priceUnit: 1, force: true }),
    send({ type: 'sim:arb-prices', source: 'csqaq', currencyName: 'UAH', priceUnit: 1, force: true }),
  ]);
  assert.strictEqual(c1.ok, true); assert.strictEqual(c2.ok, true);
  const cDone = await waitCsDone();
  assert.strictEqual(cDone.loading, false);
  assert.strictEqual(seen.filter(x => x.url.includes('csqaq')).length - beforeConc, 3, '并发刷新只发起一串分页请求');

  // 4. SteamDT：Bearer 头 + 平台归一
  r = await send({ type: 'sim:arb-config', set: { steamdtKey: 'SDK' } });
  assert.strictEqual(r.configured.steamdt, true);
  const dt = await send({ type: 'sim:arb-prices', source: 'steamdt', names: ['Item X'], currencyName: 'UAH', priceUnit: 1 });
  assert.strictEqual(dt.ok, true, JSON.stringify(dt));
  assert.strictEqual(dt.prices['Item X'].buff.p, 99 * 40);
  assert.strictEqual(dt.prices['Item X'].buff.v, 7);

  // 5. 导出只返回备份字段；导入校验
  r = await send({ type: 'sim:arb-config', action: 'export' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.backup.fields.csqaqToken, 'CQTOKEN');
  assert.strictEqual(r.backup.fields.steamdtKey, 'SDK');
  r = await send({ type: 'sim:arb-config', action: 'import', backup: '{bad' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'invalid_json');

  // 6. 显式清除 → 本地留空标记并同步镜像
  r = await send({ type: 'sim:arb-config', clear: 'csqaqToken' });
  assert.strictEqual(r.configured.csqaq, false);
  assert.strictEqual(localStore.sim_secret_cfg_v1.fields.csqaqToken.v, '');
  assert.strictEqual(syncStore.sim_secret_cfg_v1.fields.csqaqToken.v, '');
  assert.ok(localStore.sim_secret_cfg_v1.fields.csqaqToken.at > 0);

  // 7. 同步区域收到“更新的清除”时，本地不得复活旧值
  const newer = clone(syncStore.sim_secret_cfg_v1);
  newer.fields.steamdtKey = { v: '', at: Date.now() + 99999 };
  if (onChangedCb) onChangedCb({ sim_secret_cfg_v1: { newValue: newer } }, 'sync');
  await new Promise(res => setTimeout(res, 30));
  assert.strictEqual(localStore.sim_secret_cfg_v1.fields.steamdtKey.v, '');
  r = await send({ type: 'sim:arb-config' });
  assert.deepStrictEqual(r.configured, { csqaq: false, steamdt: false });

  // 8. 认证失败：返回 auth，不清除本地 Token
  failCsqAuth = true;
  await send({ type: 'sim:arb-config', set: { csqaqToken: 'BAD' } });
  // 强制绕过缓存：清掉内存缓存通过 force 也不清（缓存只在成功时写），此前缓存在；先测错误路径用新 token 无效
  failCsqAuth = true;
  const bad = await send({ type: 'sim:arb-prices', source: 'csqaq', currencyName: 'UAH', priceUnit: 1, force: true });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'auth');
  r = await send({ type: 'sim:arb-config' });
  assert.strictEqual(r.configured.csqaq, true, '请求失败不得清掉已保存 Token');

  // 9. sync 回调悬挂：保存必须仍成功（仅本地），且不能拖到面板 7s 超时
  hangSync = true;
  const t0 = Date.now();
  r = await send({ type: 'sim:arb-config', set: { steamdtKey: 'HANGKEY' } });
  const elapsed = Date.now() - t0;
  assert.strictEqual(r.ok, true, 'sync 不可用时本地保存仍应成功');
  assert.strictEqual(r.configured.steamdt, true);
  assert.strictEqual(r.synced.steamdt, false, 'sync 悬挂时标记为仅本地');
  assert.strictEqual(localStore.sim_secret_cfg_v1.fields.steamdtKey.v, 'HANGKEY');
  assert.ok(elapsed < 3500, 'sync 超时保护过慢：' + elapsed + 'ms');
  hangSync = false;

  // 10. 本地写入静默失败：必须显式返回 ok:false + 错误码，不能假装已保存
  noopLocalSet = true;
  r = await send({ type: 'sim:arb-config', set: { csqaqToken: 'FAILTOKEN' } });
  noopLocalSet = false;
  assert.strictEqual(r.ok, false, '本地写入失败必须返回 ok:false');
  assert.strictEqual(r.error, 'storage_write_failed');
  assert.strictEqual(r.configured.csqaq, true, '失败时保留此前已保存配置');
  assert.strictEqual(localStore.sim_secret_cfg_v1.fields.csqaqToken.v, 'BAD', '失败写入不得改动本地旧值');

  // 11. sim:fx-rates 返回完整汇率表（用于显示币种换算）
  r = await send({ type: 'sim:fx-rates', currencyName: 'UAH' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.currency, 'UAH');
  assert.strictEqual(r.rate, 40);
  assert.strictEqual(r.rates.UAH, 40);
  assert.strictEqual(r.rates.CNY, 1);
  r = await send({ type: 'sim:fx-rates', currencyName: 'CNY' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.rate, 1);
  assert.strictEqual(r.rates.CNY, 1);

  console.log('  ok  background sim:arb-config / sim:arb-prices / sim:fx-rates 集成（11 组断言）');
  console.log('\n11 checks passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });