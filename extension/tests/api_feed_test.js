/* 第三方批量底价 API 单元测试（离线 mock，不访问网络）
 * 覆盖：多平台合并最低价、名称规范化/去重、极端离群保护、无效挂单过滤、
 * 不支持币种快速返回、零小数币种换算、平台失败冷却、异常响应容错、
 * 慢平台不阻塞、畸形消息容错、storage.session 持久化/过期/损坏/配额异常。
 * 运行：node extension/tests/api_feed_test.js
 */
const assert = require('assert');
const path = require('path');
const BG = path.resolve(__dirname, '..', 'background.js');
global.self = global;
global.importScripts = () => {};
require('../balance-flip.js'); // background 的 importScripts 在测试里是空实现，这里手动加载独立模块

function clone(v) { return JSON.parse(JSON.stringify(v)); }
function makeChrome(localStore, sessionStore, opts) {
  opts = opts || {};
  const mkArea = (store) => ({
    get(keys, cb) {
      const out = {};
      (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = clone(store[k]); });
      cb && cb(out);
    },
    set(obj, cb) {
      if (opts.sessionThrow && store === sessionStore) throw new Error('QUOTA_BYTES quota exceeded');
      Object.keys(obj).forEach((k) => { store[k] = clone(obj[k]); });
      cb && cb();
    },
  });
  global.chrome = {
    storage: { local: mkArea(localStore), session: opts.noSession ? undefined : mkArea(sessionStore) },
    runtime: {
      getPlatformInfo() {}, lastError: null,
      onInstalled: { addListener() {} }, onStartup: { addListener() {} },
      onMessage: { addListener(fn) { global.__apiHandler = fn; } },
    },
    alarms: { create() {}, clear() {}, onAlarm: { addListener() {} } },
    tabs: { sendMessage() {}, onRemoved: { addListener() {} } },
    notifications: { onClicked: { addListener() {} }, create() {}, clear() {} },
  };
}
function resp(body) { return { ok: true, status: 200, json: async () => body }; }
function fail(status) { return { ok: false, status: status || 500, json: async () => ({ error: 'x' }) }; }

function loadBg(opts) {
  opts = opts || {};
  const local = opts.local || {};
  const session = opts.session || {};
  makeChrome(local, session, opts);
  delete require.cache[require.resolve(BG)];
  require(BG);
  const counts = {};
  global.fetch = async (url) => {
    const u = String(url);
    const id = u.includes('skinport.com') ? 'skinport' : (u.includes('market.csgo.com') ? 'marketcsgo' : (u.includes('waxpeer.com') ? 'waxpeer' : 'other'));
    counts[id] = (counts[id] || 0) + 1;
    if (opts.onFetch) return opts.onFetch(id, u);
    throw new Error('unexpected fetch ' + u);
  };
  const send = (msg) => new Promise((resolve) => global.__apiHandler(msg, {}, resolve));
  return { send, counts, local, session };
}

async function test(name, fn) {
  const t = Date.now();
  await fn();
  console.log('  ✅ ' + name + '  (' + (Date.now() - t) + 'ms)');
}

(async () => {
  console.log('== 第三方批量底价 API 集成测试 ==');

  await test('三平台并行取最低价：名称规范化、请求去重、src 标记', async () => {
    const env = loadBg({ onFetch: (id) => {
      if (id === 'skinport') return resp([
        { market_hash_name: 'Item A', min_price: 2.5, quantity: 5 },
        { market_hash_name: 'Item B', min_price: 3.0, quantity: 2 },
      ]);
      if (id === 'marketcsgo') return resp({ items: [
        { market_hash_name: 'item  a', price: '2.00', volume: 3 },
        { market_hash_name: 'Item C', price: '1.50', volume: 1 },
      ] });
      if (id === 'waxpeer') return resp({ items: [
        { name: 'ITEM A', min: 1800, count: 2 },
        { name: 'Item C', min: 1200, count: 4 },
        { name: 'Item D', min: 500, count: 1 },
      ] });
    } });
    const r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'usd', priceUnit: 100,
      names: ['Item A', 'Item B', 'Item C', 'Item D', 'Item A', '  item   a '] });
    assert.equal(r.ok, true);
    assert.equal(r.matched, 5, '每个请求名称都有结果（含规范化后同名的原始变体）');
    assert.equal(r.prices['730|  item   a '].p, 180);
    assert.equal(r.prices['730|Item A'].p, 180, 'Waxpeer min 1800/1000 = $1.80 最低');
    assert.equal(r.prices['730|Item A'].src, 'waxpeer');
    assert.equal(r.prices['730|Item B'].p, 300);
    assert.equal(r.prices['730|Item B'].src, 'skinport');
    assert.equal(r.prices['730|Item C'].p, 120);
    assert.equal(r.prices['730|Item D'].p, 50);
    assert.deepEqual(env.counts, { skinport: 1, marketcsgo: 1, waxpeer: 1 });
  });

  await test('极端离群低价保护：单平台低于其它平台 1/5 时改用次低价', async () => {
    const env = loadBg({ onFetch: (id) => {
      if (id === 'skinport') return resp([{ market_hash_name: 'A', min_price: 10, quantity: 1 }]);
      if (id === 'marketcsgo') return resp({ items: [{ market_hash_name: 'A', price: '1', volume: 1 }] });
      if (id === 'waxpeer') return resp({ items: [{ name: 'A', min: 9500, count: 1 }] });
    } });
    const r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: ['A'] });
    assert.equal(r.prices['730|A'].p, 950);
    assert.equal(r.prices['730|A'].src, 'waxpeer');
  });

  await test('挂单量为 0 的报价被过滤，缺失挂单量字段仍可用', async () => {
    const env = loadBg({ onFetch: (id) => {
      if (id === 'skinport') return resp([
        { market_hash_name: 'ZeroQty', min_price: 1.0, quantity: 0 },
        { market_hash_name: 'NullQty', min_price: 5.0, quantity: null },
      ]);
      if (id === 'marketcsgo') return resp({ items: [
        { market_hash_name: 'ZeroVol', price: '1.0', volume: 0 },
        { market_hash_name: 'NullVol', price: '6.0' },
      ] });
      return resp({ items: [
        { name: 'ZeroCnt', min: 100, count: 0 },
        { name: 'NullCnt', min: 700 },
      ] });
    } });
    const r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100,
      names: ['ZeroQty', 'ZeroVol', 'ZeroCnt', 'NullQty', 'NullVol', 'NullCnt'] });
    assert.equal(r.prices['730|ZeroQty'], undefined);
    assert.equal(r.prices['730|ZeroVol'], undefined);
    assert.equal(r.prices['730|ZeroCnt'], undefined);
    assert.equal(r.prices['730|NullQty'].p, 500);
    assert.equal(r.prices['730|NullVol'].p, 600);
    assert.equal(r.prices['730|NullCnt'].p, 70);
  });

  await test('不支持币种（UAH 乌克兰）快速返回空结果且不请求任何平台', async () => {
    const env = loadBg({ onFetch: () => { throw new Error('should not fetch'); } });
    const r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'UAH', priceUnit: 100, names: ['A','B','C','D','E','F','G','H'] });
    assert.equal(r.ok, true);
    assert.equal(r.matched, 0);
    assert.deepEqual(r.providers, []);
    assert.deepEqual(env.counts, {});
  });

  await test('当前平台均不支持 JPY（零小数币种）时快速返回空结果，交给 Steam 精准抓价', async () => {
    const env = loadBg({ onFetch: () => { throw new Error('should not fetch'); } });
    const r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'JPY', priceUnit: 1, names: ['A'] });
    assert.equal(r.ok, true);
    assert.equal(r.matched, 0);
    assert.deepEqual(env.counts, {});
  });

  await test('平台失败后 60 秒冷却：同平台不重复请求，其它平台继续出价', async () => {
    const env = loadBg({ onFetch: (id) => {
      if (id === 'skinport') throw new Error('network down');
      if (id === 'marketcsgo') return resp({ items: [{ market_hash_name: 'A', price: '2.00', volume: 1 }] });
      return resp({ items: [{ name: 'A', min: 3000, count: 1 }] });
    } });
    const msg = { type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: ['A'] };
    const r1 = await env.send(msg);
    assert.equal(r1.prices['730|A'].p, 200);
    assert.equal(env.counts.skinport, 1);
    const r2 = await env.send(msg);
    assert.equal(r2.prices['730|A'].p, 200);
    assert.equal(env.counts.skinport, 1, '冷却期间不应重复请求失败平台');
    assert.equal(env.counts.marketcsgo, 1, '成功平台应命中内存缓存');
    const p = r2.providers.find((x) => x.id === 'skinport');
    assert.ok(p && !p.ok);
  });

  await test('平台返回 HTTP 500 / JSON 解析异常时其它平台仍正常合并', async () => {
    const env = loadBg({ onFetch: (id) => {
      if (id === 'skinport') return fail(503);
      if (id === 'marketcsgo') return { ok: true, status: 200, json: async () => { throw new Error('bad json'); } };
      return resp({ items: [{ name: 'A', min: 2500, count: 1 }] });
    } });
    const r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: ['A'] });
    assert.equal(r.ok, true);
    assert.equal(r.prices['730|A'].p, 250);
    assert.equal(r.matched, 1);
  });

  await test('慢平台不阻塞：快速平台命中后约 180ms 合流窗口即返回', async () => {
    const env = loadBg({ onFetch: (id) => {
      if (id === 'skinport') return resp([{ market_hash_name: 'A', min_price: 4.0, quantity: 1 }]);
      if (id === 'marketcsgo') return resp({ items: [{ market_hash_name: 'A', price: '3.0', volume: 1 }] });
      return new Promise(() => {}); // Waxpeer 永不返回
    } });
    const t0 = Date.now();
    const r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: ['A'] });
    const dt = Date.now() - t0;
    assert.equal(r.prices['730|A'].p, 300);
    assert.ok(dt < 1500, '慢平台不应拖到 9 秒超时，实际 ' + dt + 'ms');
  });

  await test('畸形消息容错：空/缺失 names、未知 appid、非法 priceUnit 不崩溃', async () => {
    const env = loadBg({ onFetch: () => resp([{ market_hash_name: 'A', min_price: 2, quantity: 1 }]) });
    let r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100 });
    assert.equal(r.matched, 0);
    r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: [] });
    assert.equal(r.matched, 0);
    r = await env.send({ type: 'sim:tp-prices', appid: '999999', currencyName: 'USD', priceUnit: 100, names: ['A'] });
    assert.equal(r.matched, 0);
    assert.deepEqual(env.counts, {});
    r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 'bad', names: ['A'] });
    assert.equal(r.prices['730|A'].p, 200, '非法 priceUnit 回退 100');
  });

  await test('storage.session 持久化：SW 重启后复用缓存、不重新下载平台表', async () => {
    const session = {};
    const env1 = loadBg({ session, onFetch: () => resp([{ market_hash_name: 'A', min_price: 2.5, quantity: 1 }]) });
    const msg = { type: 'sim:tp-prices', appid: '730', currencyName: 'CNY', priceUnit: 100, names: ['A', 'B', 'C'] };
    let r = await env1.send(msg);
    assert.equal(r.prices['730|A'].p, 250);
    await new Promise((res) => setTimeout(res, 40));
    const env2 = loadBg({ session, onFetch: () => { throw new Error('should reuse session cache'); } });
    r = await env2.send(msg);
    assert.equal(r.prices['730|A'].p, 250);
    assert.deepEqual(env2.counts, {});
  });

  await test('storage.session 损坏/过期/缺失时安全回退到网络请求', async () => {
    const session = { sim_tp_maps_v1: { v: 1, entries: { 'skinport|730|USD': { id: 'skinport', at: Date.now() - 10 * 60 * 1000, items: [['a', 1]] } } } };
    let env = loadBg({ session, onFetch: () => resp([{ market_hash_name: 'A', min_price: 3, quantity: 1 }]) });
    let r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: ['A'] });
    assert.equal(r.prices['730|A'].p, 300);
    assert.equal(env.counts.skinport, 1, '过期会话缓存应重新请求');
    // 损坏结构不应崩溃
    const bad = { sim_tp_maps_v1: 'corrupted-string' };
    env = loadBg({ session: bad, onFetch: () => resp([{ market_hash_name: 'A', min_price: 4, quantity: 1 }]) });
    r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: ['A'] });
    assert.equal(r.prices['730|A'].p, 400);
    // 无 storage.session API（旧浏览器）也不影响功能
    env = loadBg({ noSession: true, onFetch: () => resp([{ market_hash_name: 'A', min_price: 5, quantity: 1 }]) });
    r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: ['A'] });
    assert.equal(r.prices['730|A'].p, 500);
  });

  await test('storage.session 配额异常不影响主流程', async () => {
    const env = loadBg({ sessionThrow: true, onFetch: () => resp([{ market_hash_name: 'A', min_price: 2, quantity: 1 }]) });
    const r = await env.send({ type: 'sim:tp-prices', appid: '730', currencyName: 'USD', priceUnit: 100, names: ['A'] });
    assert.equal(r.prices['730|A'].p, 200);
    await new Promise((res) => setTimeout(res, 30));
  });

  console.log('\n=== 结果：API 集成测试全部通过 ===');
})().catch((e) => { console.error(e); process.exit(1); });
