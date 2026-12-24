/* =============================================================================
 * background.js v1.4 —— SIM 静默后台底价抓取（MV3 Service Worker）
 *
 * 目标：浏览器启动后持续静默维护所有已知库存分类的底价；打开/切换库存页
 *       直接复用后台缓存，多标签页之间用前台抓价租约互斥，避免互相抢 Steam。
 *
 * 线程/标签一致性（v1.4 新增）：
 *   · 前台抓价租约：面板抓价前必须向后台申请按标签页区分的租约（25s TTL +
 *     8s 心跳）；任一标签页持有租约时后台立即 PS.stop() 让路，释放后立刻 tick()。
 *   · 可见标签可抢占隐藏标签的旧租约，后台通过 tabs.sendMessage 通知旧标签停止。
 *   · 关闭标签（tabs.onRemoved）/租约过期自动清理，不会因标签崩溃永久暂停。
 *   · 所有 read-modify-write 走 storage 串行队列，杜绝 lost-update 把暂停写回。
 *   · 持久化 runnerId + heartbeatAt 识别 SW 崩溃遗留的 busyUntil，重启后可接管。
 *   · 库存按 scope（appid_contextid）持久化在 sim_bg_inventories，关闭浏览器后
 *     下次启动仍按所有已知分类持续刷新，而不是只保留最后一个分类。
 *
 * 数据（chrome.storage.local）：
 *   sim_bg_cfg / sim_bg_inventory(legacy 最近分类) / sim_bg_inventories(按分类) /
 *   sim_bg_wallet / sim_bg_prices / sim_bg_state(含 leases) / sim_bg_notify
 * ========================================================================== */
'use strict';

importScripts('price-search-batch.js');
importScripts('balance-flip.js');
var PS = self.SIMPriceSearch;
var BF = self.SIMBalanceFlip;

var ALARM = 'sim-price-tick';
var NEXT_ALARM = 'sim-price-next';
var BASE = 'https://steamcommunity.com';
var KEYS = ['sim_bg_cfg', 'sim_bg_inventory', 'sim_bg_inventories', 'sim_bg_prices', 'sim_bg_state', 'sim_bg_wallet'];
var ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAAAA8klEQVR42u3SMQ0AAAjAMHzgEfMIABsk9JiBpZHVo7+FCQAYAYAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAgAAEwAwAgABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQDdaE8zJQwURtEsAAAAASUVORK5CYII=';

var DEFAULTS = {
  refreshMs: 4 * 60 * 1000,          // 有价：4 分钟刷一次（页面缓存 TTL 5 分钟 → 打开时新鲜）
  noMarketRefreshMs: 25 * 60 * 1000, // 无挂单：25 分钟刷一次（页面 TTL 30 分钟）
  serveTTLMs: 15 * 60 * 1000,        // 大库存轮不过来时页面可先用 15 分钟内的缓存价秒出价
  perBatch: 36,                      // 一批抓多少条（保持提速阶梯连续，减少批间重置）
  runBudgetMs: 210 * 1000,           // 单次唤醒最长运行时间（SW 单事件 5 分钟上限，留余量）
  cooldownOn429Ms: 30 * 60 * 1000,   // 被 429 后整体冷却
  idleRetryMs: 60 * 1000,            // 一轮 0 进展后多久再试
  maxInventory: 3000,                // 所有分类合计库存上限
  maxScopes: 12,                     // 最多记住多少个库存分类
  maxRequestsPerBatch: 90,           // 单批请求上限
  maxPriceoverviewPerRun: 0,         // 后台只用 orderbook（priceoverview 重限流）
  maxOrderbookPerRun: 40,            // 单批 orderbook 预算
  gapMin: 450, gapMax: 650,          // 后台节奏档（启动稍保守，连续成功后降到 floor）
  gapFloorMin: 280, gapFloorMax: 420,
  gapCeilMin: 3000, gapCeilMax: 5000,
  maxPriceAgeMs: 6 * 3600 * 1000,    // 价格表里超过 6 小时的条目清掉
  slowNotifyAfterMs: 60 * 1000,
  leaseTtlMs: 25 * 1000,             // 前台抓价租约 TTL
  heartbeatStaleMs: 45 * 1000,       // 后台 runner 心跳超过该时间视为 SW 已崩溃，可接管
  watchDogMs: 60000,                 // 单批看门狗
};

var running = false;
var pendingTick = false;
var memLeases = null;       // { owner: { tabId, visible, until, at } }
var leaseInitPromise = null;
var storageChain = Promise.resolve();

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
// 所有读-改-写必须走 serial()，避免套餐/心跳/钱包并发更新互相覆盖
function serial(fn) {
  var p = storageChain.then(fn, fn);
  storageChain = p.catch(function () {});
  return p;
}
function itemKey(it) { return String(it.appid) + '|' + String(it.name); }
function estMinutes(n) { return Math.max(1, Math.ceil((Number(n) || 0) * 0.45 / 60)); }

// ---- 前臺抓价租约 -----------------------------------------------------------------
function pruneLeases(leases, now) {
  var out = {};
  leases = (leases && typeof leases === 'object') ? leases : {};
  Object.keys(leases).forEach(function (k) {
    var l = leases[k];
    if (l && typeof l.until === 'number' && l.until > now) out[k] = l;
  });
  return out;
}
function loadLeasesOnce() {
  if (memLeases) return Promise.resolve(memLeases);
  if (!leaseInitPromise) {
    leaseInitPromise = localGet(['sim_bg_state']).then(function (d) {
      if (!memLeases) memLeases = pruneLeases((d.sim_bg_state || {}).leases || {}, Date.now());
      return memLeases;
    }).catch(function () { memLeases = memLeases || {}; return memLeases; });
  }
  return leaseInitPromise;
}
function saveLeasesInside() {
  // 必须在 serial() 内调用；合并最新 state，保留 runnerId/heartbeat 等字段
  return localGet(['sim_bg_state']).then(function (d) {
    var s = Object.assign({}, d.sim_bg_state || {});
    s.leases = pruneLeases(Object.assign({}, memLeases || {}), Date.now());
    memLeases = s.leases;
    return localSet({ sim_bg_state: s });
  });
}
function activeLeaseCount() {
  if (!memLeases) return 0;
  memLeases = pruneLeases(memLeases, Date.now());
  return Object.keys(memLeases).length;
}
function preemptTab(tabId) {
  if (tabId == null) return;
  try {
    if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.sendMessage) {
      chrome.tabs.sendMessage(tabId, { type: 'sim:evt', event: 'stop-fetch', reason: 'preempted' }, function () {
        try { void chrome.runtime.lastError; } catch (e) {}
      });
    }
  } catch (e) {}
}
function acquireLease(owner, tabId, visible) {
  owner = String(owner || 'unknown');
  return loadLeasesOnce().then(function () {
    return serial(function () {
      return localGet(['sim_bg_state']).then(function (d) {
        var now = Date.now();
        var leases = pruneLeases(Object.assign({}, memLeases || {}, (d.sim_bg_state || {}).leases || {}), now);
        var others = Object.keys(leases).filter(function (k) { return k !== owner; });
        var vis = !!visible;
        var preempted = [];
        if (others.length) {
          var allHidden = others.every(function (k) { return !leases[k].visible; });
          if (!(vis && allHidden)) {
            memLeases = leases;
            return { granted: false, holder: others[0], holderTabId: leases[others[0]].tabId != null ? leases[others[0]].tabId : null };
          }
          others.forEach(function (k) {
            preempted.push({ owner: k, tabId: leases[k].tabId });
            delete leases[k];
          });
        }
        memLeases = leases;
        memLeases[owner] = {
          tabId: tabId == null ? null : tabId,
          visible: vis,
          until: now + DEFAULTS.leaseTtlMs,
          at: (leases[owner] && leases[owner].at) || now,
        };
        return saveLeasesInside().then(function () {
          preempted.forEach(function (x) { preemptTab(x.tabId); });
          return { granted: true, preempted: preempted.length };
        });
      });
    });
  });
}
function releaseLease(owner) {
  owner = String(owner || 'unknown');
  return loadLeasesOnce().then(function () {
    return serial(function () {
      return localGet(['sim_bg_state']).then(function (d) {
        var now = Date.now();
        var leases = pruneLeases(Object.assign({}, memLeases || {}, (d.sim_bg_state || {}).leases || {}), now);
        var had = !!leases[owner];
        delete leases[owner];
        memLeases = leases;
        return saveLeasesInside().then(function () { return { released: had }; });
      });
    });
  });
}
function removeTabLeases(tabId) {
  if (tabId == null) return Promise.resolve(false);
  return loadLeasesOnce().then(function () {
    return serial(function () {
      return localGet(['sim_bg_state']).then(function (d) {
        var now = Date.now();
        var leases = pruneLeases(Object.assign({}, memLeases || {}, (d.sim_bg_state || {}).leases || {}), now);
        var removed = false;
        Object.keys(leases).forEach(function (k) {
          if (leases[k] && leases[k].tabId === tabId) { delete leases[k]; removed = true; }
        });
        if (!removed) return false;
        memLeases = leases;
        return saveLeasesInside().then(function () { return true; });
      });
    });
  });
}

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
// 读价格表 + 挑出该刷新的条目（最旧优先，大库存/多分类轮转时老的先补）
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

// 合并所有已知分类库存（去重 + 总量上限，最近更新的分类优先保留）
function collectInventory(d, cfg) {
  var scopes = (d.sim_bg_inventories && typeof d.sim_bg_inventories === 'object') ? d.sim_bg_inventories : {};
  var keys = Object.keys(scopes);
  var by = {};
  var count = 0;
  var max = Math.max(1, Number(cfg && cfg.maxInventory) || DEFAULTS.maxInventory);
  if (keys.length) {
    keys.sort(function (a, b) { return (scopes[b].updatedAt || 0) - (scopes[a].updatedAt || 0); });
    for (var i = 0; i < keys.length && count < max; i++) {
      var items = (scopes[keys[i]] && scopes[keys[i]].items) || [];
      for (var j = 0; j < items.length && count < max; j++) {
        var it = items[j];
        if (!it || it.appid == null || it.name == null) continue;
        var k = itemKey(it);
        if (!by[k]) { by[k] = { appid: String(it.appid), name: String(it.name) }; count++; }
      }
    }
  } else {
    var legacy = (d.sim_bg_inventory && d.sim_bg_inventory.items) || [];
    for (var x = 0; x < legacy.length && count < max; x++) {
      var l = legacy[x];
      if (!l || l.appid == null || l.name == null) continue;
      var lk = itemKey(l);
      if (!by[lk]) { by[lk] = { appid: String(l.appid), name: String(l.name) }; count++; }
    }
  }
  var out = [];
  Object.keys(by).forEach(function (k) { out.push(by[k]); });
  return out;
}

// 按 scope（appid_contextid）保存库存；兼容旧 sim_bg_inventory 供状态查询
function mergeInventory(items, scope, cfg) {
  scope = String(scope || 'default');
  return serial(function () {
    return localGet(['sim_bg_inventory', 'sim_bg_inventories']).then(function (d) {
      var map = {};
      var added = 0;
      for (var j = 0; j < (items || []).length; j++) {
        var it = items[j];
        if (!it || it.appid == null || it.name == null) continue;
        var k = String(it.appid) + '|' + String(it.name);
        if (!map[k]) { map[k] = { appid: String(it.appid), name: String(it.name) }; added++; }
      }
      var keys = Object.keys(map);
      var maxPerScope = Math.max(1, Number(cfg.maxInventory) || DEFAULTS.maxInventory);
      if (keys.length > maxPerScope) keys = keys.slice(keys.length - maxPerScope);
      var list = [];
      for (var x = 0; x < keys.length; x++) list.push(map[keys[x]]);
      var now = Date.now();
      var scopes = Object.assign({}, d.sim_bg_inventories || {});
      scopes[scope] = { items: list, updatedAt: now };
      // 只保留最近 N 个分类，避免无限增长
      var sk = Object.keys(scopes);
      var maxScopes = Math.max(1, Number(cfg.maxScopes) || DEFAULTS.maxScopes);
      if (sk.length > maxScopes) {
        sk.sort(function (a, b) { return (scopes[b].updatedAt || 0) - (scopes[a].updatedAt || 0); });
        sk.slice(maxScopes).forEach(function (k) { delete scopes[k]; });
      }
      return localSet({
        sim_bg_inventory: { items: list, updatedAt: now, scope: scope },
        sim_bg_inventories: scopes,
      }).then(function () {
        return { added: added, scope: scope, scopes: Object.keys(scopes).length };
      });
    });
  });
}

// ---- 多平台第三方批量底价（Skinport / Market.CSGO / Waxpeer，免 Key 公共 API）-------------
// 说明：第三方价格直接作为底价使用（不逐件请求 Steam）；仅对平台支持的 appid/币种生效，
// 未覆盖物品或接口异常时自动回落 Steam orderbook。数据源缓存 5 分钟（平台自身缓存周期）。
var TP_TTL_MS = 5 * 60 * 1000;
var TP_CURRENCY_NAMES = {
  1: 'USD', 2: 'GBP', 3: 'EUR', 5: 'RUB', 6: 'PLN', 7: 'BRL', 8: 'JPY', 9: 'NOK',
  10: 'SEK', 11: 'CHF', 12: 'RON', 13: 'TRY', 14: 'HKD', 15: 'AUD', 16: 'NZD',
  17: 'SGD', 18: 'UAH', 19: 'MXN', 20: 'CAD', 21: 'ZAR', 22: 'CNY', 23: 'INR',
  24: 'CLP', 25: 'PEN', 26: 'PHP', 27: 'TWD', 28: 'KRW', 29: 'VND', 30: 'IDR',
  32: 'KZT', 34: 'CRC', 38: 'UYU',
};
function normTpName(s) {
  try {
    return String(s == null ? '' : s).normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
  } catch (e) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
  }
}
function hasKey(obj, k) { return Object.prototype.hasOwnProperty.call(obj, k); }
var TP_PROVIDERS = [
  {
    id: 'skinport',
    apps: { '730': 1, '570': 1, '440': 1 },
    currencies: { AUD:1, BRL:1, CAD:1, CHF:1, CNY:1, CZK:1, DKK:1, EUR:1, GBP:1, HRK:1, NOK:1, PLN:1, RUB:1, SEK:1, TRY:1, USD:1 },
    url: function (appid, cur) {
      return 'https://api.skinport.com/v1/items?app_id=' + encodeURIComponent(appid) +
        '&currency=' + encodeURIComponent(cur) + '&tradable=true';
    },
    parse: function (body) {
      var map = new Map();
      var vol = new Map();
      map._vol = vol;
      if (!Array.isArray(body)) return map;
      for (var i = 0; i < body.length; i++) {
        var row = body[i];
        if (!row || !row.market_hash_name) continue;
        if (row.quantity != null && Number(row.quantity) <= 0) continue;
        var p = Number(row.min_price);
        if (isFinite(p) && p > 0) {
          var nm = normTpName(row.market_hash_name);
          map.set(nm, p);
          vol.set(nm, Math.max(0, Number(row.quantity) || 0));
        }
      }
      return map;
    },
  },
  {
    id: 'marketcsgo',
    apps: { '730': 1 },
    currencies: { USD:1, EUR:1, RUB:1 },
    url: function (appid, cur) {
      return 'https://market.csgo.com/api/v2/prices/' + encodeURIComponent(cur) + '.json';
    },
    parse: function (body) {
      var map = new Map();
      var vol = new Map();
      map._vol = vol;
      var arr = (body && Array.isArray(body.items)) ? body.items : [];
      for (var i = 0; i < arr.length; i++) {
        var row = arr[i];
        if (!row || !row.market_hash_name) continue;
        if (row.volume != null && Number(row.volume) <= 0) continue;
        var p = Number(row.price);
        if (isFinite(p) && p > 0) {
          var nm = normTpName(row.market_hash_name);
          map.set(nm, p);
          vol.set(nm, Math.max(0, Number(row.volume) || Number(row.quantity) || 0));
        }
      }
      return map;
    },
  },
  {
    // Waxpeer：CS2 / Dota2 / TF2 / Rust，价格整数 1000 = $1 USD（仅 USD 钱包启用）
    id: 'waxpeer',
    apps: { '730': 1, '570': 1, '440': 1, '252490': 1 },
    currencies: { USD:1 },
    url: function (appid, cur) {
      var slug = { '730': 'csgo', '570': 'dota2', '440': 'tf2', '252490': 'rust' }[appid] || 'csgo';
      return 'https://api.waxpeer.com/v1/prices?game=' + encodeURIComponent(slug);
    },
    parse: function (body) {
      var map = new Map();
      var vol = new Map();
      map._vol = vol;
      var arr = (body && Array.isArray(body.items)) ? body.items : [];
      for (var i = 0; i < arr.length; i++) {
        var row = arr[i];
        if (!row || !row.name) continue;
        if (row.count != null && Number(row.count) <= 0) continue;
        var raw = Number(row.min);
        // min 单位 1/1000 USD → 统一换算成 USD 数值，后续再乘钱包最小单位系数
        if (isFinite(raw) && raw > 0) {
          var nm = normTpName(row.name);
          map.set(nm, raw / 1000);
          vol.set(nm, Math.max(0, Number(row.count) || 0));
        }
      }
      return map;
    },
  },
];
var tpMemCache = {};
var tpInflight = {};
var tpFailUntil = {};
var TP_SESSION_KEY = 'sim_tp_maps_v1';
var TP_SESSION_MAX_CHARS = 6500000;
var tpSessionLoaded = false;
var tpSessionLoading = null;
function tpSessionArea() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session && chrome.storage.session.get) return chrome.storage.session;
  } catch (e) {}
  return null;
}
// SW 被回收后内存缓存会丢；把已拉取的平台映射放进 storage.session（清浏览器即清），
// 下次后台 tick / 面板请求直接复用，无需重新下载 7MB 的 Waxpeer / Skinport 全量表。
function loadTpSession() {
  if (tpSessionLoaded) return Promise.resolve();
  if (tpSessionLoading) return tpSessionLoading;
  var area = tpSessionArea();
  if (!area) { tpSessionLoaded = true; return Promise.resolve(); }
  tpSessionLoading = new Promise(function (resolve) {
    var done = false;
    function fin() { if (done) return; done = true; tpSessionLoaded = true; tpSessionLoading = null; resolve(); }
    try {
      area.get([TP_SESSION_KEY], function (d) {
        try {
          var pack = d && d[TP_SESSION_KEY];
          var entries = pack && pack.entries;
          if (entries && typeof entries === 'object') {
            var now = Date.now();
            Object.keys(entries).forEach(function (k) {
              var e = entries[k];
              if (!e || !Array.isArray(e.items) || !(now - Number(e.at) < TP_TTL_MS)) return;
              if (tpMemCache[k]) return;
              var m = new Map();
              for (var i = 0; i < e.items.length; i++) {
                var pair = e.items[i];
                if (!pair || pair.length < 2) continue;
                var price = Number(pair[1]);
                if (isFinite(price) && price > 0) m.set(String(pair[0]), price);
              }
              if (m.size) tpMemCache[k] = { id: String(e.id || ''), at: Number(e.at), map: m, fromSession: true };
            });
          }
        } catch (e) {}
        fin();
      });
      setTimeout(fin, 1500);
    } catch (e) { fin(); }
  });
  return tpSessionLoading;
}
function saveTpSession() {
  var area = tpSessionArea();
  if (!area) return;
  try {
    var now = Date.now();
    var keys = Object.keys(tpMemCache).filter(function (k) {
      return tpMemCache[k] && tpMemCache[k].map && now - tpMemCache[k].at < TP_TTL_MS;
    }).sort(function (a, b) { return (tpMemCache[b].at || 0) - (tpMemCache[a].at || 0); });
    var entries = {};
    var used = 0;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i], c = tpMemCache[k];
      var items = [];
      c.map.forEach(function (v, name) { items.push([name, v]); });
      var obj = { id: c.id, at: c.at, items: items };
      var len = JSON.stringify(obj).length;
      if (used > 0 && used + len > TP_SESSION_MAX_CHARS) continue;
      entries[k] = obj;
      used += len;
      if (used >= TP_SESSION_MAX_CHARS) break;
    }
    var pack = { v: 1, entries: entries };
    try {
      area.set({ sim_tp_maps_v1: pack }, function () { try { void (chrome.runtime && chrome.runtime.lastError); } catch (e) {} });
    } catch (e) {
      area.set({ sim_tp_maps_v1: pack }).catch(function () {});
    }
  } catch (e) {}
}
function pruneTpCache() {
  var now = Date.now();
  var keys = Object.keys(tpMemCache);
  keys.forEach(function (k) {
    if (!tpMemCache[k] || now - tpMemCache[k].at > TP_TTL_MS) delete tpMemCache[k];
  });
  keys = Object.keys(tpMemCache);
  if (keys.length > 8) {
    keys.sort(function (a, b) { return (tpMemCache[a].at || 0) - (tpMemCache[b].at || 0); });
    keys.slice(0, keys.length - 8).forEach(function (k) { delete tpMemCache[k]; });
  }
}

// ===== 倒余额（挂刀）参考模块：密钥仓库 / CSQAQ / SteamDT =====================
// 独立模块实现见 balance-flip.js；接入与需求文档见 docs/BALANCE_FLIP_MODULE.md。
// 安全约定：Token 只存在 chrome.storage.local + sync 镜像；面板只能写入/查询布尔状态，
// 仅用户显式点击“导出备份”才返回明文；任何日志/错误消息都不得拼接 Token。
// 密钥写入必须拿到真实成败：旧包装忽略 lastError、也无超时，写入异常时会拖到面板 7s 超时，
// 被误报成“浏览器存储不可写”。这里统一检查 lastError + Promise 返回 + 超时上限。
var BF_LOCAL_TIMEOUT_MS = 3500;
var BF_SYNC_TIMEOUT_MS = 700;
function bfStorageCall(invoke, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      reject(new Error('storage_timeout'));
    }, timeoutMs);
    function finish(err, val) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(val);
    }
    function cb(result) {
      var lastErr = null;
      try { lastErr = chrome.runtime.lastError; } catch (e) {}
      if (lastErr) finish(new Error((lastErr && lastErr.message) || 'storage_error'));
      else finish(null, result);
    }
    try {
      var ret = invoke(cb);
      if (ret && typeof ret.then === 'function') {
        ret.then(function (v) { finish(null, v); }, function (e) { finish(e || new Error('storage_error')); });
      }
    } catch (e) { finish(e || new Error('storage_error')); }
  });
}
function bfLocalGet(keys) {
  return bfStorageCall(function (cb) {
    chrome.storage.local.get(keys, cb);
  }, BF_LOCAL_TIMEOUT_MS).then(function (d) { return d || {}; });
}
function bfLocalSet(obj) {
  return bfStorageCall(function (cb) {
    chrome.storage.local.set(obj, cb);
  }, BF_LOCAL_TIMEOUT_MS);
}
function bfSyncGet(keys) {
  try {
    if (!chrome.storage || !chrome.storage.sync) return Promise.resolve({});
  } catch (e) { return Promise.resolve({}); }
  return bfStorageCall(function (cb) {
    chrome.storage.sync.get(keys, cb);
  }, BF_SYNC_TIMEOUT_MS).then(function (d) { return d || {}; }, function () { return {}; });
}
function bfSyncSet(obj) {
  try {
    if (!chrome.storage || !chrome.storage.sync) return Promise.resolve(false);
  } catch (e) { return Promise.resolve(false); }
  return bfStorageCall(function (cb) {
    chrome.storage.sync.set(obj, cb);
  }, BF_SYNC_TIMEOUT_MS).then(function () { return true; }, function () { return false; });
}
var bfStore = BF.createSecretStore({
  localGet: bfLocalGet,
  localSet: bfLocalSet,
  syncGet: bfSyncGet,
  syncSet: bfSyncSet,
  now: function () { return Date.now(); }
});

function bfRestoreAll() {
  // 先迁移旧扁平 key，再从 sync 合并回填；顺序保证旧 Key 不因 sync 合并丢失
  return bfStore.migrateLegacyFlat().then(function () {
    return bfStore.restoreFromSync();
  }).catch(logErr);
}

var bfFxCache = { at: 0, rates: null };
function bfGetCnyFxRates() {
  if (bfFxCache.rates && Date.now() - bfFxCache.at < 6 * 3600 * 1000) return Promise.resolve(bfFxCache.rates);
  return fetchJsonWithTimeout('https://open.er-api.com/v6/latest/CNY', 6500).then(function (d) {
    var rates = d && d.rates && typeof d.rates === 'object' ? d.rates : null;
    if (!rates) throw new Error('FX rates unavailable');
    bfFxCache = { at: Date.now(), rates: rates };
    return rates;
  });
}
function bfFxToWallet(currencyName) {
  var cur = String(currencyName || 'CNY').toUpperCase();
  if (cur === 'CNY') return Promise.resolve(1);
  return bfGetCnyFxRates().then(function (rates) {
    var fx = Number(rates[cur]);
    if (!isFinite(fx) || fx <= 0) throw new Error('fx_missing');
    return fx;
  });
}

// --- CSQAQ 挂刀行情：按页抓取，单 IP 限 1 次/秒，缓存 10 分钟 ---
// 不再只抓前 4 页：首屏先返回已抓到的页，后续在后台按 1.1s/页继续抓取；
// 面板通过 peek 轮询直到 done，避免武器箱等排在后面的物品被截断。
var BF_CSQ_MAX_PAGES = 120;
var BF_CSQ_CACHE_MS = 10 * 60 * 1000;
var bfCsState = {
  token: '', rows: [], page: 0, done: false, loading: false, partial: false,
  error: '', startedAt: 0, updatedAt: 0, finishedAt: 0, pagesFetched: 0
};
var bfCsWaiters = [];

function bfCsSnapshot() {
  return {
    at: bfCsState.finishedAt || bfCsState.updatedAt || bfCsState.startedAt || 0,
    rows: bfCsState.rows.slice(),
    error: bfCsState.error || '',
    partial: !!bfCsState.partial,
    loading: !!bfCsState.loading,
    done: !!bfCsState.done,
    pages: bfCsState.pagesFetched || bfCsState.page || 0,
    total: bfCsState.rows.length
  };
}
function bfCsFlushWaiters() {
  var list = bfCsWaiters; bfCsWaiters = [];
  list.forEach(function (fn) { try { fn(); } catch (e) {} });
}
function bfCsWait(ms) {
  return new Promise(function (resolve) {
    var settled = false;
    var finish = function () {
      if (settled) return; settled = true; clearTimeout(timer); resolve(bfCsSnapshot());
    };
    var timer = setTimeout(finish, ms || 12000);
    if (bfCsState.page > 0 || bfCsState.done || bfCsState.error) { finish(); return; }
    bfCsWaiters.push(finish);
  });
}
function bfCsFinish(err, partial) {
  bfCsState.error = err || '';
  if (partial) bfCsState.partial = true;
  bfCsState.loading = false;
  bfCsState.done = true;
  bfCsState.finishedAt = Date.now();
  bfCsFlushWaiters();
}
function bfFetchCsqaq(token, force) {
  var now = Date.now();
  var cacheOk = bfCsState.done && !bfCsState.loading && !bfCsState.error &&
    bfCsState.token === token && bfCsState.rows.length > 0 &&
    (now - bfCsState.finishedAt) < BF_CSQ_CACHE_MS;
  if (!force && cacheOk) return Promise.resolve(bfCsSnapshot());
  if (bfCsState.loading) {
    // 并发触发（多标签页/多标签页刷新）复用当前抓取；已有首屏数据则立即返回快照
    if (bfCsState.page > 0 || bfCsState.done || bfCsState.error) return Promise.resolve(bfCsSnapshot());
    return bfCsWait(12000);
  }
  // force 或缓存失效：重新开始；先替换状态，避免新旧 token/行情混在一起
  bfCsState = {
    token: token, rows: [], page: 0, done: false, loading: true, partial: false,
    error: '', startedAt: now, updatedAt: now, finishedAt: 0, pagesFetched: 0
  };
  var page = 1;
  function onePage() {
    if (page > BF_CSQ_MAX_PAGES) { bfCsFinish('', true); return Promise.resolve(); }
    var wait = page === 1 ? 0 : 1100;
    return new Promise(function (r) { setTimeout(r, wait); }).then(function () {
      var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } }, 9000);
      var opts = {
        method: 'POST', credentials: 'omit', cache: 'no-store',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'ApiToken': token }
      };
      if (ctl) opts.signal = ctl.signal;
      opts.body = JSON.stringify(BF.buildCsqaqBody(page));
      return fetch(BF.CSQAQ_ENDPOINT, opts).then(function (res) {
        clearTimeout(timer);
        if (res.status === 400 || res.status === 401 || res.status === 403) { var e = new Error('auth'); e.status = res.status; throw e; }
        if (res.status === 429) throw new Error('rate_limited');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      }, function (e) { clearTimeout(timer); throw e; }).then(function (body) {
        if (!body || body.code !== 200 || !Array.isArray(body.data)) {
          var code = body && (body.code === 401 || body.code === 400) ? 'auth' : 'csqaq_failed';
          throw new Error(code);
        }
        if (!body.data.length) { bfCsFinish('', false); return false; }
        bfCsState.rows = bfCsState.rows.concat(body.data);
        bfCsState.page = page;
        bfCsState.pagesFetched = page;
        bfCsState.updatedAt = Date.now();
        page++;
        bfCsFlushWaiters(); // 首屏先交给面板，后续页在后台继续抓
        return true;
      }).then(function (more) {
        if (more === false) return;
        return onePage();
      });
    });
  }
  onePage().catch(function (e) {
    var msg = String((e && e.message) || e);
    bfCsFinish(msg, bfCsState.rows.length > 0);
  });
  return bfCsWait(12000);
}

function bfCsResponse(data, fx, unit, cur) {
  var rows = BF.parseCsqaqRows(data.rows, { fx: fx, priceUnit: unit });
  if (data.error && !rows.length) {
    return {
      ok: false, error: data.error, rows: [], providers: [], fx: fx, currency: cur,
      loading: !!data.loading, done: data.done !== false, pages: Number(data.pages) || 0, ts: Date.now()
    };
  }
  var warning = data.error || '';
  if (!warning && data.partial) warning = 'csqaq_partial';
  return {
    ok: true,
    rows: rows,
    providers: [{ id: 'buff', name: 'BUFF163' }, { id: 'uu', name: '悠悠有品(UU)' }],
    fx: fx, fx_currency: 'CNY', currency: cur,
    partial: !!data.partial, warning: warning,
    loading: !!data.loading, done: data.done !== false,
    pages: Number(data.pages) || 0, total: Number(data.total) || (Array.isArray(data.rows) ? data.rows.length : 0),
    ts: Date.now()
  };
}

function bfHandleArbPrices(msg) {
  var source = String(msg.source || '');
  var cur = String(msg.currencyName || 'CNY').toUpperCase();
  var unit = msg.priceUnit === 1 ? 1 : 100;
  if (source === 'csqaq') {
    return bfStore.readLocal().then(function (sec) {
      var token = BF.getToken(sec, 'csqaqToken');
      if (!token) return { ok: false, error: 'missing_key', rows: [], providers: [] };
      return bfFxToWallet(cur).catch(function () { return null; }).then(function (fx) {
        if (!(fx > 0)) return { ok: false, error: 'fx_missing', rows: [], providers: [] };
        if (msg.peek) {
          // 只读取当前抓取进度快照，不触发新请求（面板轮询全量抓取用）
          return Promise.resolve(bfCsResponse(bfCsSnapshot(), fx, unit, cur));
        }
        return bfFetchCsqaq(token, !!msg.force).then(function (data) {
          return bfCsResponse(data, fx, unit, cur);
        });
      });
    });
  }
  if (source === 'steamdt') {
    var names = Array.isArray(msg.names) ? msg.names : [];
    if (!names.length) return Promise.resolve({ ok: true, prices: {}, providers: [], names: [] });
    return bfStore.readLocal().then(function (sec) {
      var key = BF.getToken(sec, 'steamdtKey');
      if (!key) return { ok: false, error: 'missing_key', prices: {}, providers: [] };
      return bfFxToWallet(cur).catch(function () { return null; }).then(function (fx) {
        if (!(fx > 0)) return { ok: false, error: 'fx_missing', prices: {}, providers: [] };
        var uniq = [];
        var seen = {};
        names.forEach(function (n) { var s = String(n == null ? '' : n); if (s && !seen[s]) { seen[s] = 1; uniq.push(s); } });
        var chunks = [];
        for (var i = 0; i < uniq.length; i += 100) chunks.push(uniq.slice(i, i + 100));
        var out = {}, provMap = {}, err = '';
        var p = Promise.resolve();
        chunks.forEach(function (chunk) {
          p = p.then(function () {
            if (err) return;
            var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
            var timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } }, 9000);
            var opts = {
              method: 'POST', credentials: 'omit', cache: 'no-store',
              headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key }
            };
            if (ctl) opts.signal = ctl.signal;
            opts.body = JSON.stringify(BF.buildSteamDtBody(chunk));
            return fetch('https://open.steamdt.com/open/cs2/v1/price/batch', opts).then(function (res) {
              clearTimeout(timer);
              if (res.status === 401 || res.status === 403) throw new Error('auth');
              if (!res.ok) throw new Error('HTTP ' + res.status);
              return res.json();
            }, function (e) { clearTimeout(timer); throw e; }).then(function (body) {
              if (!body || body.success === false) throw new Error('steamdt_failed');
              var parsed = BF.parseSteamDtBatch(body, { fx: fx, priceUnit: unit });
              Object.keys(parsed.prices).forEach(function (nm) {
                if (!out[nm]) out[nm] = {};
                Object.keys(parsed.prices[nm]).forEach(function (pid) {
                  var old = out[nm][pid], nw = parsed.prices[nm][pid];
                  if (!old || nw.p < old.p) out[nm][pid] = nw;
                });
              });
              Object.keys(parsed.providers).forEach(function (pid) { provMap[pid] = parsed.providers[pid]; });
            }).catch(function (e) {
              var m = String((e && e.message) || e);
              err = m === 'auth' ? 'auth' : ('steamdt_failed:' + m);
            });
          });
        });
        return p.then(function () {
          if (err && !Object.keys(out).length) return { ok: false, error: err, prices: {}, providers: [] };
          return {
            ok: true, error: '',
            prices: out,
            providers: Object.keys(provMap).map(function (pid) { return { id: pid, name: provMap[pid] }; }),
            fx: fx, fx_currency: 'CNY', currency: cur, ts: Date.now()
          };
        });
      });
    });
  }
  return Promise.resolve({ ok: false, error: 'unknown_source', rows: [], prices: {}, providers: [] });
}

function fetchJsonWithTimeout(url, ms) {
  return new Promise(function (resolve, reject) {
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } reject(new Error('timeout')); }, ms || 8500);
    var opts = { credentials: 'omit', cache: 'no-store', headers: { 'Accept': 'application/json' } };
    if (ctl) opts.signal = ctl.signal;
    var req;
    try {
      req = fetch(url, opts);
    } catch (e) {
      clearTimeout(timer);
      reject(e);
      return;
    }
    req.then(function (res) {
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 0));
      return res.json();
    }).then(function (body) {
      clearTimeout(timer);
      resolve(body);
    }, function (err) {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ===== fetch JSON helper (update check etc.) =====
function bgFetchJson(url, opts, ms) {
  return new Promise(function (resolve, reject) {
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } reject(new Error('timeout')); }, ms || 9000);
    var o = Object.assign({ credentials: 'omit', cache: 'no-store',
      headers: { 'Accept': 'application/json' } }, opts || {});
    if (ctl) o.signal = ctl.signal;
    var req;
    try { req = fetch(url, o); } catch (e) { clearTimeout(timer); reject(e); return; }
    req.then(function (res) {
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 0));
      return res.json();
    }).then(function (body) { clearTimeout(timer); resolve(body); }, function (e) { clearTimeout(timer); reject(e); });
  });
}

// ===== v1.5 Beta：检查更新 & 下载更新包（background 发起请求，避免页面 CSP/跨域失效） =====
var UPDATE_REPO = 'azurer0xy/SIM-steam-inventory-manager';
var updateInfoCache = { at: 0, data: null };
function getUpdateInfo(force) {
  var now = Date.now();
  if (!force && updateInfoCache.data && now - updateInfoCache.at < 60 * 1000) return Promise.resolve(updateInfoCache.data);
  var metaP = bgFetchJson('https://raw.githubusercontent.com/' + UPDATE_REPO + '/main/version.json?t=' + now, null, 8000)
    .catch(function () { return null; });
  var relP = bgFetchJson('https://api.github.com/repos/' + UPDATE_REPO + '/releases?per_page=100&t=' + now, {
    headers: { 'Accept': 'application/vnd.github+json' }
  }, 9000).catch(function () { return null; });
  return Promise.all([metaP, relP]).then(function (arr) {
    var meta = arr[0], releases = Array.isArray(arr[1]) ? arr[1] : null;
    if (meta || releases) {
      var data = { ok: true, meta: meta || null, releases: releases || [], tags: [], ts: now };
      updateInfoCache = { at: now, data: data };
      return data;
    }
    return bgFetchJson('https://api.github.com/repos/' + UPDATE_REPO + '/tags?per_page=100&t=' + now, {
      headers: { 'Accept': 'application/vnd.github+json' }
    }, 9000).then(function (tags) {
      if (!Array.isArray(tags) || !tags.length) throw new Error('update_fetch_failed');
      var data2 = { ok: true, meta: null, releases: [], tags: tags, ts: now };
      updateInfoCache = { at: now, data: data2 };
      return data2;
    }, function () { throw new Error('update_fetch_failed'); });
  });
}
var updateDownloadIds = {};
function downloadUpdatePackage(url, filename) {
  return new Promise(function (resolve) {
    var u = String(url || '');
    if (!/^https:\/\/(github\.com|objects\.githubusercontent\.com|raw\.githubusercontent\.com)\//i.test(u)) {
      resolve({ ok: false, error: 'invalid_url' }); return;
    }
    if (typeof chrome === 'undefined' || !chrome.downloads || !chrome.downloads.download) {
      resolve({ ok: false, error: 'downloads_unavailable' }); return;
    }
    var fn = String(filename || 'SIM_update.zip').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'SIM_update.zip';
    if (!/\.zip$/i.test(fn)) fn += '.zip';
    try {
      chrome.downloads.download({ url: u, filename: fn, saveAs: false, conflictAction: 'overwrite' }, function (id) {
        var err = null;
        try { err = chrome.runtime && chrome.runtime.lastError; } catch (e) {}
        if (err || id == null) { resolve({ ok: false, error: String((err && err.message) || 'download_failed') }); return; }
        updateDownloadIds[id] = { filename: fn, at: Date.now() };
        resolve({ ok: true, downloadId: id, filename: fn });
      });
    } catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }); }
  });
}
function getUpdateDownloadStatus(id) {
  return new Promise(function (resolve) {
    if (typeof chrome === 'undefined' || !chrome.downloads || !chrome.downloads.search) { resolve({ ok: false }); return; }
    try {
      chrome.downloads.search({ id: id }, function (items) {
        var it = Array.isArray(items) ? items[0] : null;
        if (!it) { resolve({ ok: false, error: 'not_found' }); return; }
        resolve({ ok: true, id: it.id, state: it.state, filename: it.filename || '', error: it.error || '' });
      });
    } catch (e) { resolve({ ok: false, error: String(e) }); }
  });
}

function getProviderMap(prov, appid, currency) {
  var key = prov.id + '|' + appid + '|' + currency;
  var now = Date.now();
  if (tpMemCache[key] && now - tpMemCache[key].at < TP_TTL_MS) return Promise.resolve(tpMemCache[key]);
  if (tpInflight[key]) return tpInflight[key];
  if (tpFailUntil[key] && tpFailUntil[key] > now) return Promise.reject(new Error('provider cooldown'));
  var p = loadTpSession().then(function () {
    var cur = tpMemCache[key];
    if (cur && Date.now() - cur.at < TP_TTL_MS) return cur;
    var t0 = Date.now();
    return fetchJsonWithTimeout(prov.url(appid, currency), 8500).then(function (body) {
      var map = prov.parse(body);
      var res = { id: prov.id, at: Date.now(), map: map, vol: (map && map._vol) || new Map(), fetchMs: Date.now() - t0 };
      tpMemCache[key] = res;
      delete tpFailUntil[key];
      pruneTpCache();
      try { setTimeout(saveTpSession, 0); } catch (e) { saveTpSession(); }
      return res;
    }, function (err) {
      // 平台临时 5xx/超时/断网：60 秒内不再反复阻塞等待该平台，直接走其它平台或精准抓价
      tpFailUntil[key] = Date.now() + 60000;
      throw err;
    });
  });
  tpInflight[key] = p;
  p.then(function () { delete tpInflight[key]; }, function () { delete tpInflight[key]; });
  return p;
}
// 返回 { ok, prices: {'appid|name': {p, ts, ttl, src}}, matched, providers }
// 多个平台都返回同一物品时取最低价（底价）；只要有一个平台命中就立即返回不等慢平台，
// 慢平台继续在后台完成并写入 5 分钟内存缓存，供下一次请求/后台静默刷新复用。
function getThirdPartyPrices(appid, currencyName, priceUnit, names) {
  appid = String(appid == null ? '' : appid);
  currencyName = String(currencyName || 'USD').toUpperCase();
  var specs = TP_PROVIDERS.filter(function (p) {
    return hasKey(p.apps, appid) && hasKey(p.currencies, currencyName);
  });
  if (!specs.length || !Array.isArray(names) || !names.length) {
    return Promise.resolve({ ok: true, prices: {}, matched: 0, providers: [] });
  }
  var uniq = [];
  var seen = {};
  names.forEach(function (n) {
    if (n == null) return;
    var s = String(n);
    if (!s || seen[s]) return;
    seen[s] = 1;
    uniq.push({ name: s, norm: normTpName(s) });
  });
  return new Promise(function (resolve) {
    var results = [];
    var settled = 0;
    var finished = false;
    var graceTimer = null;
    var timer = setTimeout(finish, 9000);
    function aggregate() {
      var maps = results.filter(function (r) { return r && r.map; });
      var prices = {};
      var matched = 0;
      var providers = results.map(function (r) {
        return { id: r.id, ok: !!r.map, size: r.map ? r.map.size : 0, ms: r.ms || 0, error: r.error ? String(r.error.message || r.error) : null };
      });
      uniq.forEach(function (u) {
        var vals = [];
        maps.forEach(function (r) {
          var v = r.map.get(u.norm);
          if (isFinite(v) && v > 0) vals.push({ id: r.id, v: v, vol: (r.vol && Number(r.vol.get(u.norm))) || 0 });
        });
        if (!vals.length) return;
        vals.sort(function (a, b) { return a.v - b.v; });
        var pick = vals[0];
        // 极端离群保护：仅一个平台低到其它平台 1/5 以下（常见于长期未成交的挂单/脏数据），
        // 不拿它当底价，改用次低价，避免把上架价压到不合理低位。
        if (vals.length >= 2 && vals[0].v * 5 < vals[1].v) pick = vals[1];
        var srcs = [];
        var volSum = 0;
        vals.forEach(function (x) {
          if (Math.abs(x.v - pick.v) < Math.max(1e-9, pick.v * 1e-6) && srcs.indexOf(x.id) < 0) srcs.push(x.id);
          if (x.vol > volSum) volSum = x.vol;
        });
        var minor = Math.max(1, Math.round(pick.v * (Number(priceUnit) || 100)));
        prices[appid + '|' + u.name] = { p: minor, ts: Date.now(), ttl: TP_TTL_MS, src: srcs.join('+'), v: volSum };
        matched++;
      });
      return { ok: true, prices: prices, matched: matched, providers: providers, ts: Date.now() };
    }
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(aggregate());
    }
    specs.forEach(function (prov) {
      var startedAt = Date.now();
      getProviderMap(prov, appid, currencyName).then(function (res) {
        results.push({ id: prov.id, map: res.map, ms: Date.now() - startedAt });
        settled++;
        if (settled === specs.length) { finish(); return; }
        if (aggregate().matched > 0 && !graceTimer) {
          // 给已经/即将返回的其它平台一个 180ms 合流窗口，取多平台最低价；
          // 慢平台不会阻塞本次响应，它完成后会进缓存供后续请求合并。
          graceTimer = setTimeout(finish, 180);
        }
      }, function (err) {
        results.push({ id: prov.id, error: err || true, ms: Date.now() - startedAt });
        settled++;
        if (settled === specs.length) finish();
      });
    });
  });
}
function tpCurrencyName(wallet) {
  if (wallet && wallet.currencyName) return String(wallet.currencyName).toUpperCase();
  var cur = wallet && wallet.currency != null && isFinite(Number(wallet.currency)) ? Number(wallet.currency) : 1;
  return TP_CURRENCY_NAMES[cur] || 'USD';
}

// ---- 后台抓取主流程 ---------------------------------------------------------------
function scheduleNextTick() {
  try { chrome.alarms.create(NEXT_ALARM, { delayInMinutes: 0.5 }); } catch (e) { logErr(e); }
}
function hasForegroundLeaseNow() {
  return activeLeaseCount() > 0;
}
function persistBatchResult(ctx, runnerId, patch, batchPrices) {
  return serial(function () {
    return localGet(KEYS).then(function (d) {
      var s = Object.assign({}, d.sim_bg_state || {});
      var epochNow = s.priceEpoch || 0;
      if (epochNow !== ctx.priceEpoch) return { stop: true, state: s };
      var prices = Object.assign({}, d.sim_bg_prices || {});
      Object.keys(batchPrices || {}).forEach(function (k) {
        var e = batchPrices[k];
        if (!e) return;
        var old = prices[k];
        if (!old || !(old.ts > e.ts)) prices[k] = e;
      });
      Object.keys(patch || {}).forEach(function (k) { s[k] = patch[k]; });
      if (s.runnerId === runnerId) s.heartbeatAt = Date.now();
      s.leases = pruneLeases(Object.assign({}, memLeases || {}, s.leases || {}), Date.now());
      memLeases = s.leases;
      ctx.prices = prices;
      ctx.state = s;
      return localSet({ sim_bg_prices: prices, sim_bg_state: s }).then(function () {
        return { stop: false, state: s };
      });
    });
  });
}
function releaseRunner(runnerId) {
  return serial(function () {
    return localGet(['sim_bg_state']).then(function (d) {
      var s = Object.assign({}, d.sim_bg_state || {});
      if (s.runnerId !== runnerId) return s;
      s.busyUntil = 0;
      s.heartbeatAt = 0;
      s.runnerId = '';
      s.leases = pruneLeases(Object.assign({}, memLeases || {}, s.leases || {}), Date.now());
      memLeases = s.leases;
      return localSet({ sim_bg_state: s }).then(function () { return s; });
    });
  });
}

function tick() {
  if (running) { pendingTick = true; return Promise.resolve(); }
  running = true;
  var keep = setInterval(function () { try { chrome.runtime.getPlatformInfo(function () {}); } catch (e) {} }, 20000);
  var runnerId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  var ctx = null;
  var cleanup = function () {
    try { clearInterval(keep); } catch (e) {}
    running = false;
    if (pendingTick) {
      pendingTick = false;
      setTimeout(function () { tick(); }, 60);
    }
  };
  return loadLeasesOnce().then(function () {
    return serial(function () {
      return localGet(KEYS).then(function (st) {
        var cfg = Object.assign({}, DEFAULTS, st.sim_bg_cfg || {});
        var state = Object.assign({}, st.sim_bg_state || {});
        var prices = st.sim_bg_prices || {};
        var wallet = st.sim_bg_wallet || {};
        var inv = collectInventory(st, cfg);
        var now = Date.now();
        var leases = pruneLeases(Object.assign({}, memLeases || {}, state.leases || {}), now);
        memLeases = leases;
        state.leases = leases;
        if (!inv.length) return null;
        if (activeLeaseCount() > 0) return null; // 前台有标签正在抓价：让路，释放租约时会立即唤醒
        if (state.busyUntil && now < state.busyUntil) {
          var hb = Number(state.heartbeatAt) || 0;
          var stale = !hb || (now - hb) > (Number(cfg.heartbeatStaleMs) || DEFAULTS.heartbeatStaleMs);
          if (!stale) return null;
          // SW 崩溃/被回收遗留的 busyUntil：心跳过期后接管，避免永久卡住
          state.busyUntil = 0;
          state.runnerId = '';
        }
        // v1.4 起前台互斥完全由 leases 判定；清理旧版遗留的全局 pausedUntil，避免升级后误暂停
        if (state.pausedUntil) state.pausedUntil = 0;
        if (state.cooldownUntil && now < state.cooldownUntil) return null;
        if (state.login_required) return null;
        var deadline = now + Math.max(30000, Number(cfg.runBudgetMs) || 210000);
        var overdue = pickOverdue(inv, prices, cfg, now);
        if (!overdue.length) return null;
        state.runnerId = runnerId;
        state.heartbeatAt = now;
        state.busyUntil = deadline + 30000;
        state.leases = memLeases;
        return localSet({ sim_bg_state: state }).then(function () {
          ctx = {
            cfg: cfg, state: state, prices: prices, wallet: wallet, inv: inv,
            deadline: deadline, priceEpoch: state.priceEpoch || 0, overdueCount: overdue.length,
            runnerId: runnerId,
          };
          if (!state.firstDone) {
            notifyOnce('sim-first-start', 'SIM 后台抓价已开始',
              '正在后台静默建立价格表，共 ' + inv.length + ' 件，预计约 ' + estMinutes(overdue.length) + ' 分钟。这期间打开面板会优先复用已缓存价格；完成后会提示你。', 10 * 60 * 1000);
          }
          return ctx;
        });
      });
    });
  }).then(function (ready) {
    if (!ready) return;
    return runLoop(ready).catch(logErr);
  }).catch(logErr).then(function () {
    return releaseRunner(runnerId).catch(logErr);
  }).then(cleanup, cleanup);
}

function runLoop(ctx) {
  var cfg = ctx.cfg, state = ctx.state;
  var processed = 0, batches = 0, lastRun = null;
  var hasCur = ctx.wallet.currency != null && isFinite(Number(ctx.wallet.currency));
  var startedAt = Date.now();
  var lastProgressAt = 0;
  var stoppedByLease = false;
  var stoppedByState = false;

  function fetchTPForBatch(batch) {
    if (!batch || batch.length < 8) return Promise.resolve({ prices: {}, providers: {} });
    var byApp = {};
    batch.forEach(function (it) {
      var app = String(it.appid);
      if (!byApp[app]) byApp[app] = [];
      if (byApp[app].indexOf(it.name) < 0) byApp[app].push(it.name);
    });
    var apps = Object.keys(byApp);
    if (!apps.length) return Promise.resolve({ prices: {}, providers: {} });
    var curName = tpCurrencyName(ctx.wallet);
    var unit = ctx.wallet.priceUnit === 1 ? 1 : 100;
    return Promise.all(apps.map(function (app) {
      return getThirdPartyPrices(app, curName, unit, byApp[app]).catch(function () {
        return { ok: false, prices: {}, matched: 0, providers: [] };
      });
    })).then(function (list) {
      var prices = {};
      var providers = {};
      list.forEach(function (r) {
        if (r && r.prices) Object.assign(prices, r.prices);
        ((r && r.providers) || []).forEach(function (pr) {
          if (pr && pr.id) providers[pr.id] = !!(providers[pr.id] || pr.ok);
        });
      });
      return { prices: prices, providers: providers };
    });
  }

  function finishBatch(run, batch, tpKeys) {
    lastRun = run;
    batches++; processed += batch.length;
    var ts = Date.now();
    var serveTtl = Math.max(60 * 1000, Number(cfg.serveTTLMs) || 900000);
    var batchPrices = {};
    for (var i = 0; i < batch.length; i++) {
      var it = batch[i], k = itemKey(it);
      if (it.lowest > 0) {
        batchPrices[k] = {
          p: it.lowest, ts: ts,
          ttl: (tpKeys && tpKeys[k]) ? Math.min(serveTtl, TP_TTL_MS) : serveTtl,
        };
      } else if (it.no_market) {
        batchPrices[k] = { p: 0, ts: ts, ttl: Math.max(serveTtl, 30 * 60 * 1000) };
      }
      // failed：不写 → 仍是 overdue，下次（或冷却后）再补
    }
    var patch = {};
    var stopAfter = false;
    if (run.rate_limited || run.circuit_open) {
      patch.cooldownUntil = ts + (Number(cfg.cooldownOn429Ms) || 1800000);
      notifyOnce('sim-cooldown', 'SIM 后台抓价已暂停（被 Steam 限流 429）',
        '为避免延长 Steam 的限流惩罚，后台已暂停抓价约 ' + Math.round((Number(cfg.cooldownOn429Ms) || 1800000) / 60000) + ' 分钟，稍后会自动继续。', 30 * 60 * 1000);
      stopAfter = true;
    } else if (run.login_required) {
      patch.login_required = true;
      notifyOnce('sim-login-required', 'SIM 后台抓价已暂停：Steam 登录态失效',
        '请在浏览器打开 steamcommunity.com 重新登录；登录后打开一次库存页即可自动恢复。', 6 * 3600 * 1000, 'https://steamcommunity.com/my/inventory');
      stopAfter = true;
    } else if (run.aborted) {
      stopAfter = true;
    } else if ((run.priced || 0) === 0 && (run.no_market || 0) === 0) {
      patch.cooldownUntil = ts + (Number(cfg.idleRetryMs) || 60000);
      stopAfter = true;
    } else {
      // 长等待：运行超过阈值且还有活儿 → 给个进度提醒（节流 5 分钟）
      if (Date.now() - startedAt > (Number(cfg.slowNotifyAfterMs) || 60000) && Date.now() - lastProgressAt > 5 * 60 * 1000) {
        lastProgressAt = Date.now();
        var left = pickOverdue(ctx.inv, ctx.prices, cfg, Date.now()).length;
        if (left > 0) {
          notifyOnce('sim-progress', 'SIM 后台抓价进行中',
            '已完成 ' + processed + ' 件，还有 ' + left + ' 件待刷新，预计约 ' + estMinutes(left) + ' 分钟；已抓到的价格打开面板即可看到。', 5 * 60 * 1000);
        }
      }
    }
    // 每批立即落盘：SW 被回收/用户打开面板中止也不丢已完成批次的价格
    return persistBatchResult(ctx, ctx.runnerId, patch, batchPrices).then(function (out) {
      if (out.stop) { stoppedByState = true; return; }
      if (hasForegroundLeaseNow()) { stoppedByLease = true; return; }
      if (!stopAfter && !stoppedByLease) return next();
    });
  }

  function next() {
    if (Date.now() >= ctx.deadline) return Promise.resolve();
    if (hasForegroundLeaseNow()) { stoppedByLease = true; return Promise.resolve(); }
    var now = Date.now();
    var overdue = pickOverdue(ctx.inv, ctx.prices, cfg, now);
    if (!overdue.length) return Promise.resolve();
    var batch = overdue.slice(0, Math.max(1, Number(cfg.perBatch) || 12)).map(function (x) {
      return { appid: String(x.appid), name: String(x.name), lowest: null, buy_price: null };
    });
    // 优先用多平台第三方批量底价（Skinport / Market.CSGO）：整批覆盖时 0 次 Steam 请求
    return fetchTPForBatch(batch).then(function (tp) {
      if (hasForegroundLeaseNow()) { stoppedByLease = true; return; }
      var tpKeys = {};
      if (tp && tp.prices) {
        Object.keys(tp.prices).forEach(function (k) {
          var e = tp.prices[k];
          if (!e || !(Number(e.p) > 0)) return;
          for (var bi = 0; bi < batch.length; bi++) {
            if (itemKey(batch[bi]) === k) {
              if (!(batch[bi].lowest > 0)) batch[bi].lowest = Number(e.p);
              tpKeys[k] = 1;
              break;
            }
          }
        });
      }
      var pending = batch.filter(function (it) { return !(it.lowest > 0); });
      if (!pending.length) {
        return finishBatch({ priced: batch.length, no_market: 0, failed: 0, requests: 0, third_party: true }, batch, tpKeys);
      }
      var opts = {
        baseUrl: BASE,
        fetchCredentials: 'include',
        useCache: false,
        priceUnit: ctx.wallet.priceUnit === 1 ? 1 : 100,
        currency: hasCur ? Number(ctx.wallet.currency) : null,
        scanPages: 0,                  // Steam 搜索端点当前 404，后台直接 orderbook
        exactFallback: false,
        priceoverviewFallback: false,
        orderbookFallback: true,       // 纯 orderbook：200 且毫秒级，不再触发 priceoverview 429
        retries429: 0,                 // 一遇 429 立刻停，交给后台长时间冷却（默认 30 分钟）
        autoResumeOnRateLimit: false,  // 别把 SW 事件拖到 5 分钟上限
        retryFailedRounds: 0,
        maxRequests: Math.max(10, Number(cfg.maxRequestsPerBatch) || 90),
        maxPriceoverviewPerRun: cfg.maxPriceoverviewPerRun != null ? Number(cfg.maxPriceoverviewPerRun) : 0,
        maxOrderbookPerRun: cfg.maxOrderbookPerRun != null ? Number(cfg.maxOrderbookPerRun) : 40,
        gapMin: cfg.gapMin != null ? Number(cfg.gapMin) : 450,
        gapMax: cfg.gapMax != null ? Number(cfg.gapMax) : 650,
        gapFloorMin: cfg.gapFloorMin != null ? Number(cfg.gapFloorMin) : 280,
        gapFloorMax: cfg.gapFloorMax != null ? Number(cfg.gapFloorMax) : 420,
        gapCeilMin: cfg.gapCeilMin != null ? Number(cfg.gapCeilMin) : 3000,
        gapCeilMax: cfg.gapCeilMax != null ? Number(cfg.gapCeilMax) : 5000,
        timeoutMs: 15000,
      };
      // 看门狗：模块万一卡在异常请求上，到时中止并让出，避免整个后台 tick 永不结束
      var timedOut = false;
      var guardTimer = null;
      var guard = new Promise(function (resolve) {
        guardTimer = setTimeout(function () { timedOut = true; resolve('timeout'); }, Number(cfg.watchDogMs) || 60000);
      });
      var tpPriced = batch.length - pending.length;
      return Promise.race([
        PS.fetchPrices(pending, opts).then(function () { return 'done'; }),
        guard,
      ]).then(function (how) {
        if (guardTimer) { clearTimeout(guardTimer); guardTimer = null; }
        if (how === 'timeout') {
          try { PS.stop(); } catch (e) {}
          state.lastError = 'batch timeout';
        }
        var run = (how === 'timeout' || timedOut)
          ? { aborted: true, priced: 0, no_market: 0, failed: pending.length, requests: 0 }
          : (PS.lastRun || {});
        if (!(how === 'timeout' || timedOut) && tpPriced > 0) {
          run = Object.assign({}, run, { priced: (Number(run.priced) || 0) + tpPriced, third_party: true });
        }
        return finishBatch(run, batch, tpKeys);
      }, function (e) {
        if (guardTimer) { clearTimeout(guardTimer); guardTimer = null; }
        state.lastError = String((e && e.message) || e);
        return finishBatch({ aborted: true, priced: tpPriced, no_market: 0, failed: pending.length, requests: 0 }, batch, tpKeys);
      });
    });
  }

  return next().then(function () {
    return serial(function () {
      return localGet(KEYS).then(function (d) {
        var s = Object.assign({}, d.sim_bg_state || {});
        if (s.runnerId !== ctx.runnerId) return { left: 0 };
        var prices = Object.assign({}, d.sim_bg_prices || {});
        var cutoff = Date.now() - (Number(cfg.maxPriceAgeMs) || 6 * 3600 * 1000);
        var drop = 0;
        Object.keys(prices).forEach(function (k) {
          var e = prices[k];
          if (!e || !(Number(e.ts) > cutoff)) { delete prices[k]; drop++; }
        });
        s.busyUntil = 0;
        s.heartbeatAt = 0;
        s.runnerId = '';
        s.lastRunAt = Date.now();
        s.lastSummary = {
          processed: processed, batches: batches,
          priced: lastRun ? lastRun.priced : 0,
          no_market: lastRun ? lastRun.no_market : 0,
          failed: lastRun ? lastRun.failed : 0,
          requests: lastRun ? lastRun.requests : 0,
        };
        if (drop) s.pruned = drop;
        s.leases = pruneLeases(Object.assign({}, memLeases || {}, s.leases || {}), Date.now());
        memLeases = s.leases;
        var leftNow = pickOverdue(ctx.inv, prices, cfg, Date.now()).length;
        var ready = leftNow === 0 && !s.login_required && !(s.cooldownUntil && s.cooldownUntil > Date.now());
        if (ready && !s.firstDone && ctx.inv.length) {
          s.firstDone = true;
          notifyOnce('sim-first-done', 'SIM 后台价格已就绪',
            '共 ' + ctx.inv.length + ' 件物品底价已缓存，现在打开面板可直接看到价格。', 60 * 1000);
        }
        return localSet({ sim_bg_prices: prices, sim_bg_state: s }).then(function () {
          return { left: leftNow, state: s };
        });
      });
    }).then(function (res) {
      // 还有待刷新且不是冷却/登录失效/前台抢占 → 提前安排下一次（不等整整 1 分钟周期）
      if (res && res.left > 0 && !stoppedByLease && !hasForegroundLeaseNow()) {
        var st = res.state || {};
        if (!st.login_required && !(st.cooldownUntil && st.cooldownUntil > Date.now())) scheduleNextTick();
      }
    });
  });
}

function ensureAlarm() {
  try { chrome.alarms.create(ALARM, { periodInMinutes: 1 }); } catch (e) { logErr(e); }
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(function () { ensureAlarm(); tick(); bfRestoreAll(); });
  chrome.runtime.onStartup.addListener(function () { ensureAlarm(); tick(); bfRestoreAll(); });
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      // 倒余额密钥：sync 变化按时间戳合并回本地，不直接覆盖本地更新的清除
      if (area === 'sync' && changes && changes[BF.SECRET_KEY]) {
        bfStore.applySyncValue(changes[BF.SECRET_KEY].newValue).catch(logErr);
      }
    });
  }
  chrome.alarms.onAlarm.addListener(function (a) {
    if (!a || (a.name !== ALARM && a.name !== NEXT_ALARM)) return;
    if (a.name === NEXT_ALARM) { try { chrome.alarms.clear(NEXT_ALARM); } catch (e) {} }
    tick();
  });
  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener(function (tabId) {
      removeTabLeases(tabId).then(function (removed) {
        if (removed) tick();
      }).catch(logErr);
    });
  }
  if (chrome.downloads && chrome.downloads.onChanged) {
    chrome.downloads.onChanged.addListener(function (delta) {
      if (!delta || !delta.state || delta.state.current !== 'complete') return;
      var meta = updateDownloadIds[delta.id];
      if (!meta) return;
      delete updateDownloadIds[delta.id];
      notifyOnce('sim-update-downloaded', 'SIM 新版本已下载',
        meta.filename + ' 已保存到下载目录；解压覆盖原扩展文件夹后，在扩展管理页点击“重新加载”。',
        60 * 1000, 'chrome://extensions/');
      try { if (chrome.downloads.show) chrome.downloads.show(delta.id); } catch (e) {}
    });
  }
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
    var tabId = sender && sender.tab ? sender.tab.id : null;

    if (msg.type === 'sim:getPrices') {
      localGet(['sim_bg_prices', 'sim_bg_wallet']).then(function (d) {
        sendResponse({ ok: true, prices: d.sim_bg_prices || {}, wallet: d.sim_bg_wallet || {} });
      });
      return true;
    }

    if (msg.type === 'sim:prices') {
      var incoming = (msg.prices && typeof msg.prices === 'object') ? msg.prices : {};
      serial(function () {
        return localGet(['sim_bg_prices', 'sim_bg_wallet']).then(function (d) {
          var wallet = d.sim_bg_wallet || {};
          if (msg.currency != null && wallet.currency != null &&
              isFinite(Number(msg.currency)) && isFinite(Number(wallet.currency)) &&
              Number(msg.currency) !== Number(wallet.currency)) {
            return { ok: false, staleCurrency: true, merged: 0 };
          }
          var prices = Object.assign({}, d.sim_bg_prices || {});
          var now = Date.now();
          var merged = 0;
          Object.keys(incoming).forEach(function (k) {
            var e = incoming[k];
            if (!e || typeof e.ts !== 'number' || !isFinite(e.ts)) return;
            var p = Math.max(0, Math.round(Number(e.p) || 0));
            var ttl = Number(e.ttl) > 0 ? Math.min(30 * 60 * 1000, Math.max(60 * 1000, Number(e.ttl))) : (p > 0 ? 5 * 60 * 1000 : 30 * 60 * 1000);
            var old = prices[k];
            if (old && typeof old.ts === 'number' && old.ts > e.ts) return;
            // 未来时间戳拒绝（防止错误时钟污染“永久新鲜”）
            if (e.ts > now + 60 * 1000) return;
            prices[k] = { p: p, ts: e.ts, ttl: ttl };
            merged++;
          });
          if (!merged) return { ok: true, merged: 0 };
          return localSet({ sim_bg_prices: prices }).then(function () {
            return { ok: true, merged: merged };
          });
        });
      }).then(function (res) { sendResponse(res || { ok: false }); }, function () { sendResponse({ ok: false }); });
      return true;
    }

    if (msg.type === 'sim:fx-rates') {
      var fxCur = String(msg.currencyName || 'CNY').toUpperCase();
      bfGetCnyFxRates().then(function (rates) {
        var fxRate = Number(rates[fxCur]);
        var valid = isFinite(fxRate) && fxRate > 0;
        sendResponse({
          ok: valid, currency: fxCur, rate: valid ? fxRate : 0, rates: rates,
          updatedAt: bfFxCache.at, source: 'open.er-api.com',
          error: valid ? undefined : 'currency_unsupported'
        });
      }, function (e) {
        sendResponse({ ok: false, error: 'fx_unavailable', currency: fxCur, detail: String((e && e.message) || e) });
      });
      return true;
    }

    if (msg.type === 'sim:arb-config') {
      // set：只接受非空字段（空串不会清空已有配置）；clear：显式清空某字段；get：只返回布尔状态
      var actP = null;
      if (msg.set && typeof msg.set === 'object') {
        var sets = msg.set;
        actP = Promise.resolve();
        var applied = {};
        var applyErr = '';
        ['csqaqToken', 'steamdtKey'].forEach(function (k) {
          if (typeof sets[k] === 'string' && sets[k].trim()) {
            actP = actP.then(function () {
              return bfStore.setField(k, sets[k]).then(function (r) { applied[k] = true; }, function (e) {
                applied[k] = false;
                if (!applyErr) applyErr = String((e && e.message) || e || 'storage_write_failed');
              });
            });
          }
        });
        actP = actP.then(function () { return bfStore.status(); }).then(function (st) {
          st.applied = applied;
          // 写入失败必须显式回错；不能返回 ok:true 让面板误以为已保存。
          if (applyErr) { st.ok = false; st.error = applyErr; }
          return st;
        });
      } else if (typeof msg.clear === 'string' && BF.SECRET_FIELDS.indexOf(msg.clear) >= 0) {
        actP = bfStore.clearField(msg.clear).then(function () { return bfStore.status(); });
      } else if (msg.action === 'export') {
        actP = bfStore.exportBackup().then(function (b) { return { ok: true, backup: b }; });
      } else if (msg.action === 'import') {
        var parsed = BF.parseBackup(msg.backup);
        actP = parsed.ok
          ? bfStore.importFields(parsed.fields).then(function () { return bfStore.status(); })
          : Promise.resolve({ ok: false, error: parsed.error });
      } else {
        actP = bfStore.status();
      }
      actP.then(function (r) { sendResponse(r); }, function (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      });
      return true;
    }

    if (msg.type === 'sim:arb-prices') {
      bfHandleArbPrices(msg).then(function (res) { sendResponse(res); }, function (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e), rows: [], prices: {}, providers: [] });
      });
      return true;
    }

    if (msg.type === 'sim:tp-prices') {
      getThirdPartyPrices(msg.appid, msg.currencyName, msg.priceUnit, msg.names).then(function (res) {
        sendResponse(res);
      }, function () { sendResponse({ ok: false, prices: {}, matched: 0, providers: [] }); });
      return true;
    }

    if (msg.type === 'sim:check-update') {
      getUpdateInfo(!!msg.force).then(function (res) {
        sendResponse(res);
      }, function (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); });
      return true;
    }

    if (msg.type === 'sim:download-update') {
      downloadUpdatePackage(msg.url, msg.filename).then(function (res) { sendResponse(res); });
      return true;
    }

    if (msg.type === 'sim:update-download-status') {
      getUpdateDownloadStatus(msg.downloadId).then(function (res) { sendResponse(res); });
      return true;
    }

    if (msg.type === 'sim:open-extensions') {
      try {
        if (chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url: 'chrome://extensions/' });
        sendResponse({ ok: true });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
      return true;
    }

    if (msg.type === 'sim:inventory') {
      localGet(['sim_bg_cfg']).then(function (d) {
        var cfg = Object.assign({}, DEFAULTS, d.sim_bg_cfg || {});
        var scope = msg.scope || ('tab-' + (tabId != null ? tabId : '0'));
        return mergeInventory(msg.items, scope, cfg);
      }).then(function (res) {
        sendResponse({ ok: true, added: res && res.added || 0, scope: res && res.scope });
        // 不再在这里立即 tick：面板紧接着就要抓价，先让页面拿到前台租约，
        // 由租约释放（或周期性 alarm）唤醒后台，避免首次抓价与后台抢请求。
      }, function () { sendResponse({ ok: false }); });
      return true;
    }

    if (msg.type === 'sim:wallet') {
      var w = {
        currency: msg.currency != null && isFinite(Number(msg.currency)) ? Number(msg.currency) : null,
        currencyName: msg.currencyName ? String(msg.currencyName).toUpperCase() : null,
        priceUnit: msg.priceUnit === 1 ? 1 : 100,
      };
      if (!w.currencyName && w.currency != null) w.currencyName = TP_CURRENCY_NAMES[Number(w.currency)] || null;
      serial(function () {
        return localGet(['sim_bg_wallet', 'sim_bg_prices', 'sim_bg_state']).then(function (d) {
          var oldW = d.sim_bg_wallet || {};
          var oldCur = oldW.currency != null && isFinite(Number(oldW.currency)) ? Number(oldW.currency) : null;
          var newCur = w.currency;
          var changed = newCur != null && oldCur != null && oldCur !== newCur;
          var s2 = Object.assign({}, d.sim_bg_state || {});
          var wasLogin = !!s2.login_required;
          if (changed) {
            // 钱包币种变了：旧价格数值不可复用，清空价格表并通知正在跑的 run 丢弃结果
            s2.firstDone = false;
            s2.cooldownUntil = 0;
            s2.priceEpoch = (Number(s2.priceEpoch) || 0) + 1;
          }
          var recovered = newCur != null && oldCur != null && wasLogin && oldCur === newCur;
          var firstWallet = newCur != null && oldCur == null;
          if (newCur != null) {
            s2.login_required = false;
            if (firstWallet) s2.cooldownUntil = 0;
          }
          var patch = { sim_bg_wallet: w };
          if (changed) patch.sim_bg_prices = {};
          if (changed || recovered || firstWallet || wasLogin) patch.sim_bg_state = s2;
          return localSet(patch).then(function () {
            return { ok: true, changed: changed, recovered: recovered, wasLogin: wasLogin };
          });
        });
      }).then(function (res) {
        sendResponse({ ok: true });
        if (res && res.recovered) {
          notifyOnce('sim-login-ok', 'SIM 后台抓价已恢复', '登录态有效，后台继续按节奏刷新底价。', 60 * 1000);
          tick();
        }
        // 正常钱包上报不主动 tick（面板抓价持有租约/马上要申请租约）
      }).catch(function () { sendResponse({ ok: false }); });
      return true;
    }

    if (msg.type === 'sim:busy') {
      var owner = String(msg.owner || ('tab-' + (tabId != null ? tabId : '0')));
      if (msg.on) {
        // 立刻中止在途后台批次（即使租约申请排队失败，也确保后台不抢带宽）
        if (!msg.heartbeat) {
          try { PS.stop(); } catch (e) {}
        }
        var vis = msg.visible != null ? !!msg.visible : true;
        acquireLease(owner, tabId, vis).then(function (res) {
          sendResponse(Object.assign({ ok: true }, res || {}));
          if (res && res.granted && !msg.heartbeat) {
            // 顺手提示首次建表/大量待刷新（不阻塞响应）
            localGet(KEYS).then(function (d) {
              var cfg = Object.assign({}, DEFAULTS, d.sim_bg_cfg || {});
              var s = d.sim_bg_state || {};
              var inv = collectInventory(d, cfg);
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
        }, function () { sendResponse({ ok: true, granted: true, fallback: true }); });
        return true;
      }
      releaseLease(owner).then(function () {
        sendResponse({ ok: true });
        try { tick(); } catch (e) { logErr(e); }
      }, function () { sendResponse({ ok: false }); });
      return true;
    }

    if (msg.type === 'sim:login-ok') {
      serial(function () {
        return localGet(['sim_bg_state']).then(function (d) {
          var s = Object.assign({}, d.sim_bg_state || {});
          var was = !!s.login_required;
          s.login_required = false;
          s.cooldownUntil = 0;
          return localSet({ sim_bg_state: s }).then(function () { return was; });
        });
      }).then(function (was) {
        sendResponse({ ok: true });
        if (was) notifyOnce('sim-login-ok', 'SIM 后台抓价已恢复', '登录态有效，后台继续按节奏刷新底价。', 60 * 1000);
        tick();
      }).catch(function () { sendResponse({ ok: false }); });
      return true;
    }
    if (msg.type === 'sim:kick') { sendResponse({ ok: true }); tick(); return; }
    if (msg.type === 'sim:status') {
      localGet(KEYS).then(function (d) {
        var cfg = Object.assign({}, DEFAULTS, d.sim_bg_cfg || {});
        var scopes = d.sim_bg_inventories || {};
        sendResponse({
          ok: true,
          state: d.sim_bg_state || {},
          prices: Object.keys(d.sim_bg_prices || {}).length,
          inventory: collectInventory(d, cfg).length,
          scopes: Object.keys(scopes).length,
          leases: activeLeaseCount(),
          wallet: d.sim_bg_wallet || {},
        });
      });
      return true;
    }
  });
}

// Node 测试用（Service Worker 里 module 不存在，此段不执行）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    tick: tick, mergeInventory: mergeInventory, pickOverdue: pickOverdue,
    collectInventory: collectInventory, acquireLease: acquireLease,
    releaseLease: releaseLease, removeTabLeases: removeTabLeases,
    getUpdateInfo: getUpdateInfo,
    DEFAULTS: DEFAULTS,
  };
}
