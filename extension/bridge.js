/* =============================================================================
 * bridge.js v1.0.0 —— MAIN world ↔ ISOLATED world ↔ background 消息中继（document_start）
 *
 * 为什么需要它：
 *   SIM 扩展的 content_scripts 是 world:"MAIN"（页面世界），引擎以页面身份跑，
 *   但页面世界拿不到 chrome.storage / chrome.runtime，所以价格模块（price-search-batch.js）
 *   无法直接和 background.js 通信。
 *   bridge.js 跑在默认的 ISOLATED world（有 chrome.* API），只做一件事：
 *     window.postMessage({ __sim:'req', id, type, payload })  →  chrome.runtime.sendMessage
 *     chrome.runtime 回包                                      →  window.postMessage({ __sim:'res', id, ok, data })
 *
 * 安全：只转发 __sim==='req' 且带字符串 id 的消息；响应里不回传任何 cookie/token，
 *       只转发 background 的应答（价格表 / 布尔确认 / 状态摘要）。
 * ========================================================================== */
(function () {
  'use strict';
  if (window.__simBridgeInstalled) return;
  window.__simBridgeInstalled = true;

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || typeof d !== 'object' || d.__sim !== 'req' || typeof d.id !== 'string' || typeof d.type !== 'string') return;
    var p = (d.payload && typeof d.payload === 'object') ? d.payload : {};
    var msg = { type: d.type };
    for (var k in p) { if (Object.prototype.hasOwnProperty.call(p, k) && k !== '__sim' && k !== 'type') msg[k] = p[k]; }

    var replied = false;
    function reply(ok, data) {
      if (replied) return;
      replied = true;
      try { window.postMessage({ __sim: 'res', id: d.id, ok: !!ok, data: data == null ? null : data }, '*'); } catch (e) {}
    }
    try {
      chrome.runtime.sendMessage(msg, function (resp) {
        var err = null;
        try { err = chrome.runtime.lastError; } catch (e) {}
        reply(!err, resp);
      });
    } catch (e) {
      reply(false, null);
    }
  }, false);

  // v1.3.1：后台 → 页面事件（如可见标签页抢占抓价租约时通知旧标签停止）
  try {
    if (chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(function (msg) {
        if (!msg || typeof msg !== 'object' || msg.type !== 'sim:evt') return;
        try {
          window.postMessage({ __sim: 'evt', event: msg.event || '', data: msg.data || null, reason: msg.reason || '' }, '*');
        } catch (e) {}
      });
    }
  } catch (e) {}
})();