/* SIM popup v1.1.2
 * v1.1.1 bug：逻辑内联在 popup.html <script>，MV3 默认 CSP（script-src 'self'）
 * 禁止内联脚本 → 按钮事件从未绑定 → 「打开库存页」点击无反应。
 * 抽离为外部脚本，并用 chrome.tabs.create 打开新标签（popup 中 window.open 亦受限）。
 */
(function () {
  'use strict';
  var zh = /^zh/i.test(navigator.language || 'zh');
  function $(id) { return document.getElementById(id); }

  if (!zh) {
    document.documentElement.lang = 'en';
    $('intro').innerHTML = 'Pick a game and open its inventory on <span class="dot">steamcommunity.com</span>. The panel auto-loads your items, then auto-fetches prices after you apply filters.';
    $('gamelabel').textContent = 'Game inventory';
    $('open').textContent = 'Open inventory \u2192';
    $('tip').textContent = 'No need to visit the market first. The floating panel auto-loads inventory and prices. All requests run same-origin on Steam \u2014 no backend.';
  }

  var sel = $('game');
  try {
    var saved = localStorage.getItem('sim_popup_game');
    if (saved && Array.prototype.some.call(sel.options, function (o) { return o.value === saved; })) sel.value = saved;
  } catch (e) {}

  function openInventory(evt) {
    var p = sel.value.split('_');
    try { localStorage.setItem('sim_popup_game', sel.value); } catch (e) {}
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
})();
