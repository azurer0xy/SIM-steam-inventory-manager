/* SIM popup
 * v1.1.1 bug：逻辑内联在 popup.html <script>，MV3 默认 CSP（script-src 'self'）
 * 禁止内联脚本 → 按钮事件从未绑定 → 「打开库存页」点击无反应。
 * 抽离为外部脚本，并用 chrome.tabs.create 打开新标签（popup 中 window.open 亦受限）。
 */
(function () {
  'use strict';
  var zh = /^zh/i.test(navigator.language || 'zh');
  function $(id) { return document.getElementById(id); }

  // 版本号动态取自 manifest，避免 popup 里写死版本与发布版本漂移（v1.3 修复）。
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest) {
      var mf = chrome.runtime.getManifest();
      var ver = (mf && (mf.version_name || mf.version)) || '';
      if (ver && $('ver')) $('ver').textContent = 'v' + ver;
    }
  } catch (e) {}

  if (!zh) {
    document.documentElement.lang = 'en';
    $('intro').innerHTML = 'Pick a game and open its inventory on <span class="dot">steamcommunity.com</span>. The panel auto-loads your items and then fetches prices right away; filters affect display only.';
    $('gamelabel').textContent = 'Game inventory';
    $('open').textContent = 'Open inventory \u2192';
    $('tip').textContent = 'No need to visit the market first. The floating panel auto-loads inventory and prices. All requests run same-origin on Steam \u2014 no backend.';
  }

  // v1.6：自动读取用户真实库存分类，仅列出 asset_count>0 的分类；
  // 解析失败（未登录/页面结构变化/file:// 测试）保留预设选项作为回退。
  var LABELS = {
    '730_2': ['CS2', 'CS2'], '570_2': ['Dota 2', 'Dota 2'],
    '440_2': ['TF2', 'TF2'], '753_6': ['Steam 卡牌', 'Steam Cards']
  };
  var sel = $('game');
  if (!zh && sel) {
    Array.prototype.forEach.call(sel.options, function (o) {
      var L = LABELS[o.value];
      if (L) o.textContent = L[1];
    });
  }
  var userTouched = false;
  if (sel) sel.addEventListener('change', function () { userTouched = true; });
  try {
    var saved0 = localStorage.getItem('sim_popup_game');
    if (saved0 && Array.prototype.some.call(sel.options, function (o) { return o.value === saved0; })) sel.value = saved0;
  } catch (e) {}

  function labelOf(key, name, ctxName) {
    if (LABELS[key]) return zh ? LABELS[key][0] : LABELS[key][1];
    if (name && ctxName && ctxName.toLowerCase() !== 'inventory' && ctxName.toLowerCase() !== name.toLowerCase()) {
      return name + ' · ' + ctxName;
    }
    return name || key;
  }
  function fillCatalog(list) {
    if (!list.length || !sel) return;
    var prev = sel.value;
    try {
      // 用户已经手动改过选择时保留当前选择；否则优先恢复上次保存的分类。
      var saved = localStorage.getItem('sim_popup_game');
      if (!userTouched && saved) prev = saved;
    } catch (e) {}
    sel.innerHTML = '';
    list.forEach(function (e) {
      var o = document.createElement('option');
      o.value = e.key;
      o.textContent = (typeof e.count === 'number' && e.count > 0)
        ? labelOf(e.key, e.name, e.ctxName) + ' (' + e.count + ')' : labelOf(e.key, e.name, e.ctxName);
      sel.appendChild(o);
    });
    if (Array.prototype.some.call(sel.options, function (o) { return o.value === prev; })) sel.value = prev;
  }
  function parseCatalog(html) {
    var m = /g_rgAppContextData\s*=\s*(\{[\s\S]*?\})\s*;/.exec(html || '');
    if (!m) return [];
    var data;
    try { data = JSON.parse(m[1]); } catch (e) { return []; }
    var out = [];
    Object.keys(data || {}).forEach(function (ak) {
      var app = data[ak] || {};
      var appid = String(app.appid || ak);
      if (!/^\d+$/.test(appid)) return;
      var name = String(app.name || '').trim() || appid;
      var ctxs = app.rgContexts || {};
      Object.keys(ctxs).forEach(function (ck) {
        var c = ctxs[ck] || {};
        var ctx = String(c.id || ck);
        if (!/^\d+$/.test(ctx)) return;
        var n = c.asset_count;
        var count = (typeof n === 'number') ? n : (n != null && isFinite(Number(n)) ? Number(n) : null);
        if (count != null && count <= 0) return;
        out.push({ key: appid + '_' + ctx, name: name, ctxName: String(c.name || '').trim(), count: count });
      });
    });
    out.sort(function (a, b) {
      return ((b.count == null ? -1 : b.count) - (a.count == null ? -1 : a.count)) ||
        String(a.name).localeCompare(String(b.name));
    });
    return out;
  }
  function discoverCatalog() {
    if (typeof fetch !== 'function') return;
    try {
      fetch('https://steamcommunity.com/my/inventory/', { credentials: 'include', cache: 'no-store' })
        .then(function (r) { return r && r.ok ? r.text() : ''; })
        .then(function (html) { var list = parseCatalog(html); if (list.length) fillCatalog(list); })
        .catch(function () { /* 保留预设回退 */ });
    } catch (e) { /* 忽略 */ }
  }

  function openInventory(evt) {
    if (!sel) return;
    var value = /^\d+_\d+$/.test(sel.value) ? sel.value : '730_2';
    if (sel.value !== value) sel.value = value;
    var p = value.split('_');
    try { localStorage.setItem('sim_popup_game', value); } catch (e) {}
    var url = 'https://steamcommunity.com/my/inventory/#' + p[0] + '_' + p[1];
    // 优先 chrome.tabs.create（popup 上下文可靠）；file:// 直接打开测试时无 chrome API，降级 window.open。
    if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
      chrome.tabs.create({ url: url });
    } else {
      // 从事件对象取到真实用户手势后再 open，避免部分浏览器拦截。
      try { window.open(url, '_blank'); } catch (e) { location.href = url; }
    }
    if (evt) { try { evt.preventDefault(); } catch (e) {} }
  }

  var btn = $('open');
  if (btn) btn.addEventListener('click', openInventory);
  discoverCatalog();
})();
