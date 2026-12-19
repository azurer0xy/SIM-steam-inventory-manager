/* =============================================================================
 * background.js v1.1.0 —— SIM 静默后台定时抓底价（MV3 Service Worker）
 *
 * 目标：用户打开扩展面板时底价已经在手里，0 等待。
 * 节奏：不追极限速度，只保证“打开就能用”——有价 4 分钟刷一次（页面缓存 TTL 5 分钟），
 *       无挂单 25 分钟刷一次（页面 TTL 30 分钟）；大库存时按“最旧优先”轮转，
 *       尽量让每一件都不超过 15 分钟（serveTTLMs），页面仍可先用缓存价立即出价。
 *
 * 登录态：依赖浏览器本来就有的 Steam 登录 cookie（不读不偷）。
 *   manifest 的 host_permissions 覆盖 steamcommunity.com 后，Service Worker 里
 *   fetch(credentials:'include') 会自动带上登录态，接口与页面内请求等价。
 *
 * 调度（chrome.alarms 每分钟醒一次；Chrome 会把空闲 ~30s 的 SW 挂起，靠 alarm 唤醒）：
 *   读 sim_bg_inventory（内容端自动上报）/ sim_bg_prices（价格表）
 *   → 挑出该刷新的条目（按 ts 最旧优先）→ 每批 perBatch 件调用 price-search-batch.js
 *   → 结果写回 sim_bg_prices: { 'appid|name': { p, ts, ttl } }
 *   一次唤醒内循环多批，直到刷完或触及预算（默认 210s，留在 SW 单事件 5 分钟上限内）。
 *   每批结束立即落盘：SW 被回收也不会丢进度。
 *
 * 提醒（chrome.notifications，全部节流去重）：
 *   · 首次：开始建价格表时提醒“共 N 件，约 X 分钟，期间打开面板可能仍需等待”；
 *           全部覆盖后提醒“后台价格已就绪”。
 *   · 掉登录：模块记 login_required → 提醒“登录态失效已暂停，请重新登录 steamcommunity.com”，
 *           点击通知直接打开库存页；恢复后提示一次“已恢复”。
 *   · 长等待：抓取进行超过 60s 或面板打开时仍有大量待刷新 → 提醒进度与预计剩余时间。
 *   · 依赖 manifest permissions 里的 "notifications"；没有权限时所有提醒自动静默跳过。
 *
 * 防限流：
 *   · 429 → 整轮立刻停，整体冷却 cooldownOn429Ms（默认 30 分钟；Steam 429 是小时级惩罚，
 *     惩罚期内继续请求会续期）。不自动在 SW 里长时间等待。
 *   · 401/403/非 JSON（登录页）→ 暂停后台，等 sim:login-ok 恢复。
 *   · 用户正在面板里手动抓价（sim:busy）→ 后台让路，不叠加请求。
 *   · 后台节奏比页面保守：起始 2.2~3.2s，稳后最快 1.4~2.0s，429 后抬到 6~9s 档。
 *
 * 消息（bridge.js 中继 MAIN world，或 ISOLATED 直连）：
 *   sim:inventory { items } | sim:wallet { currency, priceUnit } | sim:busy { on }
 *   sim:getPrices → { ok, prices } | sim:login-ok | sim:kick | sim:status
 *
 * 数据（chrome.storage.local）：
 *   sim_bg_cfg / sim_bg_inventory / sim_bg_wallet / sim_bg_prices / sim_bg_state / sim_bg_notify
 * ========================================================================== */
'use strict';

importScripts('price-search-batch.js');
var PS = self.SIMPriceSearch;

var ALARM = 'sim-price-tick';
var BASE = 'https://steamcommunity.com';
var KEYS = ['sim_bg_cfg', 'sim_bg_inventory', 'sim_bg_prices', 'sim_bg_state', 'sim_bg_wallet'];
var ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAAAA8klEQVR42u3SMQ0AAAjAMHzgEfMIABsk9JiBpZHVo7+FCQAYAYAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAgAAEwAwAgABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQDdaE8zJQwURtEsAAAAASUVORK5CYII=';

var DEFAULTS = {
  refreshMs: 4 * 60 * 1000,          // 有价：4 分钟刷一次（页面缓存 TTL 5 分钟 → 打开时新鲜）
  noMarketRefreshMs: 25 * 60 * 1000, // 无挂单：25 分钟刷一次（页面 TTL 30 分钟）
  serveTTLMs: 15 * 60 * 1000,        // 写进价格表的有效 TTL：大库存轮不过来时，页面仍可先用 15 分钟内的缓存价秒出价
  perBatch: 16,                      // 一批抓多少条（一次 fetchPrices 调用）
  runBudgetMs: 210 * 1000,           // 单次唤醒最长运行时间（SW 单事件 5 分钟上限，留余量）
  cooldownOn429Ms: 30 * 60 * 1000,   // 被 429 后整体冷却
  idleRetryMs: 60 * 1000,            // 一轮 0 进展（网络异常等）后多久再试
  maxInventory: 3000,                // 库存清单上限
  maxRequestsPerBatch: 80,           // 单批请求上限（模块 maxRequests）
  maxPriceoverviewPerRun: 0,         // 后台只用 orderbook（priceoverview 重限流）
  maxOrderbookPerRun: 24,            // 单批 orderbook 预算
  gapMin: 700, gapMax: 1100,         // 后台节奏档（模块自适应会降到 floor）
  gapFloorMin: 500, gapFloorMax: 750,
  gapCeilMin: 4000, gapCeilMax: 6000,
  maxPriceAgeMs: 6 * 3600 * 1000,    // 价格表里超过 6 小时的条目清掉
  slowNotifyAfterMs: 60 * 1000,      // 单轮运行超过多久提醒一次进度
};

var running = false;
var pageBusyUntil = 0;

function logErr(e) { try { console.warn('[SIM bg]', e && e.message ? e.message : e); } catch (x) {} }

function localGet(keys) {
  return new Promise(function (resolve) {
    try { chrome.storage.local.get(keys, function (d) { resolve(d || {}); }); } catch (e) { resolve({}); }
  });
}
function localSet(obj) {
  return new Promise(function (resolve) {
    try { chrome.storage.local.set(obj, function () { resolve(); }); } catch (e) { resolve(); }
  });
}
function itemKey(it) { return String(it.appid) + '|' + String(it.name); }
function estMinutes(n) { return Math.max(1, Math.ceil((Number(n) || 0) * 2.6 / 60)); }

// ---- 系统通知（去重节流；没装 notifications 权限就静默跳过）--------------------------
var notifyUrls = {};
function notifyOnce(id, title, message, throttleMs, onClickUrl) {
  return localGet(['sim_bg_notify']).then(function (d) {
    var map = (d.sim_bg_notify && typeof d.sim_bg_notify === 'object') ? d.sim_bg_notify : {};
    var now = Date.now();
    if (map[id] && now - map[id] < (Number(throttleMs) || 600000)) return false;
    map[id] = now;
    Object.keys(map).forEach(function (k) { if (now - map[k] > 24 * 3600 * 1000) delete map[k]; });
    return localSet({ sim_bg_notify: map }).then(function () {
      try {
        if (typeof chrome !== 'undefined' && chrome.notifications && typeof chrome.notifications.create === 'function') {
          var nid = 'sim-' + id + '-' + now;
          chrome.notifications.create(nid, {
            type: 'basic', iconUrl: ICON, title: title, message: message, priority: 1,
          }, function () { try { void chrome.runtime.lastError; } catch (e) {} });
          if (onClickUrl) notifyUrls[nid] = onClickUrl;
        }
      } catch (e) { /* 无权限/不支持：忽略 */ }
      return true;
    });
  }).catch(function () { return false; });
}

// ---- 数据工具 ---------------------------------------------------------------------
// 读价格表 + 挑出该刷新的条目（最旧优先，大库存轮转时老的先补）
function pickOverdue(inv, prices, cfg, now) {
  var out = [];
  for (var i = 0; i < inv.length; i++) {
    var it = inv[i];
    if (!it || it.appid == null || it.name == null) continue;
    var e = prices[itemKey(it)];
    if (!e || typeof e.ts !== 'number') { out.push({ it: it, ts: -1 }); continue; }
    var ttl = Number(e.p) > 0 ? cfg.refreshMs : cfg.noMarketRefreshMs;
    if (now - e.ts > ttl) out.push({ it: it, ts: e.ts });
  }
  out.sort(function (a, b) { return a.ts - b.ts; });
  var list = [];
  for (var j = 0; j < out.length; j++) list.push(out[j].it);
  return list;
}

// 以页面最近一次上报的分类库存清单为准（替换而非并集）：
// 用户切换 CS2 / Steam 卡牌后，后台不应该还拿旧分类的清单继续刷请求。
function mergeInventory(items, cfg) {
  return localGet(['sim_bg_inventory']).then(function (d) {
    var map = {};
    var added = 0;
    for (var j = 0; j < (items || []).length; j++) {
      var it = items[j];
      if (!it || it.appid == null || it.name == null) continue;
      var k = String(it.appid) + '|' + String(it.name);
      if (!map[k]) { map[k] = { appid: String(it.appid), name: String(it.name) }; added++; }
    }
    var keys = Object.keys(map);
    if (keys.length > cfg.maxInventory) keys = keys.slice(keys.length - cfg.maxInventory);
    var list = [];
    for (var x = 0; x < keys.length; x++) list.push(map[keys[x]]);
    return localSet({ sim_bg_inventory: { items: list, updatedAt: Date.now() } }).then(function () { return added; });
  });
}

// ---- 后台抓取主流程 ---------------------------------------------------------------
function tick() {
  if (running) return Promise.resolve();
  running = true;
  var keep = setInterval(function () { try { chrome.runtime.getPlatformInfo(function () {}); } catch (e) {} }, 20000);
  var state = {};
  var prices = {};
  return localGet(KEYS).then(function (st) {
    var cfg = Object.assign({}, DEFAULTS, st.sim_bg_cfg || {});
    state = Object.assign({}, st.sim_bg_state || {});
    prices = st.sim_bg_prices || {};
    var wallet = st.sim_bg_wallet || {};
    var inv = (st.sim_bg_inventory && st.sim_bg_inventory.items) || [];
    var now = Date.now();
    if (!inv.length) return;
    if (state.busyUntil && now < state.busyUntil) return;
    if (state.pausedUntil && now < state.pausedUntil) return;
    if (pageBusyUntil && now < pageBusyUntil) return;
    if (state.cooldownUntil && now < state.cooldownUntil) return;
    if (state.login_required) return;

    var deadline = now + Math.max(30000, Number(cfg.runBudgetMs) || 210000);
    state.busyUntil = deadline + 30000;
    var curOverdue = pickOverdue(inv, prices, cfg, now);
    if (!curOverdue.length) { state.busyUntil = 0; return; }
    // 首次建价格表：先给用户一个预期
    if (!state.firstDone) {
      notifyOnce('sim-first-start', 'SIM 后台抓价已开始',
        '正在后台首次建立价格表，共 ' + inv.length + ' 件，预计约 ' + estMinutes(curOverdue.length) + ' 分钟。这期间打开面板可能还需等待；完成后会提示你。', 10 * 60 * 1000);
    }
    return localSet({ sim_bg_state: state }).then(function () {
      return runLoop(cfg, state, prices, wallet, inv, deadline);
    });
  }).catch(logErr).then(function () {
    clearInterval(keep);
    running = false;
  });

  function runLoop(cfg, state, prices, wallet, inv, deadline) {
    var processed = 0, batches = 0, lastRun = null;
    var hasCur = wallet.currency != null && isFinite(Number(wallet.currency));
    var startedAt = Date.now();
    var lastProgressAt = 0;
    function next() {
      if (Date.now() >= deadline) return Promise.resolve();
      if (pageBusyUntil && Date.now() < pageBusyUntil) return Promise.resolve();
      var now = Date.now();
      var overdue = pickOverdue(inv, prices, cfg, now);
      if (!overdue.length) return Promise.resolve();
      var batch = overdue.slice(0, Math.max(1, Number(cfg.perBatch) || 12)).map(function (x) {
        return { appid: String(x.appid), name: String(x.name), lowest: null, buy_price: null };
      });
      var opts = {
        baseUrl: BASE,
        fetchCredentials: 'include',
        useCache: false,
        priceUnit: wallet.priceUnit === 1 ? 1 : 100,
        currency: hasCur ? Number(wallet.currency) : null,
        scanPages: 0,                  // Steam 搜索端点当前 404，后台直接 orderbook
        exactFallback: false,
        priceoverviewFallback: false,
        orderbookFallback: true,       // 纯 orderbook：200 且毫秒级，不再触发 priceoverview 429
        retries429: 0,                 // 一遇 429 立刻停，交给后台长时间冷却（默认 30 分钟）
        autoResumeOnRateLimit: false,  // 别把 SW 事件拖到 5 分钟上限
        retryFailedRounds: 0,
        maxRequests: Math.max(10, Number(cfg.maxRequestsPerBatch) || 80),
        maxPriceoverviewPerRun: cfg.maxPriceoverviewPerRun != null ? Number(cfg.maxPriceoverviewPerRun) : 20,
        maxOrderbookPerRun: cfg.maxOrderbookPerRun != null ? Number(cfg.maxOrderbookPerRun) : 20,
        gapMin: cfg.gapMin != null ? Number(cfg.gapMin) : 2200,
        gapMax: cfg.gapMax != null ? Number(cfg.gapMax) : 3200,
        gapFloorMin: cfg.gapFloorMin != null ? Number(cfg.gapFloorMin) : 1400,
        gapFloorMax: cfg.gapFloorMax != null ? Number(cfg.gapFloorMax) : 2000,
        gapCeilMin: cfg.gapCeilMin != null ? Number(cfg.gapCeilMin) : 6000,
        gapCeilMax: cfg.gapCeilMax != null ? Number(cfg.gapCeilMax) : 9000,
        timeoutMs: 15000,
      };
      // 看门狗：模块万一卡在异常请求上，45s 后中止并让出，避免整个后台 tick 永不结束
      var timedOut = false;
      var guardTimer = null;
      var guard = new Promise(function (resolve) {
        guardTimer = setTimeout(function () { timedOut = true; resolve('timeout'); }, 45000);
      });
      return Promise.race([PS.fetchPrices(batch, opts).then(function () { return 'done'; }), guard]).then(function (how) {
        if (guardTimer) { clearTimeout(guardTimer); guardTimer = null; }
        if (how === 'timeout') {
          try { PS.stop(); } catch (e) {}
          state.lastError = 'batch timeout';
        }
        var run = how === 'timeout'
          ? { aborted: true, priced: 0, no_market: 0, failed: batch.length, requests: 0 }
          : (PS.lastRun || {});
        lastRun = run;
        batches++; processed += batch.length;
        var ts = Date.now();
        var serveTtl = Math.max(60 * 1000, Number(cfg.serveTTLMs) || 900000);
        for (var i = 0; i < batch.length; i++) {
          var it = batch[i], k = itemKey(it);
          if (it.lowest > 0) prices[k] = { p: it.lowest, ts: ts, ttl: serveTtl };
          else if (it.no_market) prices[k] = { p: 0, ts: ts, ttl: Math.max(serveTtl, 30 * 60 * 1000) };
          // failed：不写 → 仍是 overdue，下次（或冷却后）再补
        }
        var stopAfter = false;
        if (run.rate_limited || run.circuit_open) {
          state.cooldownUntil = ts + (Number(cfg.cooldownOn429Ms) || 1800000);
          notifyOnce('sim-cooldown', 'SIM 后台抓价已暂停（被 Steam 限流 429）',
            '为避免延长 Steam 的限流惩罚，后台已暂停抓价约 ' + Math.round((Number(cfg.cooldownOn429Ms) || 1800000) / 60000) + ' 分钟，稍后会自动继续。', 30 * 60 * 1000);
          stopAfter = true;
        } else if (run.login_required) {
          state.login_required = true;
          notifyOnce('sim-login-required', 'SIM 后台抓价已暂停：Steam 登录态失效',
            '请在浏览器打开 steamcommunity.com 重新登录；登录后打开一次库存页即可自动恢复。', 6 * 3600 * 1000, 'https://steamcommunity.com/my/inventory');
          stopAfter = true;
        } else if (run.aborted) {
          stopAfter = true;
        } else if ((run.priced || 0) === 0 && (run.no_market || 0) === 0) {
          state.cooldownUntil = ts + (Number(cfg.idleRetryMs) || 60000);
          stopAfter = true;
        } else {
          // 长等待：运行超过阈值且还有活儿 → 给个进度提醒（节流 5 分钟）
          if (Date.now() - startedAt > (Number(cfg.slowNotifyAfterMs) || 60000) && Date.now() - lastProgressAt > 5 * 60 * 1000) {
            lastProgressAt = Date.now();
            var left = pickOverdue(inv, prices, cfg, Date.now()).length;
            if (left > 0) {
              notifyOnce('sim-progress', 'SIM 后台抓价进行中',
                '已完成 ' + processed + ' 件，还有 ' + left + ' 件待刷新，预计约 ' + estMinutes(left) + ' 分钟；已抓到的价格打开面板即可看到。', 5 * 60 * 1000);
            }
          }
        }
        // 每批立即落盘：SW 被回收/用户打开面板中止也不丢已完成批次的价格
        return localSet({ sim_bg_prices: prices, sim_bg_state: state }).then(function () {
          if (!stopAfter) return next();
        });
      }, function (e) {
        if (guardTimer) { clearTimeout(guardTimer); guardTimer = null; }
        state.lastError = String((e && e.message) || e);
      });
    }
    return next().then(function () {
      var cutoff = Date.now() - (Number(cfg.maxPriceAgeMs) || 6 * 3600 * 1000);
      var drop = 0;
      Object.keys(prices).forEach(function (k) { var e = prices[k]; if (!e || !(Number(e.ts) > cutoff)) { delete prices[k]; drop++; } });
      state.busyUntil = 0;
      state.lastRunAt = Date.now();
      state.lastSummary = { processed: processed, batches: batches, priced: lastRun ? lastRun.priced : 0, no_market: lastRun ? lastRun.no_market : 0, failed: lastRun ? lastRun.failed : 0, requests: lastRun ? lastRun.requests : 0 };
      if (drop) state.pruned = drop;
      // 全部覆盖 + 不是登录失效/冷却 → 首次就绪提醒
      var leftNow = pickOverdue(inv, prices, cfg, Date.now()).length;
      var ready = leftNow === 0 && !state.login_required && !state.cooldownUntil;
      if (ready && !state.firstDone && inv.length) {
        state.firstDone = true;
        notifyOnce('sim-first-done', 'SIM 后台价格已就绪',
          '共 ' + inv.length + ' 件物品底价已缓存，现在打开面板可直接看到价格。', 60 * 1000);
      }
      return localSet({ sim_bg_prices: prices, sim_bg_state: state });
    });
  }
}

function ensureAlarm() {
  try { chrome.alarms.create(ALARM, { periodInMinutes: 1 }); } catch (e) { logErr(e); }
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(function () { ensureAlarm(); tick(); });
  chrome.runtime.onStartup.addListener(function () { ensureAlarm(); tick(); });
  chrome.alarms.onAlarm.addListener(function (a) { if (a && a.name === ALARM) tick(); });
  if (chrome.notifications && chrome.notifications.onClicked) {
    chrome.notifications.onClicked.addListener(function (nid) {
      var url = notifyUrls[nid];
      if (url) {
        try { chrome.tabs.create({ url: url }); } catch (e) {}
        try { chrome.notifications.clear(nid); } catch (e) {}
      }
    });
  }
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'sim:getPrices') {
      localGet(['sim_bg_prices']).then(function (d) {
        sendResponse({ ok: true, prices: d.sim_bg_prices || {} });
      });
      return true;
    }
    if (msg.type === 'sim:inventory') {
      localGet(['sim_bg_cfg']).then(function (d) {
        var cfg = Object.assign({}, DEFAULTS, d.sim_bg_cfg || {});
        return mergeInventory(msg.items, cfg);
      }).then(function (added) {
        sendResponse({ ok: true, added: added });
        if (added > 0) tick();
      }, function () { sendResponse({ ok: false }); });
      return true;
    }
    if (msg.type === 'sim:wallet') {
      var w = { currency: msg.currency != null && isFinite(Number(msg.currency)) ? Number(msg.currency) : null, priceUnit: msg.priceUnit === 1 ? 1 : 100 };
      localGet(['sim_bg_wallet', 'sim_bg_prices', 'sim_bg_state']).then(function (d) {
        var oldW = d.sim_bg_wallet || {};
        var changed = w.currency != null && oldW.currency != null && Number(oldW.currency) !== w.currency;
        var s2 = Object.assign({}, d.sim_bg_state || {});
        var wasLogin = !!s2.login_required;
        if (changed) {
          // 钱包币种变了：旧价格数值不可复用，清空后台价格表让页面以新币种重抓
          s2.firstDone = false;
          s2.cooldownUntil = 0;
        }
        var recovered = w.currency != null && wasLogin && !changed;
        if (w.currency != null) {
          s2.login_required = false;
          s2.cooldownUntil = 0;
        }
        var patch = { sim_bg_wallet: w };
        if (changed) patch.sim_bg_prices = {};
        if (changed || recovered) patch.sim_bg_state = s2;
        return localSet(patch).then(function () {
          sendResponse({ ok: true });
          if (recovered) {
            notifyOnce('sim-login-ok', 'SIM 后台抓价已恢复', '登录态有效，后台继续按节奏刷新底价。', 60 * 1000);
            tick();
          } else if (changed) {
            tick();
          }
        });
      }).catch(function () { sendResponse({ ok: false }); });
      return true;
    }
    if (msg.type === 'sim:busy') {
      // 页面正在手动抓价：立刻中止后台在途批次，避免两边同时抢 Steam 触发 429
      if (msg.on) {
        pageBusyUntil = Date.now() + 180000;
        try { PS.stop(); } catch (e) {}
      } else {
        pageBusyUntil = 0;
      }
      localGet(['sim_bg_state']).then(function (d) {
        var s = d.sim_bg_state || {};
        s.busyUntil = 0;
        s.pausedUntil = msg.on ? (Date.now() + 180000) : 0;
        return localSet({ sim_bg_state: s }).then(function () {
          // 页面手动抓价结束：立即唤醒后台补齐剩余价格（不用等 1 分钟 alarm）
          if (!msg.on) try { tick(); } catch (e) { logErr(e); }
        });
      }).then(function () { sendResponse({ ok: true }); });
      // 用户打开面板正在等：如果掉登录 / 还在首次建表，顺手提醒一下
      if (msg.on) {
        localGet(KEYS).then(function (d) {
          var cfg = Object.assign({}, DEFAULTS, d.sim_bg_cfg || {});
          var s = d.sim_bg_state || {};
          var inv = (d.sim_bg_inventory && d.sim_bg_inventory.items) || [];
          var prices = d.sim_bg_prices || {};
          if (s.login_required) {
            notifyOnce('sim-login-required', 'SIM 后台抓价已暂停：Steam 登录态失效',
              '请打开 steamcommunity.com 重新登录；登录后打开一次库存页即可自动恢复。', 10 * 60 * 1000, 'https://steamcommunity.com/my/inventory');
            return;
          }
          if (!inv.length) return;
          var overdue = pickOverdue(inv, prices, cfg, Date.now()).length;
          if (!s.firstDone && overdue > 0) {
            notifyOnce('sim-wait-first', 'SIM 后台仍在建价格表',
              '还有 ' + overdue + ' 件未抓，预计约 ' + estMinutes(overdue) + ' 分钟；已抓到的价格会立即显示。', 5 * 60 * 1000);
          } else if (overdue > inv.length * 0.5 && overdue > 20) {
            notifyOnce('sim-wait-many', 'SIM 后台正在刷新大量价格',
              '还有 ' + overdue + ' 件待更新（预计约 ' + estMinutes(overdue) + ' 分钟），页面会先用已有缓存价显示。', 10 * 60 * 1000);
          }
        }).catch(logErr);
      }
      return true;
    }
    if (msg.type === 'sim:login-ok') {
      localGet(['sim_bg_state']).then(function (d) {
        var s = d.sim_bg_state || {};
        var was = !!s.login_required;
        s.login_required = false;
        s.cooldownUntil = 0;
        return localSet({ sim_bg_state: s }).then(function () {
          if (was) notifyOnce('sim-login-ok', 'SIM 后台抓价已恢复', '登录态有效，后台继续按节奏刷新底价。', 60 * 1000);
        });
      }).then(function () { sendResponse({ ok: true }); tick(); });
      return true;
    }
    if (msg.type === 'sim:kick') { tick(); sendResponse({ ok: true }); return; }
    if (msg.type === 'sim:status') {
      localGet(KEYS).then(function (d) {
        sendResponse({
          ok: true,
          state: d.sim_bg_state || {},
          prices: Object.keys(d.sim_bg_prices || {}).length,
          inventory: ((d.sim_bg_inventory && d.sim_bg_inventory.items) || []).length,
          wallet: d.sim_bg_wallet || {},
        });
      });
      return true;
    }
  });
}

// Node 测试用（Service Worker 里 module 不存在，此段不执行）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { tick: tick, mergeInventory: mergeInventory, pickOverdue: pickOverdue, DEFAULTS: DEFAULTS };
}
