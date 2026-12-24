#!/usr/bin/env node
/* ============================================================================
 * engine_stress_test.js —— extension/engine.js 压力与边界测试
 *
 * 用 Node 的 vm 模拟 Steam 页面环境（window / document / fetch / cookie），
 * 不依赖真实账号即可覆盖：
 *   - 价格解析（4 种本地化格式 + 边界）
 *   - UAH round 手续费 + 二分反算互逆
 *   - 钱包发行商费=0 时不得 falsy 回退成 10%（bug 回归）
 *   - 库存过滤 / plan 预览 / 定价边界
 *   - 跟随市场最低价：undercut=0 挂牌价=lowest（默认定价语义）
 *   - 批量上架计数守恒（success+failed+skipped == total）
 *   - 停止语义：retry 退避中停止、物品间延迟中停止
 *   - 可重试错误 / 致命错误中止
 *   - priceoverview 429 退避（含连续 429 健壮性）
 *   - 并发抓底价节流：相邻请求间隔不扎堆（bug 回归）
 *   - 1000 件大数据量压力
 *
 * 运行：node tests/engine_stress_test.js
 * ========================================================================== */
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ENGINE_PATH = path.join(__dirname, '..', 'engine.js');
const ENGINE = fs.readFileSync(ENGINE_PATH, 'utf8');

/* ------------------------------------------------------------------ */
/* 测试环境构造                                                        */
/* ------------------------------------------------------------------ */
function makeEnv(opts = {}) {
  opts = opts || {};
  const state = {
    sellCalls: [],          // 每次 sellitem 提交的 body
    priceCalls: 0,
    orderbookCalls: 0,
    searchCalls: 0,
    searchUrls: [],
    searchHeaders: [],
    inventoryCalls: 0,
    sellHandler: opts.sellHandler || null,   // (body, n) -> response 对象
    priceHandler: opts.priceHandler || null, // (url, n) -> response 对象（可含 __httpStatus）
    inventoryResponse: opts.inventoryResponse || null,
    inventoryHandler: opts.inventoryHandler || null,   // (url, n) -> 分页响应
    orderbookHandler: opts.orderbookHandler || null,   // (url) -> orderbook 响应
    searchHandler: opts.searchHandler || null,         // (url, n) -> search/render 响应
    headers: opts.headers || {},             // 模拟 Retry-After 等响应头
  };

  function makeResponse(obj, status) {
    status = status == null ? 200 : status;
    return {
      status: status,
      headers: { get: (k) => (state.headers[k] != null ? state.headers[k] : null) },
      json: async () => {
        // 模拟风控/错误页返回 HTML（任意状态码都可能不是 JSON）
        if (obj && obj.__notJson) {
          throw new Error('Unexpected token < in JSON at position 0');
        }
        return obj;
      },
    };
  }

  async function fetchMock(url, options) {
    if (url.indexOf('/market/sellitem/') !== -1) {
      let body = {};
      if (options && options.body && options.body.entries) {
        body = Object.fromEntries(options.body.entries());
      }
      state.sellCalls.push(body);
      const r = state.sellHandler
        ? state.sellHandler(body, state.sellCalls.length)
        : { success: true };
      return makeResponse(r && r.__httpStatus ? r.body : r, r && r.__httpStatus);
    }
    if (url.indexOf('/market/search/render/') !== -1) {
      state.searchCalls++;
      state.searchUrls.push(url);
      if (options && options.headers) state.searchHeaders.push(options.headers);
      const r = state.searchHandler ? state.searchHandler(url, state.searchCalls) : { success: false };
      return makeResponse(r && r.__httpStatus ? r.body : r, r && r.__httpStatus);
    }
    if (url.indexOf('/market/orderbook/') !== -1) {
      state.orderbookCalls++;
      // 默认无数据 -> 引擎回退 priceoverview；可用 orderbookHandler 覆盖测主路径
      const r = state.orderbookHandler ? state.orderbookHandler(url) : { success: false };
      return makeResponse(r && r.__httpStatus ? r.body : r, r && r.__httpStatus);
    }
    if (url.indexOf('/market/priceoverview/') !== -1) {
      state.priceCalls++;
      const r = state.priceHandler
        ? state.priceHandler(url, state.priceCalls)
        : { success: true, lowest_price: '$10.00' };
      return makeResponse(r && r.__httpStatus ? r.body : r, r && r.__httpStatus);
    }
    if (url.indexOf('/inventory/') !== -1) {
      state.inventoryCalls++;
      const r = state.inventoryHandler
        ? state.inventoryHandler(url, state.inventoryCalls)
        : (state.inventoryResponse || { success: true, assets: [], descriptions: [] });
      return makeResponse(r && r.__httpStatus ? r.body : r, r && r.__httpStatus);
    }
    return makeResponse({ success: false });
  }

  const wallet = Object.assign({
    wallet_currency_code: 18,
    wallet_fee_percent: 0.05,
    wallet_publisher_fee_percent_default: 0.10,
    wallet_fee_minimum: 1,
    wallet_fee_base: 0,
  }, opts.wallet || {});

  const windowObj = {
    g_steamID: opts.steamid !== undefined ? opts.steamid : '76561198000000000',
    g_sessionID: opts.sessionId !== undefined ? opts.sessionId : 'TESTSESSION',
    g_rgWalletInfo: wallet,
  };
  const documentObj = { cookie: opts.cookie !== undefined ? opts.cookie : 'sessionid=TESTSESSION' };

  // 内存版 sessionStorage，隔离每个测试环境，验证价格缓存持久化逻辑
  const store = Object.create(null);
  if (opts.sessionData) {
    Object.keys(opts.sessionData).forEach((k) => { store[k] = opts.sessionData[k]; });
  }
  const sessionStorageMock = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    clear: () => { Object.keys(store).forEach((k) => delete store[k]); },
  };
  const sandbox = {
    window: windowObj,
    document: documentObj,
    fetch: fetchMock,
    URLSearchParams,
    sessionStorage: sessionStorageMock,
    setTimeout,
    clearTimeout,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(ENGINE, sandbox, { filename: 'engine.js' });

  return { api: windowObj.SteamSeller, state, window: windowObj, sandbox };
}

function mkItems(n, baseLowest) {
  baseLowest = baseLowest == null ? 1000 : baseLowest;
  return Array.from({ length: n }, (_, i) => ({
    name: 'Item' + i,
    assetid: 'a' + i,
    classid: 'c' + i,
    instanceid: 'i' + i,
    appid: '730',
    contextid: '2',
    amount: 1,
    market_fee: null,
    lowest: baseLowest,
    buy_price: null,
  }));
}

/* ------------------------------------------------------------------ */
/* 迷你测试运行器                                                      */
/* ------------------------------------------------------------------ */
const results = [];
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log('  \u2705 ' + name + '  (' + (Date.now() - t0) + 'ms)');
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, err: e.message });
    console.log('  \u274c ' + name + '  :: ' + e.message);
  }
}

/* ------------------------------------------------------------------ */
/* 用例                                                                */
/* ------------------------------------------------------------------ */
async function run() {
  console.log('\n=== engine.js 压力与边界测试 ===\n');

  await test('价格解析：4 种本地化格式', async () => {
    const cases = [
      ['$12.00', 1200],
      ['12,00 \u20b4', 1200],
      ['1 234,56 \u20bd', 123456],
      ['\uffe51,234', 123400], // 已知 \u00d7100 假设
    ];
    for (const [str, expect] of cases) {
      const env = makeEnv({ priceHandler: () => ({ success: true, lowest_price: str }) });
      const items = [{ appid: '730', contextid: '2', name: 'X', lowest: null }];
      await env.api.fetchPrices(items, 1);
      assert(items[0].lowest === expect,
        'parsePrice(' + str + ') = ' + items[0].lowest + ', 期望 ' + expect);
    }
  });

  await test('orderbook 主路径：整数最小单位直接采用，不走本地化解析', async () => {
    let obCalls = 0, pvCalls = 0;
    const env = makeEnv({
      orderbookHandler: () => { obCalls++; return { success: true, data: { amtMinSellOrder: '12345', amtMaxBuyOrder: '12000' } }; },
      priceHandler: () => { pvCalls++; return { success: true, lowest_price: '$1.15' }; },
    });
    const items = [{ appid: '730', contextid: '2', name: 'X', lowest: null }];
    await env.api.fetchPrices(items, 1);
    assert(items[0].lowest === 12345, '应直接用 orderbook 整数价 12345, 实际 ' + items[0].lowest);
    assert(items[0].buy_price === 12000, 'buy_price 应为 12000, 实际 ' + items[0].buy_price);
    assert(obCalls === 1 && pvCalls === 0, 'orderbook 成功时不应请求 priceoverview');
  });

  await test('orderbook 双层 data 响应（SEE/Steam 真实结构）正确解析', async () => {
    // Steam /market/orderbook 真实返回 {success, data:{success, data:{amtMinSellOrder...}}}
    // 之前只读一层导致主路径永远失败 → 静默回退 priceoverview（bug 回归）
    let pvCalls = 0;
    const env = makeEnv({
      orderbookHandler: () => ({
        success: true,
        data: { success: true, data: { amtMinSellOrder: '777', amtMaxBuyOrder: '770' } },
      }),
      priceHandler: () => { pvCalls++; return { success: true, lowest_price: '$1.15' }; },
    });
    const items = [{ appid: '730', contextid: '2', name: 'NESTED', lowest: null }];
    await env.api.fetchPrices(items, 1);
    assert(items[0].lowest === 777, '双层 data 应拿到 777 最小单位, 实际 ' + items[0].lowest);
    assert(items[0].buy_price === 770, 'buy_price 应为 770, 实际 ' + items[0].buy_price);
    assert(pvCalls === 0, 'orderbook 成功时不应回退 priceoverview');
  });

  await test('v1.3 真实 orderbook 包装结构：{data:{success:true,data:{amtMinSellOrder}}} 正确出价', async () => {
    let pvCalls = 0;
    const env = makeEnv({
      orderbookHandler: () => ({ data: { success: true, data: { amtMinSellOrder: 300, eCurrency: 18, cSellOrders: 91381 } } }),
      priceHandler: () => { pvCalls++; return { success: false }; },
    });
    const it = { appid: '730', contextid: '2', name: 'WRAPPED_OB', lowest: null };
    await env.api.fetchPrices([it], 1);
    assert(it.lowest === 300 && it.no_market !== true, '应解析包装层价格 300, 实际 ' + JSON.stringify(it));
    assert(env.state.orderbookCalls === 1 && pvCalls === 0, '不应回退 priceoverview');
  });

  await test('v1.3 seedPrices：注入后台缓存命中零请求，过期/零价/更旧条目处理正确', async () => {
    const now = Date.now();
    let obCalls = 0;
    const env = makeEnv({
      orderbookHandler: () => { obCalls++; return { data: { success: true, data: { amtMinSellOrder: '999' } } }; },
    });
    const n = env.api.seedPrices({
      '730|BGPRICE': { p: 1234, ts: now - 1000, ttl: 600000 },
      '730|BGNOMKT': { p: 0, ts: now - 1000, ttl: 120000 },
      '730|BGSTALE': { p: 555, ts: now - 900000, ttl: 600000 },
    });
    assert(n === 2, '应采纳 2 条有效缓存, 实际 ' + n);
    const items = [
      { appid: '730', contextid: '2', name: 'BGPRICE', lowest: null },
      { appid: '730', contextid: '2', name: 'BGNOMKT', lowest: null },
      { appid: '730', contextid: '2', name: 'BGSTALE', lowest: null },
    ];
    await env.api.fetchPrices(items, 1);
    assert(items[0].lowest === 1234, '命中后台价应为 1234, 实际 ' + items[0].lowest);
    assert(items[1].lowest == null && items[1].no_market === true, '后台零价应标为 no_market');
    assert(items[2].lowest === 999 && obCalls === 1, '过期条目应忽略并重新抓取, orderbook 调用 ' + obCalls);
  });

  await test('价格缓存持久化：写入 sessionStorage，重载环境后命中', async () => {
    const e1 = makeEnv({ orderbookHandler: () => ({ success: true, data: { amtMinSellOrder: '888' } }) });
    assert(e1.sandbox.sessionStorage.getItem('__sbs_price_cache__') == null, '初始无缓存');
    await e1.api.fetchPrices([{ appid: '730', contextid: '2', name: 'CACHED', lowest: null }], 1);
    const saved = e1.sandbox.sessionStorage.getItem('__sbs_price_cache__');
    assert(saved && saved.indexOf('888') !== -1, '抓价后应写入 sessionStorage 缓存: ' + saved);
    assert(saved.indexOf('730|CACHED') !== -1, '缓存 key 应为 appid|name');
    // 模拟刷新页面：新引擎实例，预置上次的缓存数据，不应再发请求
    let calls = 0;
    const e2 = makeEnv({
      sessionData: { '__sbs_price_cache__': saved },
      orderbookHandler: () => { calls++; return { success: true, data: { amtMinSellOrder: '999' } }; },
    });
    const fresh = { appid: '730', contextid: '2', name: 'CACHED', lowest: null };
    await e2.api.fetchPrices([fresh], 1);
    assert(calls === 0, '重载后命中缓存不应发 orderbook 请求, 实际 ' + calls);
    assert(fresh.lowest === 888, '重载后应命中缓存价 888, 实际 ' + fresh.lowest);
  });

  await test('reset 后仍保留 session 缓存（面板每次抓库存都会 reset）', async () => {
    // v1.0.1 缓存格式：{ value, ts }（带时间戳，5 分钟 TTL）
    const saved = JSON.stringify({ '730|RESET_CACHE': { value: { lowest: 456, buy_price: 450 }, ts: Date.now() } });
    let calls = 0;
    const env = makeEnv({
      sessionData: { '__sbs_price_cache__': saved },
      orderbookHandler: () => { calls++; return { success: true, data: { amtMinSellOrder: '999' } }; },
    });
    env.api.reset(); // 模拟面板「抓库存」点击
    const fresh = { appid: '730', contextid: '2', name: 'RESET_CACHE', lowest: null };
    await env.api.fetchPrices([fresh], 1);
    assert(calls === 0, 'reset 不应丢掉 session 缓存, 实际请求 ' + calls + ' 次');
    assert(fresh.lowest === 456, 'reset 后仍应命中缓存价 456, 实际 ' + fresh.lowest);
  });

  await test('缓存 TTL：过期条目自动重抓（价格实时浮动，不能保存太久）', async () => {
    // 6 分钟前写入的缓存 → 超过 5 分钟 TTL → 必须重新请求拿最新价
    const stale = Date.now() - 6 * 60 * 1000;
    let calls = 0;
    const env = makeEnv({
      sessionData: { '__sbs_price_cache__': JSON.stringify({
        '730|STALE': { value: { lowest: 100, buy_price: 0 }, ts: stale },
      }) },
      orderbookHandler: () => { calls++; return { success: true, data: { amtMinSellOrder: '2500' } }; },
    });
    const item = { appid: '730', contextid: '2', name: 'STALE', lowest: null };
    await env.api.fetchPrices([item], 1);
    assert(calls === 1, '过期缓存应重新请求, 实际 ' + calls + ' 次');
    assert(item.lowest === 2500, '应取到最新价 2500, 实际 ' + item.lowest);
    // 旧版无时间戳条目（上一版本写入）也无法判断新旧 → 一律视为过期重抓
    const legacy = JSON.stringify({ '730|LEGACY': { lowest: 111, buy_price: 0 } });
    let calls2 = 0;
    const env2 = makeEnv({
      sessionData: { '__sbs_price_cache__': legacy },
      orderbookHandler: () => { calls2++; return { success: true, data: { amtMinSellOrder: '222' } }; },
    });
    const item2 = { appid: '730', contextid: '2', name: 'LEGACY', lowest: null };
    await env2.api.fetchPrices([item2], 1);
    assert(calls2 === 1 && item2.lowest === 222, '旧版无时间戳缓存应重抓最新价');
  });

  await test('缓存 TTL 分层：无市场价条目 30min 内不重抓，有价条目 5min 即过期（v1.0.3）', async () => {
    const now = Date.now();
    // 6 分钟前的「明确无价」缓存（ttl=30min）：仍在有效期内 → 零请求
    let nmCalls = 0;
    const envNM = makeEnv({
      sessionData: { '__sbs_price_cache__': JSON.stringify({
        '730|NOMARKET': { value: null, ts: now - 6 * 60 * 1000, ttl: 30 * 60 * 1000 },
      }) },
      orderbookHandler: () => { nmCalls++; return { success: true, data: { amtMinSellOrder: '999' } }; },
    });
    const itNM = { appid: '730', contextid: '2', name: 'NOMARKET', lowest: null };
    await envNM.api.fetchPrices([itNM], 1);
    assert(nmCalls === 0, '无市场价缓存 30min 内不应重抓, 实际 ' + nmCalls + ' 次');
    assert(itNM.no_market === true, '应命中无市场价结论');

    // 6 分钟前的「有价」缓存（ttl=5min）：已过期 → 重抓（新鲜价语义不变）
    let vCalls = 0;
    const envV = makeEnv({
      sessionData: { '__sbs_price_cache__': JSON.stringify({
        '730|PRICED': { value: { lowest: 100, buy_price: 0 }, ts: now - 6 * 60 * 1000, ttl: 5 * 60 * 1000 },
      }) },
      orderbookHandler: () => { vCalls++; return { success: true, data: { amtMinSellOrder: '777' } }; },
    });
    const itV = { appid: '730', contextid: '2', name: 'PRICED', lowest: null };
    await envV.api.fetchPrices([itV], 1);
    assert(vCalls === 1 && itV.lowest === 777, '有价缓存 5min 过期应重抓最新价');
  });

  await test('orderbook 失败回退 priceoverview', async () => {
    const env = makeEnv({
      orderbookHandler: () => ({ success: false }),
      priceHandler: () => ({ success: true, lowest_price: '$1.15' }),
    });
    const items = [{ appid: '730', contextid: '2', name: 'X', lowest: null }];
    await env.api.fetchPrices(items, 1);
    assert(items[0].lowest === 115, '应回退 priceoverview 拿到 115 分, 实际 ' + items[0].lowest);
  });

  await test('价格 memo：同名堆叠物品在一会话内只抓一次', async () => {
    let calls = 0;
    const env = makeEnv({
      orderbookHandler: () => { calls++; return { success: true, data: { amtMinSellOrder: '900' } }; },
    });
    const items = [
      { appid: '730', contextid: '2', name: 'SAME', assetid: 'a1', lowest: null },
      { appid: '730', contextid: '2', name: 'SAME', assetid: 'a2', lowest: null },
      { appid: '730', contextid: '2', name: 'SAME', assetid: 'a3', lowest: null },
    ];
    await env.api.fetchPrices(items, 3);
    assert(calls === 1, '3 件同名物品只应请求 1 次, 实际 ' + calls);
    assert(items.every((i) => i.lowest === 900), '3 件都应共享价格 900');
  });

  await test('404 无市场价不计入熔断：连续无价后仍能正常抓价', async () => {
    const env = makeEnv();
    let n = 0;
    env.state.orderbookHandler = () => {
      n++;
      if (n <= 6) return { __httpStatus: 404, body: { success: false } }; // 6 次无市场价
      return { success: true, data: { amtMinSellOrder: '1500' } };
    };
    const items = Array.from({ length: 7 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'N' + i, lowest: null }));
    await env.api.fetchPrices(items, 1);
    assert((await env.api.status()).circuit_open === false, '404 不应触发熔断');
    assert(items[6].lowest === 1500, '熔断未误触发时第 7 件应拿到价格, 实际 ' + items[6].lowest);
  });

  await test('抓价失败绝不缓存为 null：自动续抓补齐 + 未毒化缓存（真实 bug 回归）', async () => {
    // orderbook 与 priceoverview 都 403（计入风控但不明确无数据）→ 失败不缓存。
    // v1.0.1：引擎在单次 fetchPrices 内自动续抓 —— 403 持续时 5 轮全部失败后停止，
    // 已抓价格已保存，未取到的等待用户/下一轮补抓。
    const env = makeEnv({
      orderbookHandler: () => ({ __httpStatus: 403, body: {} }),
      priceHandler: () => ({ __httpStatus: 403, body: {} }),
    });
    const items = [
      { appid: '730', contextid: '2', name: 'FAIL_A', lowest: null },
      { appid: '730', contextid: '2', name: 'FAIL_B', lowest: null },
    ];
    await env.api.fetchPrices(items, 1, null, { resumeDelays: [30] });
    assert(items.every((i) => i.lowest == null), '持续失败时不应拿到价格');
    assert(items.every((i) => i.no_market !== true), '失败件不应标记 no_market');
    const run1 = env.api.lastPriceRun;
    assert(run1.rounds === 2, '应有 1 次初始轮 + 1 次续抓轮, 实际 ' + run1.rounds);
    assert(run1.failed === 2, '运行统计 failed=2, 实际 ' + run1.failed);
    // 市场恢复 → 再点「抓底价」只补抓失败件并成功（若失败曾被缓存 null 则会零请求直跳）
    env.state.orderbookHandler = () => ({ success: true, data: { amtMinSellOrder: '700' } });
    await env.api.fetchPrices(items, 1);
    assert(items.every((i) => i.lowest === 700), '补抓后应拿到 700');
    assert(items.every((i) => i.no_market === false), '成功后 no_market 应清除');
  });

  await test('自动续抓：首轮限流失败后冷却补抓，单次调用内全部取到（v1.0.1）', async () => {
    // 首轮错误窗口：ob1/pv1(R0)、ob2/pv2(R1)、ob3(R2, 第 5 错熔断) → 全部未取到；
    // 续抓轮市场恢复（ob4 起、pv3 起成功）→ 8 件全部补齐。
    let obCalls = 0, pvCalls = 0;
    const env = makeEnv({
      orderbookHandler: () => (++obCalls <= 3 ? { __httpStatus: 403, body: {} }
                                              : { success: true, data: { amtMinSellOrder: '1200' } }),
      priceHandler: () => (++pvCalls <= 2 ? { __httpStatus: 403, body: {} }
                                          : { success: true, lowest_price: '$12.00' }),
    });
    const items = Array.from({ length: 8 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'R' + i, lowest: null }));
    await env.api.fetchPrices(items, 1, null, { resumeDelays: [40] });
    const run = env.api.lastPriceRun;
    assert(run.rounds === 2, '应自动续抓 1 轮, 实际 ' + run.rounds);
    assert(items.every((i) => i.lowest === 1200), '自动续抓后 8 件应全部拿到价格');
    assert(run.failed === 0 && run.priced === 8, '最终统计应 8 件有价 / 0 失败, 实际 ' +
      JSON.stringify({ p: run.priced, f: run.failed }));
  });

  await test('熔断短路不误判「无市场价」：熔断后剩余物品必须留待续抓（真实 bug 回归）', async () => {
    // 熔断时 jsonFetch 短路返回 {success:false,__httpStatus:0}；旧代码把
    // `!__httpStatus` 当成「HTTP 200 业务应答」→ 剩余物品被缓存成 null=no_market。
    // 修复后：短路绝不下「无市场价」结论，物品保持未取到并参与续抓。
    const env = makeEnv({
      orderbookHandler: () => ({ __httpStatus: 403, body: {} }),
      priceHandler: () => ({ __httpStatus: 403, body: {} }),
    });
    const items = Array.from({ length: 8 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'X' + i, lowest: null }));
    await env.api.fetchPrices(items, 1, null, { resumeDelays: [30, 30, 30, 30] });
    assert(items.every((i) => i.no_market !== true), '熔断短路件绝不能标记 no_market');
    assert(env.api.lastPriceRun.failed === 8, '8 件应全部计为未取到, 实际 ' + env.api.lastPriceRun.failed);
    // 恢复后补抓全部成功
    env.state.orderbookHandler = () => ({ success: true, data: { amtMinSellOrder: '900' } });
    env.state.priceHandler = () => ({ success: true, lowest_price: '$9.00' });
    await env.api.fetchPrices(items, 1);
    assert(items.every((i) => i.lowest === 900), '恢复后应全部取到 900');
  });

  await test('市场明确无挂单才缓存 null + no_market 标记（除徽章外都有价，判定必须权威）', async () => {
    let pvCalls = 0;
    const env = makeEnv({
      orderbookHandler: () => ({ success: true, data: { amtMinSellOrder: '0' } }), // 200 挂单 0
      priceHandler: () => { pvCalls++; return { success: false }; },               // 200 明确无记录
    });
    const items = [{ appid: '730', contextid: '2', name: 'NO_MKT', lowest: null }];
    await env.api.fetchPrices(items, 1);
    assert(items[0].lowest == null && items[0].no_market === true, '应标记 no_market');
    const before = pvCalls;
    await env.api.fetchPrices(items, 1); // 第二轮：命中 null 缓存，不再请求
    assert(pvCalls === before, '明确无市场数据应缓存 null，第二轮零请求');
  });

  await test('priceoverview 失败时不下「无市场价」结论（软失败/限流不毒化缓存 + 自动续抓有界）', async () => {
    let pvCalls = 0;
    const env = makeEnv({
      headers: { 'Retry-After': '0.001' },
      orderbookHandler: () => ({ success: false }), // 200 顶层失败：软信号，不算权威
      priceHandler: () => {
        pvCalls++;
        // 首轮耗尽全部重试（1 次初始 + 3 次重试）都 429，才是真正的失败轮
        return { __httpStatus: 429, body: {}, __notJson: true };
      },
    });
    const items = [{ appid: '730', contextid: '2', name: 'SOFT_FAIL', lowest: null }];
    await env.api.fetchPrices(items, 1, null, { resumeDelays: [30, 30, 30, 30] });
    // v1.4：429 不再在 jsonFetch 内内联重试 3 次；改为队尾重试（每组每轮最多 3 次尝试），
    // 自动续抓共 5 轮（1 初始 + 4 续抓）→ 5 × 3 = 15 次
    const run = env.api.lastPriceRun;
    assert(run.rounds === 5, '续抓轮次用尽应为 5 轮, 实际 ' + run.rounds);
    assert(pvCalls === 15, '5 轮 × 3 次 = 15 次 priceoverview 调用, 实际 ' + pvCalls);
    assert(items[0].lowest == null && items[0].no_market !== true,
      '限流轮不应标记 no_market（失败结论绝不缓存）');
    assert(run.failed === 1, '失败件应计入 run.failed, 实际 ' + (run && run.failed));
    // 市场恢复 → 再点「抓底价」补抓（若限流结果曾被毒化成缓存则不会发请求）
    env.state.priceHandler = () => ({ success: true, lowest_price: '$5.00' });
    await env.api.fetchPrices(items, 1);
    assert(items[0].lowest === 500, '恢复后应取到 500, 实际 ' + items[0].lowest);
  });

  await test('熔断后新一轮抓价自动重置风控状态（上轮熔断不殃及下轮 + 续抓轮次有界）', async () => {
    let bad = true;
    const env = makeEnv({
      orderbookHandler: () => (bad ? { __httpStatus: 403, body: {} }
                                   : { success: true, data: { amtMinSellOrder: '1200' } }),
      priceHandler: () => (bad ? { __httpStatus: 403, body: {} }
                               : { success: true, lowest_price: '$12.00' }),
    });
    const items = Array.from({ length: 6 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'C' + i, lowest: null }));
    await env.api.fetchPrices(items, 1, null, { resumeDelays: [30, 30, 30, 30] });
    assert((await env.api.status()).circuit_open === true, '持续 403 应触发熔断');
    assert(env.api.lastPriceRun.circuit_open === true, '运行统计应记录熔断');
    assert(env.api.lastPriceRun.rounds === 5, '自动续抓轮次用尽应为 5 轮, 实际 ' + env.api.lastPriceRun.rounds);
    assert(env.api.lastPriceRun.failed === 6, '全部失败件应计入 failed, 实际 ' + env.api.lastPriceRun.failed);
    bad = false; // 市场恢复
    await env.api.fetchPrices(items, 1);
    assert((await env.api.status()).circuit_open === false, '新一轮应重置熔断');
    assert(items.every((i) => i.lowest === 1200), '新一轮应全部拿到价格');
  });

  await test('UAH round 手续费 + 二分反算互逆', async () => {
    const env = makeEnv();
    assert(env.api.meta.use_round === true, 'UAH 应使用 round 规则');
    const plan = env.api.plan(
      [{ name: 'A', assetid: 'a', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: null }],
      { priceMode: 'fixed', fixedPrice: 1000 });
    assert(plan[0].ok && plan[0].listing === 1150,
      'received=1000 应得 listing=1150, 实际 ' + plan[0].listing);
    const back = env.api.plan(
      [{ name: 'A', assetid: 'a', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 1150 }],
      {});
    assert(back[0].received === 1000,
      '反算 received 应为 1000, 实际 ' + back[0].received);
  });

  await test('钱包发行商费为 0 时不得 falsy 回退成 10%（bug 回归）', async () => {
    // defPub=0 是合法值：曾因 `wallet_publisher_fee_percent_default || 0.10`
    // 被错误回退成 0.10，导致 market_fee=null 的物品多扣约 10% 发行商费、
    // 反推到手价偏低约 9%，挂单价低于底价造成亏损。
    // 与 SEE 对齐：字段存在（含 0）即用，仅 null/undefined 才回退。
    for (const code of [1, 18]) { // 1=USD(floor), 18=UAH(round)
      const env = makeEnv({ wallet: {
        wallet_currency_code: code,
        wallet_fee_percent: 0.05,
        wallet_publisher_fee_percent_default: 0, // 关键：钱包默认发行商费为 0
        wallet_fee_minimum: 1,
        wallet_fee_base: 0,
      } });
      assert(env.api.meta.publisher_fee === 0,
        '币种 ' + code + ' 的 publisher_fee 应保留 0, 实际 ' + env.api.meta.publisher_fee);
      const plan = env.api.plan(
        [{ name: 'A', assetid: 'a', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: null }],
        { priceMode: 'fixed', fixedPrice: 1000 });
      // 只有 5% Steam 手续费、无发行商费：steam=50, listing=1050（而非含 10% 的 1150）
      assert(plan[0].listing === 1050,
        '币种 ' + code + ' defPub=0 时 received=1000 应得 listing=1050, 实际 ' + plan[0].listing);
    }
  });

  await test('库存解析：过滤不可上架物品', async () => {
    const env = makeEnv({
      inventoryResponse: {
        success: true,
        descriptions: [
          { classid: '1', instanceid: '1', marketable: 1, market_hash_name: 'OK' },
          { classid: '2', instanceid: '2', marketable: 0, name: 'NO' },
        ],
        assets: [
          { assetid: 'a1', classid: '1', instanceid: '1', appid: 730, contextid: 2, amount: 1 },
          { assetid: 'a2', classid: '2', instanceid: '2', appid: 730, contextid: 2, amount: 1 },
        ],
      },
    });
    const items = await env.api.loadInventory('730', '2');
    assert(items.length === 1 && items[0].name === 'OK',
      '应只保留 1 件可售物品, 实际 ' + items.length);
  });

  await test('库存解析：隐藏不可售/不可交易，但 restriction 天数不误杀', async () => {
    const env = makeEnv({
      inventoryResponse: {
        success: true,
        descriptions: [
          { classid: '1', instanceid: '1', marketable: 1, market_hash_name: 'OK' },
          { classid: '2', instanceid: '2', marketable: 0, market_hash_name: 'NO_MARKET' },
          { classid: '3', instanceid: '3', marketable: 1, tradable: 0, market_hash_name: 'NO_TRADE' },
          // 真实 Steam：令牌重置后 mmr/mtr 长期保持历史天数 7，但 sellitem 仍放行。
          { classid: '4', instanceid: '4', marketable: 1, tradable: 1,
            market_marketable_restriction: 7, market_tradable_restriction: 7,
            market_hash_name: 'RESTRICTION_ONLY' },
        ],
        assets: ['1', '2', '3', '4'].map((n) => ({
          assetid: 'a' + n, classid: n, instanceid: n, appid: 730, contextid: 2, amount: 1,
        })),
      },
    });
    const items = await env.api.loadInventory('730', '2');
    assert(items.length === 2 && items.some((x) => x.name === 'OK') &&
           items.some((x) => x.name === 'RESTRICTION_ONLY'),
      'marketable=1/tradable=1 且仅有 restriction 的物品应可上架(SEE 同款), 实际 ' +
        items.map((x) => x.name).join(','));
    assert(items.hidden && items.hidden.total === 4 && items.hidden.hidden === 2,
      '隐藏统计应为 4 件中隐藏 2 件(不可市场出售+不可交易), 实际 ' +
        JSON.stringify(items.hidden));
    assert(items.hidden.reasons['不可市场出售'] === 1 &&
           items.hidden.reasons['不可交易'] === 1 &&
           !items.hidden.reasons['交易/市场冷却中'],
      'restriction 不应再产生“交易/市场冷却中”隐藏原因: ' +
        JSON.stringify(items.hidden.reasons));
    assert(items.hidden.coolDownDays === 7,
      '冷却天数仅作提示统计(7天), 不参与过滤, 实际 ' + items.hidden.coolDownDays);
  });

  await test('plan 预览：无底价 / 最低到手 / 正常', async () => {
    const env = makeEnv();
    const items = [
      { name: 'no-lowest', assetid: 'a', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: null },
      { name: 'low', assetid: 'b', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 500 },
      { name: 'ok', assetid: 'c', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 2000 },
    ];
    const plan = env.api.plan(items, { minReceived: 500 });
    assert(!plan[0].ok && plan[0].error === '无市场底价', '无底价项应跳过');
    assert(!plan[1].ok, '低于最低到手项应跳过');
    assert(plan[2].ok, '正常项应可上架');
  });

  await test('跟随市场最低价：undercut=0 时挂牌价=lowest（默认模式语义）', async () => {
    // 默认定价 = 跟随市场在售最低价：压价 0 时买家挂牌价应正好等于 lowest；
    // 压价 1 时低 1 个最小单位（排最前最快成交）。两种取整币种都要成立。
    for (const code of [1, 18]) { // 1=USD(floor), 18=UAH(round)
      const env = makeEnv({ wallet: { wallet_currency_code: code } });
      const item = { name: 'A', assetid: 'a', appid: '730', contextid: '2',
                     amount: 1, market_fee: null, lowest: 5000 };
      const p0 = env.api.plan([item], { priceMode: 'undercut', undercut: 0 })[0];
      const p1 = env.api.plan([item], { priceMode: 'undercut', undercut: 1 })[0];
      assert(p0.ok && p0.listing === 5000,
        '币种 ' + code + ' 压价0 时挂牌价应=5000, 实际 ' + p0.listing);
      assert(p1.ok && p1.listing === 4999,
        '币种 ' + code + ' 压价1 时挂牌价应=4999, 实际 ' + p1.listing);
      assert(p0.received === p1.received + 1,
        '币种 ' + code + ' 压价1 应比压价0 少 1 个最小单位到手');
    }
  });

  await test('正常批量出售：全成功且计数守恒', async () => {
    const env = makeEnv();
    const rep = await env.api.sell(mkItems(5), { delayMin: 1, delayMax: 1 });
    assert(rep.success === 5 && rep.failed === 0 && rep.skipped === 0,
      '应为 5/0/0, 实际 ' + JSON.stringify({ s: rep.success, f: rep.failed, k: rep.skipped }));
    assert(rep.success + rep.failed + rep.skipped === rep.total, '计数不守恒');
    assert(env.state.sellCalls.length === 5, '提交次数应为 5, 实际 ' + env.state.sellCalls.length);
  });

  await test('可重试错误：退避后重试成功', async () => {
    let n = 0;
    const env = makeEnv({
      sellHandler: () => (++n === 1
        ? { success: false, message: 'You cannot sell any items until your previous action completes.' }
        : { success: true }),
    });
    const rep = await env.api.sell(mkItems(1), { maxRetries: 3, retryWaitMin: 1, retryWaitMax: 1 });
    assert(rep.success === 1, '重试后应成功');
    assert(env.state.sellCalls.length === 2, '应提交 2 次, 实际 ' + env.state.sellCalls.length);
  });

  await test('致命错误中止：计数守恒（bug 探针）', async () => {
    const env = makeEnv({
      sellHandler: (body, n) => (n === 2
        ? { success: false, message: 'Error: session mismatch, please log in' }
        : { success: true }),
    });
    const rep = await env.api.sell(mkItems(3), { delayMin: 1, delayMax: 1 });
    assert(rep.aborted === true, '致命错误应中止');
    assert(rep.success + rep.failed + rep.skipped === rep.total,
      '计数不守恒: ' + rep.success + '+' + rep.failed + '+' + rep.skipped + ' != ' + rep.total
      + '（fatal 那件丢失）');
  });

  await test('停止语义 A：retry 退避中停止后不再提交（bug 探针）', async () => {
    let apiRef = null;
    const env = makeEnv({
      sellHandler: (body, n) => {
        if (n === 1) setTimeout(() => apiRef.stop(), 5);
        return { success: false, message: 'You cannot sell any items until your previous action completes.' };
      },
    });
    apiRef = env.api;
    const rep = await env.api.sell(mkItems(1), { maxRetries: 3, retryWaitMin: 50, retryWaitMax: 50 });
    assert(rep.aborted === true, '应标记为已中止');
    assert(env.state.sellCalls.length === 1,
      'stop 后不应再提交: 实际提交 ' + env.state.sellCalls.length + ' 次（期望 1）');
    assert(rep.success + rep.failed + rep.skipped === rep.total, '计数不守恒');
  });

  await test('停止语义 B：物品间延迟中停止，剩余计 skipped', async () => {
    let apiRef = null;
    const env = makeEnv({
      sellHandler: (body, n) => {
        if (n === 1) setTimeout(() => apiRef.stop(), 2);
        return { success: true };
      },
    });
    apiRef = env.api;
    const rep = await env.api.sell(mkItems(6), { delayMin: 60, delayMax: 60 });
    assert(env.state.sellCalls.length === 1,
      'stop 后只应提交 1 次, 实际 ' + env.state.sellCalls.length);
    assert(rep.success === 1 && rep.skipped === 5,
      '应为 1 成功 / 5 跳过, 实际 ' + JSON.stringify({ s: rep.success, k: rep.skipped }));
    assert(rep.success + rep.failed + rep.skipped === rep.total, '计数不守恒');
  });

  await test('停止响应性：物品间长延迟中停止应快速返回（bug 探针）', async () => {
    let apiRef = null;
    const env = makeEnv({
      sellHandler: (body, n) => {
        if (n === 1) setTimeout(() => apiRef.stop(), 5);
        return { success: true };
      },
    });
    apiRef = env.api;
    let done = false;
    const p = env.api.sell(mkItems(6), { delayMin: 2000, delayMax: 2000 })
      .then((rep) => { done = true; return rep; });
    await new Promise((r) => setTimeout(r, 400));
    assert(done, 'stop 后应在 400ms 内返回，而不是等满 2000ms 物品间延迟');
    const rep = await p;
    assert(env.state.sellCalls.length === 1, '只应提交 1 次');
    assert(rep.success + rep.failed + rep.skipped === rep.total, '计数不守恒');
  });

  await test('429 退避：priceoverview 首次 429 后重试成功', async () => {
    const env = makeEnv({
      headers: { 'Retry-After': '0.001' },
      priceHandler: (url, n) => (n === 1
        ? { __httpStatus: 429, body: {} }
        : { success: true, lowest_price: '$9.00' }),
    });
    const items = [{ appid: '730', contextid: '2', name: 'X', lowest: null }];
    await env.api.fetchPrices(items, 1);
    assert(items[0].lowest === 900, '重试后应拿到 900 分, 实际 ' + items[0].lowest);
    assert(env.state.priceCalls === 2, '应请求 2 次, 实际 ' + env.state.priceCalls);
  });

  await test('429 健壮性：连续 429 不抛异常且完整退避 + 自动续抓有界（bug 探针）', async () => {
    const env = makeEnv({
      headers: { 'Retry-After': '0.001' },
      priceHandler: () => ({ __httpStatus: 429, body: { __notJson: true } }),
    });
    const items = [{ appid: '730', contextid: '2', name: 'X', lowest: null }];
    let threw = false;
    try {
      await env.api.fetchPrices(items, 1, null, { resumeDelays: [30, 30, 30, 30] });
    } catch (e) {
      threw = true;
    }
    assert(!threw, '连续 429 不应向上传播异常');
    // v1.4：5 轮（1 初始 + 4 续抓）× 每轮每组最多 3 次尝试（初始 + 队尾重试 2 次）= 15 次
    assert(env.state.priceCalls === 15, '自动续抓后应共 15 次请求, 实际 ' + env.state.priceCalls);
    const run = env.api.lastPriceRun;
    assert(run.rounds === 5 && run.failed === 1, '5 轮 / 1 失败, 实际 ' +
      JSON.stringify({ r: run.rounds, f: run.failed }));
  });

  await test('大数据量压力：1000 件 plan + sell 全部正确', async () => {
    const env = makeEnv();
    const items = mkItems(1000);
    const plan = env.api.plan(items, { undercut: 1 });
    assert(plan.filter((p) => p.ok).length === 1000, '1000 件都应可上架');
    const rep = await env.api.sell(items, { delayMin: 0, delayMax: 0 });
    assert(rep.success === 1000, '应全部成功, 实际 ' + rep.success);
    assert(rep.success + rep.failed + rep.skipped === rep.total, '计数不守恒');
    assert(env.state.sellCalls.length === 1000, '提交次数应为 1000');
  });

  await test('sessionid 回退：cookie 缺失时读 g_sessionID', async () => {
    const env = makeEnv({ cookie: '' });
    const rep = await env.api.sell(mkItems(1), { delayMin: 0, delayMax: 0 });
    assert(rep.success === 1, '应上架成功');
    assert(env.state.sellCalls[0].sessionid === 'TESTSESSION',
      'sessionid 应回退到 g_sessionID, 实际 ' + env.state.sellCalls[0].sessionid);
  });

  await test('sessionid 全缺失：不提交且计数守恒', async () => {
    const env = makeEnv({ cookie: '', sessionId: null });
    const rep = await env.api.sell(mkItems(3), { delayMin: 0, delayMax: 0 });
    assert(env.state.sellCalls.length === 0, '不应提交任何 sellitem');
    assert(rep.failed === 3 && rep.success + rep.failed + rep.skipped === rep.total, '计数不守恒');
    assert((await env.api.status()).sessionid === null, 'status 应报告 sessionid 缺失');
  });

  await test('库存分页：more/last_assetid 自动翻页合并', async () => {
    const env = makeEnv({
      inventoryHandler: (url, n) => (n === 1
        ? { success: true, more: true, last_assetid: 'p2',
            descriptions: [{ classid: '1', instanceid: '1', marketable: 1, market_hash_name: 'A' }],
            assets: [{ assetid: 'a1', classid: '1', instanceid: '1', appid: 730, contextid: 2, amount: 1 }] }
        : { success: true, more: false,
            descriptions: [{ classid: '2', instanceid: '2', marketable: 1, market_hash_name: 'B' }],
            assets: [{ assetid: 'a2', classid: '2', instanceid: '2', appid: 730, contextid: 2, amount: 1 }] }),
    });
    const items = await env.api.loadInventory('730', '2');
    assert(items.length === 2 && items[1].name === 'B',
      '应合并两页, 实际 ' + JSON.stringify(items.map((i) => i.name)));
    assert(env.state.inventoryCalls === 2, '应请求 2 页, 实际 ' + env.state.inventoryCalls);
  });

  await test('零小数币种：JPY 价格不 ×100（SEE 币种清单）', async () => {
    const env = makeEnv({ wallet: { wallet_currency_code: 8 },
      priceHandler: () => ({ success: true, lowest_price: '\u00a51,234' }) });
    const items = [{ appid: '730', contextid: '2', name: 'X', lowest: null }];
    await env.api.fetchPrices(items, 1);
    assert(env.api.meta.price_unit === 1, 'price_unit 应为 1');
    assert(items[0].lowest === 1234, 'JPY 应为 1234 最小单位, 实际 ' + items[0].lowest);
  });

  await test('429 不是熔断错误（v1.4）：持续 429 有界重试、不触发熔断、不抛异常；新一轮可继续', async () => {
    const env = makeEnv({ headers: { 'Retry-After': '0.001' },
      priceHandler: () => ({ __httpStatus: 429, body: { __notJson: true } }) });
    const many = Array.from({ length: 8 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'I' + i, lowest: null }));
    await env.api.fetchPrices(many, 1, null, { resumeDelays: [30, 30, 30, 30] });
    // v1.4：429 走「退避 + 队尾重试」而不是 400/401/403 的熔断；轮次仍受续抓预算约束
    assert((await env.api.status()).circuit_open === false, '429 不应触发熔断');
    assert(env.api.lastPriceRun.circuit_open === false, 'run.circuit_open 应为 false');
    assert(env.api.lastPriceRun.rounds === 5, '自动续抓轮次用尽应为 5 轮, 实际 ' + env.api.lastPriceRun.rounds);
    assert(env.api.lastPriceRun.failed === 8, '8 件都应计为未取到, 实际 ' + env.api.lastPriceRun.failed);
    assert(many.every((i) => i.no_market !== true), '429 不得误判为 no_market');
    const before = env.state.priceCalls;
    // 用户再点一次/面板自动补抓：新一轮重置节流与退避，失败件未缓存所以会重新请求
    await env.api.fetchPrices(many.slice(0, 1), 1, null, { resumeDelays: [30, 30, 30, 30] });
    assert(env.state.priceCalls > before, '新一轮应继续重试');
    assert((await env.api.status()).circuit_open === false, '持续 429 仍不应熔断');
    env.api.reset();
    assert((await env.api.status()).circuit_open === false, 'reset 后 circuit_open=false');
  });

  await test('429 不阻塞整批：首次 429 后队尾重试成功，一轮内全部补齐且不回落 priceoverview（v1.4 抓全率核心）', async () => {
    const seen = new Map();
    const env = makeEnv({
      headers: { 'Retry-After': '0.001' },
      orderbookHandler: (url) => {
        const n = (seen.get(url) || 0) + 1;
        seen.set(url, n);
        return n === 1 ? { __httpStatus: 429, body: {} }
                       : { success: true, data: { amtMinSellOrder: '700' } };
      },
    });
    const items = Array.from({ length: 4 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'RL' + i, lowest: null }));
    const t0 = Date.now();
    await env.api.fetchPrices(items, 4, null, { resumeDelays: [30, 30, 30, 30] });
    const elapsed = Date.now() - t0;
    const run = env.api.lastPriceRun;
    assert(items.every((i) => i.lowest === 700), '4 件应在同一轮全部补齐, 实际 ' +
      items.filter((i) => i.lowest === 700).length + '/4');
    assert(run.rounds === 1, '不需要冷却续抓轮，应为 1 轮, 实际 ' + run.rounds);
    assert(run.failed === 0 && run.priced === 4, '统计应为 4 有价 / 0 失败');
    assert(run.circuit_open === false, '不应熔断');
    assert(env.state.priceCalls === 0, 'orderbook 429 不应回落 priceoverview, 实际 pv=' + env.state.priceCalls);
    assert(elapsed < 12000, '队尾重试不应被 Retry-After 内联重试拖慢, 实际 ' + elapsed + 'ms');
  });

  await test('429 退避不内联阻塞 worker：Retry-After=1s 时整批等待有界（v1.4）', async () => {
    const seen = new Map();
    const env = makeEnv({
      headers: { 'Retry-After': '1' },
      orderbookHandler: (url) => {
        const n = (seen.get(url) || 0) + 1;
        seen.set(url, n);
        return n === 1 ? { __httpStatus: 429, body: {} }
                       : { success: true, data: { amtMinSellOrder: '800' } };
      },
    });
    const items = Array.from({ length: 4 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'RB' + i, lowest: null }));
    const t0 = Date.now();
    await env.api.fetchPrices(items, 4);
    const elapsed = Date.now() - t0;
    assert(items.every((i) => i.lowest === 800), '4 件重试后都应拿到 800');
    // 旧版：每个 429 内联 sleep 1s×3，4 个物品串行最坏 >12s；
    // 新版：Retry-After 冷却窗按端点生效（连续 429 依次顺延 4×1s），之后统一重试；
    // 耗时约 4×1s 冷却 + 重试槽位 ≈ 7s，仍明显小于旧版串行内联重试。
    assert(elapsed < 10000, '整批应在冷却窗后有界完成, 实际 ' + elapsed + 'ms');
    assert(env.state.priceCalls === 0, '不应回落 priceoverview');
  });

  await test('sellitem 429：按 Retry-After 重试成功（v1.4）', async () => {
    const env = makeEnv({
      headers: { 'Retry-After': '0.001' },
      sellHandler: (body, n) => (n === 1 ? { __httpStatus: 429, body: {} } : { success: true }),
    });
    const items = [{ name: 'S429', assetid: 's1', appid: '730', contextid: '2', amount: 1,
                     market_fee: null, lowest: 1000 }];
    const rep = await env.api.sell(items, { delayMin: 0, delayMax: 0, retryWaitMin: 0, retryWaitMax: 0 });
    assert(rep.success === 1 && rep.failed === 0, '429 后应重试成功, 实际 ' + JSON.stringify({ s: rep.success, f: rep.failed }));
    assert(env.state.sellCalls.length === 2, '应提交 2 次, 实际 ' + env.state.sellCalls.length);
  });

  await test('抓底价可中止：stop() 后不再发请求，也不自动续抓', async () => {
    let apiRef = null;
    const env = makeEnv({ priceHandler: () => {
      if (apiRef) apiRef.stop();
      return { success: true, lowest_price: '$10.00' };
    } });
    apiRef = env.api;
    await env.api.fetchPrices(mkItems(10), 1, null, { resumeDelays: [30, 30, 30, 30] });
    assert(env.state.priceCalls === 1, 'stop 后应只有 1 次请求, 实际 ' + env.state.priceCalls);
    assert(env.api.lastPriceRun.aborted === true, '应记录中止且不进入续抓轮');
    assert(env.api.lastPriceRun.rounds === 1, '中止后不应续抓, 实际 ' + env.api.lastPriceRun.rounds + ' 轮');
  });

  await test('4xx 非 JSON 响应：给出明确错误而非解析异常', async () => {
    const env = makeEnv({ inventoryHandler: () => ({ __httpStatus: 403, body: { __notJson: true } }) });
    let err = '';
    try { await env.api.loadInventory('730', '2'); } catch (e) { err = String(e); }
    assert(err.indexOf('库存接口返回失败') !== -1, '应给出明确错误, 实际 ' + err);
  });

  await test('定价参数数值化：fixedPrice / minReceived 字符串输入', async () => {
    const env = makeEnv();
    const p = env.api.plan(
      [{ name: 'A', assetid: 'a', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 2000 }],
      { priceMode: 'fixed', fixedPrice: '1000', undercut: '-5', minReceived: '10' });
    assert(p[0].ok && p[0].received === 1000, 'fixedPrice 应数值化, 实际 ' + p[0].received);
  });

  await test('并发抓底价节流：相邻请求间隔 >= 560ms，不扎堆（bug 回归）', async () => {
    // 曾因多个 worker 基于同一 lastPriceAt 各自算相同 wait、睡相同时间后同时醒来，
    // 导致请求扎堆（间隔 0ms）绕过 PRICE_GAP_MS=600ms 的限流保护，反而更容易触发 429。
    // 修复为原子占位后，相邻发起间隔应稳定在 ~600ms（容忍调度误差，阈值取 560ms）。
    const stamps = [];
    const env = makeEnv({ priceHandler: () => {
      stamps.push(Date.now());
      return { success: true, lowest_price: '$10.00' };
    } });
    await env.api.fetchPrices(mkItems(5), 3);
    assert(stamps.length === 5, '应发出 5 次请求, 实际 ' + stamps.length);
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
    const minGap = Math.min.apply(null, gaps);
    assert(minGap >= 560,
      '相邻请求不应扎堆: 最小间隔 ' + minGap + 'ms, 间隔序列 ' + JSON.stringify(gaps));
  });

  await test('同名去重：堆叠物品共享一次请求，结果写回整组（v1.0.0 提速）', async () => {
    const env = makeEnv({ priceHandler: () => ({ success: true, lowest_price: '$10.00' }) });
    // 6 件物品只有 2 个不同的 名称|appid 组合 → 应只发 2 次请求
    const items = [
      { appid: '730', contextid: '2', name: 'Kilowatt Case', lowest: null },
      { appid: '730', contextid: '2', name: 'Kilowatt Case', lowest: null },
      { appid: '730', contextid: '2', name: 'Kilowatt Case', lowest: null },
      { appid: '730', contextid: '2', name: 'Fracture Case', lowest: null },
      { appid: '730', contextid: '2', name: 'Fracture Case', lowest: null },
      { appid: '730', contextid: '2', name: 'Kilowatt Case', lowest: null },
    ];
    await env.api.fetchPrices(items, 3);
    assert(env.state.priceCalls === 2, '同组只应发 2 次请求, 实际 ' + env.state.priceCalls);
    assert(items.every((i) => i.lowest === 1000), '结果应写回每一件（含堆叠重复项）');
  });

  await test('缓存命中不占节流槽：重复 fetchPrices 时零请求直读（v1.0.0 提速）', async () => {
    const env = makeEnv({ priceHandler: () => ({ success: true, lowest_price: '$10.00' }) });
    const items = mkItems(3);
    await env.api.fetchPrices(items, 1);
    assert(env.state.priceCalls === 3, '首轮应发 3 次请求');
    // null 结果（无市场价）也应被缓存：第二轮不再重复请求（旧实现 null 未缓存会重抓）
    const again = mkItems(3);
    await env.api.fetchPrices(again, 1);
    assert(env.state.priceCalls === 3, '第二轮应全部命中缓存, 请求次数 ' + env.state.priceCalls);
    assert(again.every((i) => i.lowest === 1000), '缓存结果应写回新一批物品');
  });

  await test('武器箱分类：tags(Type=container) 与名称特征（v1.0.0）', async () => {
    const env = makeEnv({
      inventoryResponse: {
        success: true,
        assets: [
          { assetid: '1', classid: '10', instanceid: '0', appid: 730, contextid: 2, amount: 1 },
          { assetid: '2', classid: '20', instanceid: '0', appid: 730, contextid: 2, amount: 1 },
          { assetid: '3', classid: '30', instanceid: '0', appid: 730, contextid: 2, amount: 1 },
          { assetid: '4', classid: '40', instanceid: '0', appid: 730, contextid: 2, amount: 1 },
        ],
        descriptions: [
          { classid: '10', instanceid: '0', marketable: 1, tradable: 1,
            market_hash_name: 'Kilowatt Case',
            tags: [{ category: 'Type', internal_name: 'container', name: '武器箱' }] },
          { classid: '20', instanceid: '0', marketable: 1, tradable: 1,
            market_hash_name: '古代武器箱', tags: [] },
          { classid: '30', instanceid: '0', marketable: 1, tradable: 1,
            market_hash_name: 'AK-47 | 红线 (略有磨损)',
            tags: [{ category: 'wearcategory', name: '略有磨损' }] },
          { classid: '40', instanceid: '0', marketable: 0, market_hash_name: '非卖品', tags: [] },
        ],
      },
    });
    const inv = await env.api.loadInventory('730', '2');
    const cat = {};
    inv.forEach((i) => { cat[i.name] = i.category; });
    assert(cat['Kilowatt Case'] === 'case', 'tags Type=container 应判 case');
    assert(cat['古代武器箱'] === 'case', '名称以"武器箱"结尾应判 case');
    assert(cat['AK-47 | 红线 (略有磨损)'] === 'other', '普通皮肤应为 other');
    assert(inv.length === 3, '不可售物品应默认隐藏, 实际 ' + inv.length);
  });

  await test('图标 URL 补全：相对 token 补 CDN 域名 + 96px 缩略图（v1.0.0）', async () => {
    const env = makeEnv({
      inventoryResponse: {
        success: true,
        assets: [
          { assetid: '1', classid: '10', instanceid: '0', appid: 730, contextid: 2, amount: 1 },
        ],
        descriptions: [{
          classid: '10', instanceid: '0', marketable: 1, tradable: 1,
          market_hash_name: 'Icon Test',
          icon_url: '-9a81dlWLtoken/360fx360f',
        }],
      },
    });
    const inv = await env.api.loadInventory('730', '2');
    const it = inv[0];
    assert(it.icon_url.indexOf('https://community.cloudflare.steamstatic.com/economy/image/') === 0,
      'icon_url 应补全 CDN 域名, 实际 ' + it.icon_url);
    assert(/\/96fx96f$/.test(it.icon_thumb), '缩略图应为 96px, 实际 ' + it.icon_thumb);
    assert(it.icon_url.indexOf('360fx360f') === -1 || it.icon_thumb !== it.icon_url,
      '大图应被替换为缩略图');
  });

  await test('分级节流：orderbook 主路径 ~200ms、priceoverview 回退保持 >=560ms（v1.0.2/v1.4 提速）', async () => {
    // 主路径 orderbook 限流宽松，间隔放宽到 250ms 提速；回退端点限流严格，
    // 仍须 >=560ms 防扎堆。两端点各自独立占位，互不干扰。
    const obStamps = [];
    const env = makeEnv({
      orderbookHandler: () => {
        obStamps.push(Date.now());
        return { success: true, data: { amtMinSellOrder: '1234' } };
      },
    });
    await env.api.fetchPrices(mkItems(6), 3);
    assert(obStamps.length === 6, '应发出 6 次 orderbook 请求, 实际 ' + obStamps.length);
    const obGaps = obStamps.slice(1).map((t, i) => t - obStamps[i]);
    const obMin = Math.min.apply(null, obGaps);
    // v1.10：基础间隔 200→150ms，连续成功可降到 70ms 下限（阈值取 45ms 容调度抖动）
    assert(obMin >= 45 && obMin < 560,
      'orderbook 间隔应在 150→70ms 提速档, 实际最小 ' + obMin + 'ms: ' + JSON.stringify(obGaps));

    // 回退路径：orderbook 全部软失败 → priceoverview，间隔仍须 >=560ms
    const pvStamps = [];
    const env2 = makeEnv({
      orderbookHandler: () => ({ success: false }),
      priceHandler: () => { pvStamps.push(Date.now()); return { success: true, lowest_price: '$10.00' }; },
    });
    await env2.api.fetchPrices(mkItems(6), 3);
    const pvGaps = pvStamps.slice(1).map((t, i) => t - pvStamps[i]);
    const pvMin = Math.min.apply(null, pvGaps);
    assert(pvMin >= 560,
      'priceoverview 回退间隔仍须 >=560ms 防风控, 实际最小 ' + pvMin + 'ms: ' + JSON.stringify(pvGaps));
  });

  await test('库存接口 duplicate(29) 反重放：随机 buster + 退避重试后成功（v1.1.1 bug 回归）', async () => {
    const seen = [];
    const env = makeEnv({
      inventoryHandler: (url, n) => {
        seen.push(url);
        // 前两次撞 Steam 的 duplicate 保护（HTTP 500 + 业务 error），第三次成功
        if (n <= 2) {
          return { __httpStatus: 500, body: {
            success: false,
            error: 'The request is a duplicate and the action has already occurred in the past, ignored this time (29)' } };
        }
        return { success: true, assets: [], descriptions: [] };
      },
    });
    const inv = await env.api.loadInventory('730', '2');
    assert(env.state.inventoryCalls === 3, '应在第 3 次请求成功, 实际调用 ' + env.state.inventoryCalls);
    assert(seen.every((u) => u.indexOf('x=1&_=') !== -1), '每次请求都应带随机 buster');
    assert(new Set(seen).size === seen.length, '重试 URL 必须各不相同（换 buster），否则仍撞 duplicate');
    assert(Array.isArray(inv), '最终应返回库存数组');
  });

  await test('orderbook 限流软失败不计入提速：连续软失败后恢复成功仍从 ~200ms 起步（v1.1.4/v1.4 bug 回归）', async () => {
    // bug：旧实现在 HTTP 层用 `!d || !d.__httpStatus` 判定提速成功，把 success:false
    // 软失败（HTTP 200 的限流软信号）也算成成功，导致间隔一路降到 150ms —— 越限流越快。
    // 修复后仅有效业务应答计入，故大量软失败后切到成功仍应从 250ms 档起步。
    const stamps = [];
    let obN = 0;
    const SOFT = 40;
    const env = makeEnv({
      orderbookHandler: () => {
        obN++;
        stamps.push(Date.now());
        return obN <= SOFT ? { success: false } : { success: true, data: { amtMinSellOrder: '1000' } };
      },
      priceHandler: () => ({ success: true, lowest_price: '$10.00' }),
    });
    const items = mkItems(SOFT + 12);
    items.forEach((it, i) => { it.lowest = null; it.name = 'SP_' + i; });
    await env.api.fetchPrices(items, 1, null, { resumeDelays: [1] });
    // 切换后的有效成功阶段（obN > SOFT）的 orderbook 间隔
    const after = stamps.slice(SOFT + 1);
    const gaps = after.slice(1).map((t, i) => t - after[i]);
    const first4avg = gaps.slice(0, 4).reduce((a, b) => a + b, 0) / Math.min(4, gaps.length);
    assert(first4avg >= 120,
      '软失败不应触发提速，恢复成功后起步间隔应 >=120ms（150ms 档），实际 ' + Math.round(first4avg) + 'ms');
  });


  await test('orderbook 自适应提速阶梯：首件立即发出，连续有效成功快速降到 70ms 档（v1.3.1 实测阈值）', async () => {
    const stamps = [];
    const env = makeEnv({
      orderbookHandler: () => {
        stamps.push(Date.now());
        return { success: true, data: { amtMinSellOrder: '1000' } };
      },
    });
    const items = Array.from({ length: 42 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'SPD' + i, lowest: null }));
    await env.api.fetchPrices(items, 1);
    assert(stamps.length === 42, '应发 42 次请求, 实际 ' + stamps.length);
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
    const last8avg = gaps.slice(-8).reduce((a, b) => a + b, 0) / 8;
    // v1.3.1：基础 150，每 4 次有效成功降 20，下限 70ms；约第 16 次成功触底
    assert(last8avg < 120 && last8avg >= 55,
      '连续成功后应降到 ~70-90ms 档, 实际末尾 8 次均值 ' + Math.round(last8avg) + 'ms');
    const early = gaps.slice(0, 4).reduce((a, b) => a + b, 0) / 4;
    assert(early >= 120 && early < 220, '起始应保持在 ~150ms 档, 实际 ' + Math.round(early) + 'ms');
    assert(last8avg < early - 45, '末尾间隔应明显低于起始');


  });

  await test('v1.5 批量压价：直接降低买家挂牌价，手续费取整不再吞掉压价', async () => {
    const env = makeEnv({ wallet: { wallet_currency_code: 1 } });
    const a = { name: 'A', assetid: 'p1', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 115 };
    const b = { name: 'B', assetid: 'p2', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 200 };
    const pa = env.api.plan([a], { priceMode: 'undercut', undercut: 5 })[0];
    const pb = env.api.plan([b], { priceMode: 'undercut', undercut: 5 })[0];
    assert(pa.ok && pa.listing === 110, '115 压价 5 应挂牌 110, 实际 ' + pa.listing);
    assert(pb.ok && pb.listing === 195, '200 压价 5 应挂牌 195, 实际 ' + pb.listing);
    const over = env.api.plan([a], { priceMode: 'undercut', undercut: 9999 })[0];
    assert(!over.ok && over.error === '价格低于最低可上架额', '压价超过底价应跳过而非负价');
  });

  await test('v1.5 单独改价 override：按买家价反推到手、只影响对应 assetid、非法值报错', async () => {
    const env = makeEnv({ wallet: { wallet_currency_code: 1 } });
    const items = [
      { name: 'A', assetid: 'o1', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 5000 },
      { name: 'B', assetid: 'o2', appid: '730', contextid: '2', amount: 1, market_fee: null, lowest: 5000 },
    ];
    const opts = { priceMode: 'undercut', undercut: 10, overrides: { o1: 4321 } };
    const ps = env.api.plan(items, opts);
    assert(ps[0].ok && ps[1].ok, '两件都应可上架: ' + JSON.stringify(ps));
    assert(ps[0].overridden === true && ps[0].listing === 4321,
      'o1 应按改价挂牌 4321, 实际 ' + ps[0].listing);
    // 手续费取整会让部分挂牌价不可达（比如 4990 落在 4988/4991 之间），
    // 未改价行应仍与「仅批量压价」的默认结果完全一致，且不高于目标价 4990。
    const pDefault = env.api.plan([items[1]], { undercut: 10 })[0];
    assert(ps[1].overridden === false && ps[1].listing === pDefault.listing && ps[1].listing <= 4990,
      `o2 应保持批量压价默认结果 ${pDefault.listing}（<=4990）, 实际 ${ps[1].listing}`);
    assert(JSON.stringify(Object.keys(opts.overrides)) === '["o1"]', 'plan 不应修改调用方 overrides');
    // fixed 模式下 override 仍优先
    const pf = env.api.plan(items, { priceMode: 'fixed', fixedPrice: 1000, overrides: { o1: 4321 } });
    assert(pf[0].listing === 4321 && pf[1].received === 1000, 'override 优先于固定到手价');
    // 非法 override：不得静默回退默认价
    for (const bad of [0, -5, 1.5, 'abc', null]) {
      const r = env.api.plan([items[0]], { overrides: { o1: bad } })[0];
      assert(!r.ok && r.error === '售价无效', '非法改价 ' + JSON.stringify(bad) + ' 应报售价无效, 实际 ' + JSON.stringify(r));
    }
    const low = env.api.plan([items[0]], { overrides: { o1: 1 } })[0];
    assert(!low.ok && low.error === '价格低于最低可上架额', '改价低于最低可上架额应跳过');
  });

  /* ---------------- v1.8 代码审计修复回归 ---------------- */
  await test('v1.8 HTTP 4xx 响应体伪造 success:true 不得绕过失败判定', async () => {
    const env = makeEnv({
      inventoryHandler: () => ({ __httpStatus: 403, body: {
        success: true,
        descriptions: [{ classid: '1', instanceid: '1', marketable: 1, market_hash_name: 'FAKE' }],
        assets: [{ assetid: 'f1', classid: '1', instanceid: '1', appid: 730, contextid: 2, amount: 1 }],
      } }),
    });
    let err = '';
    try { await env.api.loadInventory('730', '2'); } catch (e) { err = String(e); }
    assert(err.indexOf('库存接口返回失败') !== -1, '403 响应体带 success:true 仍应判失败, 实际: ' + err);
  });

  await test('v1.8 parsePrice：欧区点号千分位（1.234）不再被当成小数', async () => {
    const env = makeEnv({ priceHandler: () => ({ success: true, lowest_price: '1.234' }) });
    const items = [{ appid: '730', contextid: '2', name: 'EU_DOT', lowest: null }];
    await env.api.fetchPrices(items, 1);
    assert(items[0].lowest === 123400, '1.234 应解析为 1234 主单位=123400, 实际 ' + items[0].lowest);
    const env2 = makeEnv({ priceHandler: () => ({ success: true, lowest_price: '1.234.567' }) });
    const items2 = [{ appid: '730', contextid: '2', name: 'EU_DOT2', lowest: null }];
    await env2.api.fetchPrices(items2, 1);
    assert(items2[0].lowest === 123456700, '1.234.567 应解析为 1234567 主单位=123456700, 实际 ' + items2[0].lowest);
  });

  await test('v1.13 parsePrice：缺失尾零的单价按小数（$1.5 / 1,5 / $0.5），不误判千分位', async () => {
    const cases = [['$1.5', 150], ['1,5', 150], ['$0.5', 50], ['12,345.67', 1234567]];
    for (const [str, expect] of cases) {
      const env = makeEnv({ priceHandler: () => ({ success: true, lowest_price: str }) });
      const items = [{ appid: '730', contextid: '2', name: 'ONE_DEC_' + str, lowest: null }];
      await env.api.fetchPrices(items, 1);
      assert(items[0].lowest === expect,
        'parsePrice(' + str + ') = ' + items[0].lowest + ', 期望 ' + expect);
    }
  });

  await test('v1.5.2 parsePrice：UAH 逗号小数 3 位（2,167₴）按小数解析，不放大 1000 倍', async () => {
    const cases = [['2,167₴', 217], ['1,880₴', 188], ['4,00₴', 400], ['1,5₴', 150]];
    for (const [str, expect] of cases) {
      const env = makeEnv({ priceHandler: () => ({ success: true, lowest_price: str }) });
      const items = [{ appid: '730', contextid: '2', name: 'UAH_' + str, lowest: null }];
      await env.api.fetchPrices(items, 1);
      assert(items[0].lowest === expect,
        'parsePrice(' + str + ') = ' + items[0].lowest + ', 期望 ' + expect);
    }
  });

  await test('v1.8 重抓失败清理旧价/旧 no_market，避免把过期价当最新价', async () => {
    const env = makeEnv({
      orderbookHandler: () => ({ __httpStatus: 403, body: {} }),
      priceHandler: () => ({ __httpStatus: 403, body: {} }),
    });
    const items = [{ appid: '730', contextid: '2', name: 'STALE', assetid: 's1',
                     lowest: 555, buy_price: 444, no_market: true }];
    await env.api.fetchPrices(items, 1, null, { resumeDelays: [20] });
    assert(items[0].lowest == null && items[0].buy_price == null,
      '请求失败后不应保留旧价, 实际 ' + JSON.stringify(items[0]));
    assert(items[0].no_market !== true, '请求失败后不应保留旧 no_market=true');
    assert(env.api.lastPriceRun.failed === 1 && env.api.lastPriceRun.priced === 0,
      '统计应为 failed=1/priced=0, 实际 ' + JSON.stringify(env.api.lastPriceRun));
  });

  await test('v1.8 缓存明确无价命中时清除旧 lowest（状态自洽）', async () => {
    const ts = Date.now();
    const env = makeEnv({ sessionData: {
      '__sbs_price_cache__': JSON.stringify({
        '730|NO_CACHE_PRICE': { value: null, ts: ts, ttl: 30 * 60 * 1000 },
      }),
    } });
    const it = { appid: '730', contextid: '2', name: 'NO_CACHE_PRICE', assetid: 'n1',
                 lowest: 999, buy_price: 888, no_market: false };
    await env.api.fetchPrices([it], 1);
    assert(env.state.priceCalls === 0, '命中缓存不应发请求');
    assert(it.lowest == null && it.buy_price == null && it.no_market === true,
      '缓存 null 应清旧 lowest 并标记 no_market, 实际 ' + JSON.stringify(it));
  });

  await test('v1.8 缺失描述归为物品信息缺失；marketable 字段缺失按可售；非法 amount 归一', async () => {
    const env = makeEnv({ inventoryResponse: {
      success: true,
      descriptions: [{ classid: '1', instanceid: '1', market_hash_name: 'FIELD_MISSING' }],
      assets: [
        { assetid: 'a1', classid: '1', instanceid: '1', appid: 730, contextid: 2, amount: '0' },
        { assetid: 'a2', classid: '2', instanceid: '2', appid: 730, contextid: 2, amount: 'oops' },
      ],
    } });
    const items = await env.api.loadInventory('730', '2', null, { includeUnsellable: true });
    const ok = items.find((i) => i.assetid === 'a1');
    const missing = items.find((i) => i.assetid === 'a2');
    assert(ok && ok.sellable === true && ok.name === 'FIELD_MISSING',
      'marketable 字段缺失应按可售（与函数注释一致）, 实际 ' + JSON.stringify(ok));
    assert(missing && missing.sellable === false && missing.unsellable_reason === '物品信息缺失',
      '缺失描述应归为物品信息缺失, 实际 ' + JSON.stringify(missing));
    assert(ok.amount === 1 && missing.amount === 1, '非法/0 amount 应归一为 1');
    assert(items.hidden && items.hidden.reasons['物品信息缺失'] === 1, '隐藏原因统计应记录物品信息缺失');
  });

  await test('v1.8 plan 拒绝不可售/缺 assetid；sell 可脱离 api 调用且兼容旧熔断', async () => {
    const env = makeEnv();
    const p1 = env.api.plan([{ name: 'NO', assetid: 'x1', appid: '730', contextid: '2',
      amount: 1, sellable: false, unsellable_reason: '不可交易', lowest: 1000 }], {})[0];
    assert(!p1.ok && p1.error === '不可交易', '不可售物品应报不可交易, 实际 ' + JSON.stringify(p1));
    const p2 = env.api.plan([{ name: 'NOID', appid: '730', contextid: '2', amount: 1, lowest: 1000 }], {})[0];
    assert(!p2.ok && p2.error === '物品信息缺失', '缺 assetid 应报物品信息缺失, 实际 ' + JSON.stringify(p2));
    const sell = env.api.sell; // 脱离 this 调用
    const items = [{ name: 'DET', assetid: 'd1', appid: '730', contextid: '2', amount: 1,
                     market_fee: null, lowest: 1000 }];
    const rep = await sell(items, { delayMin: 0, delayMax: 0 });
    assert(rep.success === 1 && env.state.sellCalls.length === 1, '脱离 this 的 sell 仍应成功');
  });

  await test('v1.8 sell 跳过项也回调进度；count 与提交一致', async () => {
    const env = makeEnv();
    const items = [
      { name: 'SKIP', assetid: 's1', appid: '730', contextid: '2', amount: 1,
        sellable: false, unsellable_reason: '不可交易', lowest: 1000 },
      { name: 'OK', assetid: 'o1', appid: '730', contextid: '2', amount: 1,
        market_fee: null, lowest: 1000 },
    ];
    const events = [];
    const rep = await env.api.sell(items, { delayMin: 0, delayMax: 0,
      onProgress: (d, t, rec) => events.push({ d, t, ok: rec.ok, skipped: !!rec.skipped }) });
    assert(rep.skipped === 1 && rep.success === 1, '应为 1 跳过 / 1 成功');
    assert(events.length === 2 && events[0].d === 1 && events[0].skipped === true &&
      events[1].d === 2 && events[1].ok === true, '进度应对每个物品（含跳过）回调, 实际 ' + JSON.stringify(events));
    assert(env.state.sellCalls.length === 1 && env.state.sellCalls[0].assetid === 'o1',
      '只应提交 OK 物品');
  });

  await test('v1.8 cancel 缺 sessionid/listingId 时不发请求', async () => {
    const noSession = makeEnv({ cookie: '', sessionId: null });
    const r1 = await noSession.api.cancel('123');
    assert(r1.success === false && /sessionid/.test(r1.message || ''), '缺 sessionid 应直接拒绝, 实际 ' + JSON.stringify(r1));
    const env = makeEnv();
    const r2 = await env.api.cancel('');
    assert(r2.success === false && /listingId/.test(r2.message || ''), '缺 listingId 应直接拒绝, 实际 ' + JSON.stringify(r2));
  });

  await test('v1.9 批量搜索扫描：一页命中全部物品，覆盖旧价/旧 no_market，不再请求 orderbook', async () => {
    const names = Array.from({ length: 10 }, (_, i) => 'ScanItem' + i);
    let progress = 0;
    const env = makeEnv({
      searchHandler: () => ({
        success: true, start: 0, pagesize: 100, total_count: 10,
        results: names.map((n, i) => ({ hash_name: n, sell_price: 1000 + i * 100, sell_listings: 3 })),
      }),
    });
    const items = names.map((n, i) => ({
      appid: '730', contextid: '2', name: n, assetid: 's' + i,
      lowest: 9999, buy_price: 888, no_market: true,
    }));
    await env.api.fetchPrices(items, 4, (d) => { if (d > progress) progress = d; },
      { searchScan: true, searchGapStart: 1, searchGapFloor: 1 });
    assert(env.state.searchCalls === 1, '应只扫 1 页, 实际 ' + env.state.searchCalls);
    assert(env.state.orderbookCalls === 0 && env.state.priceCalls === 0,
      '搜索命中后不应再请求 orderbook/priceoverview');
    assert(items.every((it, i) => it.lowest === 1000 + i * 100 && it.no_market === false && it.buy_price === null),
      '搜索价格应写回整组并清理旧价/旧无价标记: ' + JSON.stringify(items[0]));
    const run = env.api.lastPriceRun;
    assert(run.search_pages === 1 && run.search_hits === 10 && run.priced === 10 && run.failed === 0,
      '统计应记录搜索页/命中并全部计价: ' + JSON.stringify(run));
    assert(progress === 10, 'onProgress 应回调到 10, 实际 ' + progress);
    assert(env.state.searchUrls[0].indexOf('sort_column=popular') !== -1 &&
      env.state.searchUrls[0].indexOf('count=100') !== -1 &&
      env.state.searchUrls[0].indexOf('norender=1') !== -1,
      '搜索 URL 参数应正确: ' + env.state.searchUrls[0]);
    assert(env.state.searchHeaders[0] && env.state.searchHeaders[0]['X-Requested-With'] === 'XMLHttpRequest',
      '搜索请求应带 X-Requested-With 头');
    const saved = env.sandbox.sessionStorage.getItem('__sbs_price_cache__');
    assert(saved && saved.indexOf('ScanItem0') !== -1, '搜索命中价格应写入 sessionStorage 缓存');
  });

  await test('v1.9 小分类跳过搜索扫描：7 组 < 8 直接走 orderbook', async () => {
    const env = makeEnv({
      searchHandler: () => { throw new Error('小分类不应搜索'); },
      orderbookHandler: () => ({ success: true, data: { amtMinSellOrder: '777' } }),
    });
    const items = mkItems(7);
    await env.api.fetchPrices(items, 4, null, { searchScan: true, searchGapStart: 1, searchGapFloor: 1 });
    assert(env.state.searchCalls === 0, '小分类不应发搜索请求');
    assert(env.state.orderbookCalls === 7, '7 件均应走 orderbook, 实际 ' + env.state.orderbookCalls);
    assert(items.every((it) => it.lowest === 777), 'orderbook 价格应正确');
  });

  await test('v1.9 搜索返回非 JSON：只关闭搜索并回退 orderbook，不判整轮失效', async () => {
    const env = makeEnv({
      searchHandler: () => ({ __notJson: true }),
      orderbookHandler: () => ({ success: true, data: { amtMinSellOrder: '888' } }),
    });
    const items = mkItems(8).concat(mkItems(8).map((it, i) => Object.assign({}, it,
      { name: 'Other' + i, assetid: 'b' + i, appid: '570' })));
    await env.api.fetchPrices(items, 4, null, { searchScan: true, searchGapStart: 1, searchGapFloor: 1 });
    assert(env.state.searchCalls === 1, '首个分类非 JSON 后应关闭扫描，不再扫其他分类, 实际 ' + env.state.searchCalls);
    assert(env.state.orderbookCalls === 16, '16 件应全部回退 orderbook, 实际 ' + env.state.orderbookCalls);
    assert(items.every((it) => it.lowest === 888 && it.no_market !== true), '回退后应全部拿到价格');
    const run = env.api.lastPriceRun;
    assert(run.priced === 16 && run.failed === 0 && run.search_pages === 0,
      '非 JSON 不应算搜索页/失败: ' + JSON.stringify(run));
  });

  await test('v1.9 搜索 429：立即回退 orderbook，不阻塞、不熔断、不误判 no_market', async () => {
    const env = makeEnv({
      searchHandler: () => ({ __httpStatus: 429, body: {} }),
      orderbookHandler: () => ({ success: true, data: { amtMinSellOrder: '666' } }),
    });
    const items = mkItems(8);
    const t0 = Date.now();
    await env.api.fetchPrices(items, 4, null, { searchScan: true, searchGapStart: 1, searchGapFloor: 1 });
    const elapsed = Date.now() - t0;
    assert(env.state.searchCalls === 1, '搜索 429 后不应反复重试搜索, 实际 ' + env.state.searchCalls);
    assert(env.state.orderbookCalls === 8, '应立即回退 orderbook 处理 8 件, 实际 ' + env.state.orderbookCalls);
    assert(items.every((it) => it.lowest === 666 && it.no_market !== true), 'orderbook 应补齐全部价格');
    assert(env.api.lastPriceRun.circuit_open === false, '搜索 429 不应熔断');
    assert(elapsed < 5000, '不应等待搜索冷却阻塞 orderbook, 实际 ' + elapsed + 'ms');
  });

  await test('v1.9 搜索多页：命中多继续翻页，低命中页停扫并把剩余交回 orderbook', async () => {
    const names = Array.from({ length: 12 }, (_, i) => 'PItem' + i);
    const filler = (n) => Array.from({ length: n }, (_, i) => ({ hash_name: 'Filler' + i, sell_price: 1 }));
    const env = makeEnv({
      searchHandler: (url, n) => {
        if (n === 1) {
          return { success: true, start: 0, pagesize: 100, total_count: 5000,
            results: names.slice(0, 5).map((nm, i) => ({ hash_name: nm, sell_price: 2000 + i * 10 }))
              .concat(filler(95)) };
        }
        return { success: true, start: 100, pagesize: 100, total_count: 5000,
          results: [{ hash_name: names[5], sell_price: 2050 }].concat(filler(99)) };
      },
      orderbookHandler: () => ({ success: true, data: { amtMinSellOrder: '777' } }),
    });
    const items = names.map((n, i) => ({ appid: '730', contextid: '2', name: n, assetid: 'p' + i, lowest: null }));
    await env.api.fetchPrices(items, 4, null, { searchScan: true, searchGapStart: 1, searchGapFloor: 1, searchStopHits: 3 });
    assert(env.state.searchCalls === 2, '第 1 页 5 命中 >3 应翻第 2 页, 实际 ' + env.state.searchCalls);
    assert(env.state.searchUrls[1].indexOf('start=100') !== -1, '第 2 页 start 应为 100');
    assert(env.state.orderbookCalls === 6, '第 2 页仅 1 命中应停扫，剩余 6 件走 orderbook, 实际 ' + env.state.orderbookCalls);
    assert(items.slice(0, 6).every((it, i) => it.lowest === (i < 5 ? 2000 + i * 10 : 2050)), '前 6 件应为搜索价');
    assert(items.slice(6).every((it) => it.lowest === 777), '后 6 件应为 orderbook 价');
    assert(env.api.lastPriceRun.search_hits === 6 && env.api.lastPriceRun.search_pages === 2,
      '搜索统计应为 6 命中 / 2 页: ' + JSON.stringify(env.api.lastPriceRun));
  });

  await test('v1.10 搜索低命中页早停：默认阈值下第 1 页 5 命中不再翻页，直接交给 orderbook', async () => {
    const names = Array.from({ length: 12 }, (_, i) => 'LowHit' + i);
    const filler = (n) => Array.from({ length: n }, (_, i) => ({ hash_name: 'Filler' + i, sell_price: 1 }));
    const env = makeEnv({
      searchHandler: () => ({ success: true, start: 0, pagesize: 100, total_count: 5000,
        results: names.slice(0, 5).map((nm, i) => ({ hash_name: nm, sell_price: 2000 + i * 10 })).concat(filler(95)) }),
      orderbookHandler: () => ({ success: true, data: { amtMinSellOrder: '777' } }),
    });
    const items = names.map((n, i) => ({ appid: '730', contextid: '2', name: n, assetid: 'lh' + i, lowest: null }));
    await env.api.fetchPrices(items, 4, null, { searchScan: true, searchGapStart: 1, searchGapFloor: 1 });
    assert(env.state.searchCalls === 1, '低命中页不应继续翻第 2 页, 实际 ' + env.state.searchCalls);
    assert(env.state.orderbookCalls === 7, '剩余 7 件应直接走 orderbook, 实际 ' + env.state.orderbookCalls);
    assert(items.slice(0, 5).every((it, i) => it.lowest === 2000 + i * 10), '前 5 件应为搜索价');
    assert(items.slice(5).every((it) => it.lowest === 777), '后 7 件应为 orderbook 价');
    assert(env.api.lastPriceRun.search_pages === 1 && env.api.lastPriceRun.search_hits === 5,
      '搜索统计应为 1 页 / 5 命中: ' + JSON.stringify(env.api.lastPriceRun));
  });

  await test('v1.10 低产搜索冷却：同分类自动重抓不重复浪费搜索请求', async () => {
    const names = Array.from({ length: 10 }, (_, i) => 'CoolItem' + i);
    let failMode = true;
    const env = makeEnv({
      searchHandler: () => ({ success: true, start: 0, pagesize: 100, total_count: 5000,
        results: names.slice(0, 2).map((nm, i) => ({ hash_name: nm, sell_price: 1000 + i })) }),
      orderbookHandler: () => { if (failMode) throw new Error('net down'); return { success: true, data: { amtMinSellOrder: '777' } }; },
      priceHandler: () => { if (failMode) throw new Error('net down'); return { success: true, lowest_price: '$7.77' }; },
    });
    const items = names.map((n, i) => ({ appid: '730', contextid: '2', name: n, assetid: 'ci' + i, lowest: null }));
    await env.api.fetchPrices(items, 4, null, { searchScan: true, resumeDelays: [0], searchGapStart: 1, searchGapFloor: 1 });
    assert(env.state.searchCalls === 1, '首次应扫 1 页搜索, 实际 ' + env.state.searchCalls);
    assert(env.api.lastPriceRun.failed > 0, '网络失败应保留未取到件');
    failMode = false;
    await env.api.fetchPrices(items, 4, null, { searchScan: true, resumeDelays: [0], searchGapStart: 1, searchGapFloor: 1 });
    assert(env.state.searchCalls === 1, '低产分类冷却期内不应再次请求搜索, 实际 ' + env.state.searchCalls);
    assert(items.every((it) => it.lowest > 0), '第二次应补齐全部价格');
    // 首次抓取含 1 次续抓轮（失败重试 8×2=16 次），第二次网络恢复只补 8 件
    assert(env.state.orderbookCalls === 24, '两次抓取 orderbook 调用应为 16+8=24, 实际 ' + env.state.orderbookCalls);
  });

  await test('v1.10 429 宽限：4 并发首波全 429 不立刻停轮，冷却后同轮补齐', async () => {
    const seen = new Map();
    const env = makeEnv({
      headers: { 'Retry-After': '0.001' },
      orderbookHandler: (url) => {
        const n = (seen.get(url) || 0) + 1;
        seen.set(url, n);
        return n === 1 ? { __httpStatus: 429, body: {} }
                       : { success: true, data: { amtMinSellOrder: '900' } };
      },
    });
    const items = Array.from({ length: 4 }, (_, i) =>
      ({ appid: '730', contextid: '2', name: 'Wave' + i, assetid: 'w' + i, lowest: null }));
    const t0 = Date.now();
    await env.api.fetchPrices(items, 4, null, { resumeDelays: [5000, 5000, 5000, 5000] });
    const elapsed = Date.now() - t0;
    assert(items.every((it) => it.lowest === 900), '4 件应全部重试成功');
    assert(env.api.lastPriceRun.rounds === 1, '不应因首波 4 个 429 提前结束本轮, 实际轮次 ' +
      env.api.lastPriceRun.rounds);
    assert(elapsed < 4500, '不应进入 5s 级续抓冷却, 实际 ' + elapsed + 'ms');
  });

  await test('v1.9 搜索分类顺序遵循 priority；results_html 旧格式可兜底解析', async () => {
    const env = makeEnv({
      searchHandler: (url, n) => {
        if (url.indexOf('appid=570') !== -1 && n === 1) {
          return { success: true, start: 0, pagesize: 100, total_count: 8,
            results: Array.from({ length: 8 }, (_, i) => ({ hash_name: 'B' + i, sell_price: 500 + i })) };
        }
        return { success: true, start: 0, pagesize: 1, total_count: 8,
          results_html: '<a class="market_listing_row_link" data-hash-name="A0" href="/market/listings/730/A0">' +
            '<span class="market_listing_price_with_fee">$12.34</span></a>' };
      },
      orderbookHandler: () => ({ success: true, data: { amtMinSellOrder: '321' } }),
    });
    const items = Array.from({ length: 8 }, (_, i) => ({ appid: '730', contextid: '2', name: 'A' + i, assetid: 'a' + i, lowest: null }))
      .concat(Array.from({ length: 8 }, (_, i) => ({ appid: '570', contextid: '2', name: 'B' + i, assetid: 'b' + i, lowest: null })));
    await env.api.fetchPrices(items, 4, null, {
      searchScan: true, searchGapStart: 1, searchGapFloor: 1, priority: ['570|B0'],
    });
    assert(env.state.searchCalls === 2, '两个分类均满足阈值，应各扫 1 页');
    assert(env.state.searchUrls[0].indexOf('appid=570') !== -1, 'priority 所在分类应最先扫描');
    assert(env.state.searchUrls[1].indexOf('appid=730') !== -1, '另一分类随后扫描');
    assert(items[8].lowest === 500, 'appid 570 组应由 results[] 命中 500');
    assert(items[0].lowest === 1234, 'results_html 旧格式应解析出 $12.34=1234, 实际 ' + items[0].lowest);
    assert(env.state.orderbookCalls === 7, 'results_html 仅命中 1 件，剩余 7 件走 orderbook, 实际 ' + env.state.orderbookCalls);
  });

  /* ---------------------------------------------------------------- */
  await test('v1.9 搜索请求在途时 stop()：不应用该页结果、不翻页、不自动续抓', async () => {
    let apiRef = null;
    const names = Array.from({ length: 8 }, (_, i) => 'StopSearch' + i);
    const env = makeEnv({
      searchHandler: () => {
        if (apiRef) apiRef.stop();
        return { success: true, start: 0, pagesize: 100, total_count: 8,
          results: names.map((n) => ({ hash_name: n, sell_price: 1234 })) };
      },
      orderbookHandler: () => { throw new Error('stop 后不应再走 orderbook'); },
    });
    apiRef = env.api;
    const items = names.map((n, i) => ({ appid: '730', contextid: '2', name: n, assetid: 'st' + i, lowest: null }));
    await env.api.fetchPrices(items, 4, null, { searchScan: true, searchGapStart: 1, searchGapFloor: 1 });
    assert(env.state.searchCalls === 1, '只应发出 1 次搜索请求, 实际 ' + env.state.searchCalls);
    assert(env.state.orderbookCalls === 0 && env.state.priceCalls === 0, 'stop 后不应再走逐件链路');
    assert(items.every((it) => it.lowest == null && it.no_market !== true), '在途页结果不应落价');
    assert(env.api.lastPriceRun.aborted === true && env.api.lastPriceRun.search_pages === 0,
      '应记录中止且未计入搜索页: ' + JSON.stringify(env.api.lastPriceRun));
  });

  /* ---------------------------------------------------------------- */
  const failed = results.filter((r) => !r.ok);
  console.log('\n=== 结果：' + (results.length - failed.length) + '/' + results.length + ' 通过 ===');
  if (failed.length) {
    console.log('\n未通过：');
    failed.forEach((r) => console.log('  - ' + r.name + ' :: ' + r.err));
    process.exit(1);
  }
  process.exit(0);
}

run().catch((e) => {
  console.error('测试运行器异常：', e);
  process.exit(2);
});
