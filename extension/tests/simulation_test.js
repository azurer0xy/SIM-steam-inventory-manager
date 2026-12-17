#!/usr/bin/env node
/* ============================================================================
 * simulation_test.js —— 真实场景模拟测试
 *
 * 与 engine_stress_test.js（单配置边界/极端值）不同，本脚本模拟「真实用户环境」：
 *   - 多钱包配置矩阵：不同国家币种、手续费、发行商费、round/floor 规则
 *   - 完整业务流程编排：抓库存(分页) -> 抓底价 -> 预览定价 -> 批量出售
 *   - 混合结果场景：部分无底价 / 低于最低到手 / 成功 / 普通失败 / 致命错误
 *   - 限流恢复：priceoverview 429 退避后成功
 *   - 定价不变量：任意 ok 方案满足 received < listing 且反算自洽
 *
 * 运行：node tests/simulation_test.js
 * ========================================================================== */
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');
const ENGINE = fs.readFileSync(path.join(__dirname, '..', 'engine.js'), 'utf8');

const sceneResults = [];
function report(scene, ok, detail) {
  sceneResults.push({ scene, ok, detail });
  console.log('  ' + (ok ? '\u2705' : '\u274c') + ' ' + scene + (detail ? '  ' + detail : ''));
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function buildEnv(wallet, handlers) {
  handlers = handlers || {};
  const state = { sellBodies: [], priceUrls: [], inventoryPages: 0 };
  const windowObj = {
    g_steamID: '76561198000000000', g_sessionID: 'SIMSESSION',
    g_rgWalletInfo: Object.assign({
      wallet_currency: 1, wallet_fee_percent: 0.05,
      wallet_publisher_fee_percent_default: 0.10, wallet_fee_minimum: 1, wallet_fee_base: 0,
    }, wallet || {}),
  };
  function resp(obj, status) {
    return { status: status || 200, headers: { get: () => '0.001' },
             json: async () => obj };
  }
  const fetchMock = async (url, options) => {
    if (url.indexOf('/market/sellitem/') !== -1) {
      const body = options && options.body ? Object.fromEntries(options.body.entries()) : {};
      state.sellBodies.push(body);
      const r = handlers.sell ? handlers.sell(body, state.sellBodies.length) : { success: true };
      return resp(r.__status ? r.body : r, r.__status);
    }
    if (url.indexOf('/market/priceoverview/') !== -1) {
      state.priceUrls.push(url);
      const r = handlers.price ? handlers.price(state.priceUrls.length) : { success: true, lowest_price: '$10.00' };
      return resp(r.__status ? r.body : r, r.__status);
    }
    if (url.indexOf('/inventory/') !== -1) {
      state.inventoryPages++;
      const r = handlers.inventory ? handlers.inventory(state.inventoryPages) : { success: true, assets: [], descriptions: [] };
      return resp(r.__status ? r.body : r, r.__status);
    }
    return resp({ success: false });
  };
  const sandbox = { window: windowObj, document: { cookie: 'sessionid=SIMSESSION' },
    fetch: fetchMock, URLSearchParams, setTimeout, clearTimeout, console };
  vm.createContext(sandbox);
  vm.runInContext(ENGINE, sandbox);
  return { api: windowObj.SteamSeller, state };
}

function invPage(items, more) {
  return {
    success: true, more: !!more, last_assetid: more ? 'next' : '',
    descriptions: items.map((it, i) => ({ classid: String(i), instanceid: '1', marketable: 1,
      market_hash_name: it.name, market_fee: it.market_fee == null ? null : it.market_fee })),
    assets: items.map((it, i) => ({ assetid: 'a' + i, classid: String(i), instanceid: '1',
      appid: 730, contextid: 2, amount: it.amount || 1 })),
  };
}

// 各钱包配置下：给定 received=1000 的 plan，验证手续费与反算自洽
const WALLETS = [
  { label: 'USD 美国(floor,10%pub)', cfg: { wallet_currency: 1 } },
  { label: 'EUR 欧洲(floor,10%pub)', cfg: { wallet_currency: 3 } },
  { label: 'UAH 乌克兰(round)', cfg: { wallet_currency: 18 } },
  { label: 'JPY 日本(round,零小数)', cfg: { wallet_currency: 8 } },
  { label: 'KRW 韩国(round,零小数)', cfg: { wallet_currency: 28 } },
  { label: 'RUB 俄罗斯(floor)', cfg: { wallet_currency: 5, wallet_publisher_fee_percent_default: 0.05 } },
  { label: 'CNY 中国(floor)', cfg: { wallet_currency: 22, wallet_publisher_fee_percent_default: 0 } },
];

async function scenarioWalletMatrix() {
  for (const w of WALLETS) {
    try {
      const { api } = buildEnv(w.cfg);
      const m = api.meta;
      const item = { name: 'K|N', assetid: 'a', appid: '730', contextid: '2', amount: 1,
                     market_fee: null, lowest: null };
      const p = api.plan([item], { priceMode: 'fixed', fixedPrice: 1000 })[0];
      assert(p.ok, '应可上架');
      assert(p.listing > p.received, 'listing 必须大于 received');
      // 反算自洽：把 listing 当底价再压价 0，应还原出接近 received
      const back = api.plan([Object.assign({}, item, { lowest: p.listing })], {})[0];
      assert(back.ok && Math.abs(back.received - p.received) <= 2,
        '反算应自洽: got ' + back.received + ' expect ~' + p.received);
      report('钱包 ' + w.label, true,
        'recv=1000 listing=' + p.listing + ' unit=' + m.price_unit + (m.use_round ? ' round' : ' floor'));
    } catch (e) {
      report('钱包 ' + w.label, false, e.message);
    }
  }
}

async function scenarioFullFlow() {
  try {
    const inv = [
      { name: 'AK-47 | Redline', market_fee: 0.10, amount: 1 },
      { name: 'AWP | Dragon Lore', market_fee: null, amount: 1 },
      { name: 'Case Hardened <b>tag</b>', market_fee: 0.05, amount: 1 },
    ];
    let page = 0;
    const { api, state } = buildEnv({ wallet_currency: 1 }, {
      inventory: () => {
        page++;
        return page === 1 ? invPage(inv.slice(0, 2), true) : invPage(inv.slice(2), false);
      },
      price: (n) => ({ success: true, lowest_price: '$' + (5 + n) + '.00' }),
      sell: (body, n) => ({ success: n !== 2 }), // 第 2 件普通失败，验证混合结果
    });
    let items = await api.loadInventory('730', '2');
    assert(items.length === 3, '分页后应有 3 件, 实际 ' + items.length);
    items = await api.fetchPrices(items, 1);
    assert(items.every((i) => i.lowest > 0), '每件都应有底价');
    const plan = api.plan(items, { undercut: 1 });
    const rep = await api.sell(items, { delayMin: 0, delayMax: 0 });
    assert(rep.success + rep.failed + rep.skipped === rep.total, '计数守恒');
    assert(rep.success === 2 && rep.failed === 1, '应 2 成功 1 失败, 实际 ' + JSON.stringify(rep));
    report('完整流程：分页库存→底价→定价→混合结果出售', true,
      '3 件 / 2 成功 1 失败 / 提交 ' + state.sellBodies.length + ' 次');
  } catch (e) { report('完整流程：分页库存→底价→定价→混合结果出售', false, e.message); }
}

async function scenarioFatalAbort() {
  try {
    const { api } = buildEnv({ wallet_currency: 18 }, {
      sell: (body, n) => n === 2 ? { success: false, message: 'Error: session mismatch, please log in' }
                                 : { success: true },
    });
    const items = Array.from({ length: 6 }, (_, i) => ({ name: 'I' + i, assetid: 'a' + i,
      appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 2000 }));
    const rep = await api.sell(items, { delayMin: 0, delayMax: 0 });
    assert(rep.aborted, '致命错误应中止');
    assert(rep.success + rep.failed + rep.skipped === rep.total, '计数守恒');
    report('致命错误中止：剩余项计 skipped', true,
      '成功' + rep.success + '/失败' + rep.failed + '/跳过' + rep.skipped);
  } catch (e) { report('致命错误中止：剩余项计 skipped', false, e.message); }
}

async function scenarioRateLimitRecovery() {
  try {
    let n = 0;
    const { api, state } = buildEnv({ wallet_currency: 1 }, {
      price: (k) => (k <= 2 ? { __status: 429, body: {} } : { success: true, lowest_price: '$7.00' }),
    });
    const items = [{ appid: '730', contextid: '2', name: 'X', lowest: null }];
    await api.fetchPrices(items, 1);
    assert(items[0].lowest === 700, '429 退避后应拿到 700, 实际 ' + items[0].lowest);
    assert(state.priceUrls.length === 3, '应请求 3 次, 实际 ' + state.priceUrls.length);
    report('限流恢复：连续 429 退避后成功', true, '请求 3 次 / lowest=700');
  } catch (e) { report('限流恢复：连续 429 退避后成功', false, e.message); }
}

async function scenarioZeroDecimal() {
  try {
    for (const code of [8, 28, 29, 30]) {
      const { api } = buildEnv({ wallet_currency: code });
      const item = { name: 'X', assetid: 'a', appid: '730', contextid: '2', amount: 1,
                     market_fee: null, lowest: 1234 };
      const p = api.plan([item], {})[0];
      assert(p.ok, '零小数币种应可上架 code=' + code);
      assert(api.meta.price_unit === 1, '零小数币种 price_unit 应为 1, code=' + code);
      assert(api.plan([{ name: 'X', assetid: 'a', appid: '730', contextid: '2', amount: 1,
        market_fee: null, lowest: null }], { priceMode: 'fixed', fixedPrice: 1000 })[0].ok,
        '固定价应可用 code=' + code);
    }
    report('零小数币种矩阵：JPY/KRW/VND/IDR 定价正常', true, '4 币种 price_unit=1');
  } catch (e) { report('零小数币种矩阵：JPY/KRW/VND/IDR 定价正常', false, e.message); }
}

async function scenarioCurrencyField() {
  // bug 回归：真实 Steam 页面的钱包字段是 wallet_currency（内部货币 ID），
  // 旧版本误读成不存在的 wallet_currency_code 且兜底写死 18(UAH)，导致所有用户
  // 都显示乌克兰货币。这里锁住「字段缺失兜底 USD」与「正确字段优先」两条行为。
  try {
    const hasValue = buildEnv({ wallet_currency: 22 }); // 22=CNY
    assert(hasValue.api.meta.currency_code === 22, 'wallet_currency=22 应读出 CNY(22), 实际 ' + hasValue.api.meta.currency_code);
    assert(hasValue.api.meta.currency_name === 'CNY', '货币名应为 CNY, 实际 ' + hasValue.api.meta.currency_name);

    const missing = buildEnv({ wallet_currency: undefined });
    assert(missing.api.meta.currency_code === 1, '字段缺失应兜底 USD(1) 而非 UAH(18), 实际 ' + missing.api.meta.currency_code);
    assert(missing.api.meta.currency_name === 'USD', '字段缺失货币名应为 USD, 实际 ' + missing.api.meta.currency_name);

    const legacy = buildEnv({ wallet_currency: undefined, wallet_currency_code: 3 }); // 兼容旧 mock
    assert(legacy.api.meta.currency_code === 3, '兼容分支应读到 wallet_currency_code=3(EUR), 实际 ' + legacy.api.meta.currency_code);

    report('货币字段读取：wallet_currency 优先 / 缺失兜底 USD 而非 UAH / 旧字段兼容', true, 'CNY + USD兜底 + EUR兼容');
  } catch (e) { report('货币字段读取：wallet_currency 优先 / 缺失兜底 USD 而非 UAH / 旧字段兼容', false, e.message); }
}

async function run() {
  console.log('\n=== Steam 批量出售 · 真实场景模拟测试 ===\n');
  console.log('-- 场景 1：多钱包配置矩阵 --');
  await scenarioWalletMatrix();
  console.log('\n-- 场景 2：完整业务流程 --');
  await scenarioFullFlow();
  console.log('\n-- 场景 3：致命错误中止 --');
  await scenarioFatalAbort();
  console.log('\n-- 场景 4：限流恢复 --');
  await scenarioRateLimitRecovery();
  console.log('\n-- 场景 5：零小数币种矩阵 --');
  await scenarioZeroDecimal();
  console.log('\n-- 场景 6：货币字段读取（UAH bug 回归）--');
  await scenarioCurrencyField();

  const failed = sceneResults.filter((r) => !r.ok);
  console.log('\n=== 结果：' + (sceneResults.length - failed.length) + '/' + sceneResults.length + ' 场景通过 ===');
  if (failed.length) {
    failed.forEach((r) => console.log('  - ' + r.scene + ' :: ' + r.detail));
    process.exit(1);
  }
  process.exit(0);
}

run().catch((e) => { console.error('模拟测试运行器异常：', e); process.exit(2); });
