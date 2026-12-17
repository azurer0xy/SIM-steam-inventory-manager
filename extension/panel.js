/* =============================================================================
 * panel.js —— 页面内浮动面板（运行于 steamcommunity.com 的 MAIN world）
 *
 * 直接调用同源注入的 window.SteamSeller。UI 用 Shadow DOM 隔离，避免与
 * Steam 页面样式互相污染。不依赖任何 chrome.* API，也不需要后台通信。
 *
 * 出售交互：同种物品（market_hash_name + 磨损）堆叠成一张卡片，显示 ×N；
 * 只在每张卡片点「出售本种 ×N」逐件串行上架该种物品（引擎内建 1.2–1.8s
 * 随机间隔，不并发）。不做「出售全部」——按种出售更可控、风控更低。
 * ========================================================================== */
(function () {
  'use strict';
  if (window.__SBS_PANEL_READY__) return;   // 防止重复注入
  window.__SBS_PANEL_READY__ = true;

  const GAMES = {
    '730_2': ['730', '2', 'CS2'],
    '570_2': ['570', '2', 'Dota 2'],
    '440_2': ['440', '2', 'TF2'],
    '753_6': ['753', '6', 'Steam 卡牌'],
  };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmt(units, cur) {
    try {
      const SYM = { 18: '₴', 1: '$', 3: '€', 22: '¥', 8: '¥', 5: '₽', 28: '₩', 29: '₫' };
      const s = SYM[Number(cur)] || '';
      const unit = (window.SteamSeller && window.SteamSeller.meta.price_unit) || 100;
      return s + (Number(units) / unit).toFixed(unit === 1 ? 0 : 2);
    } catch (e) { return String(units); }
  }

  // ---- 创建宿主与 Shadow DOM ----
  // CDN 预热：在首次显示物品卡片前就完成到 Steam 图片 CDN 的 DNS + TLS 握手，
  // 首屏图片明显更快出现（幂等：重复注入只加一次）。
  (function preconnectCdn() {
    try {
      if (!document.querySelector('link[data-sbs-preconnect]')) {
        const l = document.createElement('link');
        l.rel = 'preconnect';
        l.href = 'https://community.cloudflare.steamstatic.com';
        l.setAttribute('data-sbs-preconnect', '1');
        (document.head || document.documentElement).appendChild(l);
      }
    } catch (e) { /* 忽略 */ }
  })();
  const host = document.createElement('div');
  host.id = '__sbs_host__';
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host { all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
                     "Hiragino Sans GB", "Microsoft YaHei", Roboto, Helvetica, Arial, sans-serif;
        -webkit-font-smoothing: antialiased; }
      * { box-sizing: border-box; }
      ::-webkit-scrollbar { width: 9px; height: 9px; }
      ::-webkit-scrollbar-track { background: #16202d; }
      ::-webkit-scrollbar-thumb { background: #3d6a8a; border: 2px solid #16202d; border-radius: 6px; }
      ::-webkit-scrollbar-thumb:hover { background: #66c0f4; }

      /* 悬浮球：Steam 官方图标颜色反转版（浅色渐变底 + 深蓝 logo） */
      .fab {
        position: fixed; right: 22px; bottom: 22px; z-index: 2147483647;
        width: 58px; height: 58px; border-radius: 50%; cursor: pointer;
        border: 2px solid #8fd0f7;
        background: radial-gradient(circle at 34% 28%, #ffffff, #d9e8f3 72%);
        display: flex; align-items: center; justify-content: center; padding: 0;
        box-shadow: 0 4px 16px rgba(0,0,0,.7), inset 0 1px 2px rgba(255,255,255,.9);
        transition: transform .14s ease, box-shadow .14s ease;
      }
      .fab:hover { transform: translateY(-2px);
        box-shadow: 0 7px 22px rgba(143,208,247,.5), inset 0 1px 2px rgba(255,255,255,1); }

      /* 面板 */
      .panel {
        position: fixed; right: 22px; bottom: 90px; z-index: 2147483647;
        width: 412px; max-width: calc(100vw - 32px); max-height: 84vh;
        display: none; flex-direction: column;
        background: #1b2838; color: #c7d5e0;
        border: 1px solid #3d6a8a; border-radius: 4px;
        box-shadow: 0 0 0 1px #0a0f16, 0 18px 60px rgba(0,0,0,.9);
        font-size: 13px; line-height: 1.5;
      }
      .panel.open { display: flex; }

      /* 头部 */
      .hd { display:flex; align-items:center; justify-content:space-between;
        padding:13px 15px;
        background: linear-gradient(110deg, #171a21 0%, #1b2838 55%, #2a475e 100%);
        border-bottom: 1px solid #000;
        box-shadow: inset 0 -1px 0 rgba(102,192,244,.22); }
      .hd .ttl { display:flex; align-items:center; gap:9px; }
      .hd .mark { width:9px; height:9px; border-radius:50%;
        background:#66c0f4; box-shadow:0 0 9px #66c0f4; }
      .hd b { color:#fff; font-size:15px; font-weight:600; letter-spacing:.3px; }
      .hd small { color:#7fb2d1; font-size:11px; font-weight:400; }
      .hd .x { background:none; border:none; color:#8f98a0; font-size:24px;
        line-height:1; cursor:pointer; font-family:inherit; padding:0 2px; }
      .hd .x:hover { color:#fff; }
      .hd .upd { margin-left:9px; padding:3px 8px; font-size:11px; cursor:pointer;
        background:rgba(102,192,244,.1); color:#8fd0f7;
        border:1px solid #417a9b; border-radius:3px; font-family:inherit; }
      .hd .upd:hover:not(:disabled) { background:rgba(102,192,244,.22); color:#fff; }
      .hd .upd:disabled { opacity:.5; cursor:default; }

      .body { padding:15px 16px 16px; overflow-y:auto; }

      /* 检查更新结果条 */
      .updatebar { font-size:11.5px; margin-top:9px; padding:9px 11px; border-radius:3px;
        background:#223247; border:1px solid #2a475e; border-left:3px solid #417a9b;
        line-height:1.6; }
      .updatebar.new { border-left-color:#8ab017; }
      .updatebar.bad { border-left-color:#a4362f; color:#f0a9a4; }
      .updatebar b { color:#fff; }
      .updatebar a { color:#66c0f4; text-decoration:none; }
      .updatebar a:hover { text-decoration:underline; }

      /* 分区标题 */
      .hd2 { font-size:12px; color:#66c0f4; margin:16px 0 9px; font-weight:600;
        letter-spacing:.3px; padding-bottom:6px; border-bottom:1px solid #2a475e; }
      .hd2:first-child { margin-top:2px; }

      /* 状态卡 */
      .status { font-size:12.5px; padding:11px 13px; border-radius:3px; margin-bottom:4px;
        background:#223247; border:1px solid #2a475e; border-left:3px solid #417a9b;
        line-height:1.65; }
      .status.ok { border-left-color:#8ab017; }
      .status.bad { border-left-color:#a4362f; color:#f0a9a4; }
      /* 已登录账号：头像 + 名称 */
      .status .acct { display:flex; align-items:center; gap:10px; margin-bottom:6px; }
      .status .acct .ava { width:36px; height:36px; flex:0 0 36px; border-radius:50%;
        object-fit:cover; border:2px solid #66c0f4; background:#0e1621; }
      .status .acct .ava-fb { width:36px; height:36px; flex:0 0 36px; border-radius:50%;
        display:none; align-items:center; justify-content:center; background:#2a475e;
        border:2px solid #66c0f4; color:#cfe7f7; font-size:16px; font-weight:700; }
      .status .acct .who { min-width:0; flex:1; }
      .status .acct .nm { color:#fff; font-weight:600; font-size:13px; line-height:1.3;
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .status .acct .sub { font-size:11.5px; color:#8ab017; font-weight:600; margin-top:2px; }

      label { display:block; font-size:11px; color:#9fb0bd; margin:12px 0 5px;
        font-weight:600; letter-spacing:.2px; }
      label.chk { display:flex; align-items:flex-start; gap:7px; margin:11px 0 0;
        font-weight:500; cursor:pointer; line-height:1.5; }
      label.chk input { width:auto; flex:0 0 auto; margin:1px 0 0; cursor:pointer;
        accent-color:#66c0f4; }
      .invbar .hide { font-size:11px; color:#d8b25a; }
      .row { display:flex; gap:9px; margin-top:10px; }
      .row > * { flex:1; min-width:0; }
      select, input { width:100%; padding:9px 10px; border-radius:3px;
        background:#0e1621; color:#e2e8ee; border:1px solid #3d6a8a; font-size:13px;
        font-family:inherit; box-shadow:inset 0 1px 4px rgba(0,0,0,.55); }
      select:focus, input:focus { outline:none; border-color:#66c0f4;
        box-shadow:0 0 0 2px rgba(102,192,244,.18), inset 0 1px 4px rgba(0,0,0,.55); }

      /* 按钮 */
      button.act { padding:10px 12px; border:none; border-radius:3px; cursor:pointer;
        background:linear-gradient(to bottom, #67c1f5 5%, #417a9b 95%);
        color:#fff; font-size:13px; font-weight:600; font-family:inherit;
        text-shadow:0 1px 1px rgba(0,0,0,.45);
        box-shadow:inset 0 1px 0 rgba(255,255,255,.28), 0 1px 3px rgba(0,0,0,.45);
        transition:filter .12s, transform .08s; }
      button.act:hover:not(:disabled) { filter:brightness(1.14); }
      button.act:active:not(:disabled) { filter:brightness(.9); transform:translateY(1px); }
      button.act:disabled { opacity:.4; cursor:not-allowed; filter:grayscale(.45); }
      button.sell { background:linear-gradient(to bottom, #a4d007 5%, #66900a 95%);
        color:#1b2805; font-size:14px; font-weight:700;
        text-shadow:0 1px 0 rgba(255,255,255,.3); }
      button.sell:hover:not(:disabled) { background:linear-gradient(to bottom, #b6e508 5%, #74a00b 95%); }
      button.stop { background:linear-gradient(to bottom, #7d848c 5%, #4a5158 95%); }

      /* 预览汇总 */
      .sum { font-size:12.5px; margin-top:11px; padding:11px 13px; border-radius:3px;
        background:#223247; border:1px solid #2a475e; line-height:1.7;
        box-shadow:inset 0 1px 4px rgba(0,0,0,.35); }
      .sum b { color:#fff; }

      /* 物品堆叠网格 */
      .invbar { display:flex; align-items:baseline; justify-content:space-between;
        margin:9px 0 2px; }
      .invbar .cnt { font-size:12px; color:#9fb0bd; }
      .invbar .cnt b { color:#fff; font-size:13px; }
      .grid { display:grid; grid-template-columns:repeat(2,1fr); gap:9px;
        margin-top:8px; max-height:300px; overflow-y:auto; padding:2px 3px 4px 0; }
      .card { position:relative; background:#223247; border:1px solid #2a475e;
        border-radius:4px; overflow:hidden;
        box-shadow:0 1px 4px rgba(0,0,0,.4); transition:border-color .14s, transform .14s; }
      .card:hover { border-color:#5a8db0; transform:translateY(-1px); }
      .card.no-price { opacity:.5; }
      .card .wearbar { height:3px; background:linear-gradient(to right,#5cb85c,#d8b25a,#c0392b); }
      .card .stack { position:absolute; top:6px; right:6px; z-index:2;
        min-width:24px; padding:2px 6px; text-align:center;
        font-size:12px; font-weight:700; font-family:inherit; color:#fff;
        background:linear-gradient(to bottom,#67c1f5,#3a6f92);
        border:1px solid #8fd0f7; border-radius:10px;
        box-shadow:0 1px 4px rgba(0,0,0,.6); }
      .card .img { height:88px; background:radial-gradient(circle at 50% 38%,#3a4655,#1c232c);
        display:flex; align-items:center; justify-content:center; overflow:hidden; }
      .card .img img { max-width:94%; max-height:94%; object-fit:contain; }
      .card .ph { color:#5a6875; font-size:26px; }
      .card .meta { padding:7px 9px 9px; }
      .card .wear { display:inline-block; padding:1px 6px; margin-bottom:5px;
        font-size:10px; border-radius:3px; background:#33463a; color:#a9d3ad; }
      .card .nm { font-size:11.5px; color:#e2e8ee; line-height:1.35;
        height:31px; overflow:hidden; }
      .card .pr { margin-top:5px; font-size:14px; color:#e59b3c; font-weight:700; }
      .card .pr small { color:#8f98a0; font-size:10.5px; font-weight:400; }
      .card .sellone { width:100%; margin-top:8px; padding:5px 6px; font-size:11px;
        border:1px solid #417a9b; border-radius:3px; cursor:pointer;
        background:rgba(102,192,244,.12); color:#8fd0f7; font-family:inherit; }
      .card .sellone:hover:not(:disabled) { background:rgba(102,192,244,.26); color:#fff; }
      .card .sellone:disabled { opacity:.4; cursor:not-allowed; }

      /* 出售区常驻底部 */
      .sellzone { position:sticky; bottom:-16px; z-index:5; margin-top:6px;
        padding:11px 0 16px; background:linear-gradient(to top,#1b2838 84%,rgba(27,40,56,0)); }
      .sellzone .hd2 { margin-top:0; border-bottom:none; padding-bottom:5px; }
      .sellzone .hint { font-size:11px; color:#8fd0f7; line-height:1.5; }
      .sellzone .row { margin-top:8px; }

      /* 日志 */
      .log { margin-top:12px; font-size:11.5px; line-height:1.65; max-height:180px;
        overflow-y:auto; background:#0d151e; border:1px solid #2a475e; border-radius:3px;
        padding:10px 11px; white-space:pre-wrap; word-break:break-word; color:#9fb0bd;
        font-family:"SFMono-Regular",Consolas,"Liberation Mono",monospace;
        box-shadow:inset 0 1px 5px rgba(0,0,0,.7); }

      /* 风控提示 */
      .warn { font-size:11px; color:#d8b25a; line-height:1.7; margin-top:11px;
        padding:9px 11px; background:rgba(216,178,90,.07);
        border-left:2px solid #d8b25a; border-radius:2px; }
      .hidden { display:none !important; }
    </style>
    <button class="fab" id="fab" title="批量出售面板" aria-label="打开批量出售面板"><svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true" style="pointer-events:none;display:block" fill="#1b2838"><path d="M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.253 0-2.265-1.014-2.265-2.265z"/></svg></button>
    <div class="panel" id="panel">
      <div class="hd">
        <div class="ttl"><span class="mark"></span><b>批量出售引擎</b><small id="ver"></small>
          <button class="upd" id="upd" title="检查 GitHub 最新版本">检查更新</button></div>
        <button class="x" id="x" aria-label="关闭">×</button>
      </div>
      <div class="body">
        <div class="status" id="status">检测登录态…</div>
        <div class="row"><button class="act" id="loginbtn">检测登录态…</button></div>
        <div class="updatebar hidden" id="updatebar"></div>

        <div class="hd2">库存来源</div>
        <label for="game">游戏</label>
        <select id="game">
          <option value="730_2">CS2</option>
          <option value="570_2">Dota 2</option>
          <option value="440_2">TF2</option>
          <option value="753_6">Steam 卡牌</option>
          <option value="custom">自定义 appid / contextid</option>
        </select>
        <div class="row hidden" id="customrow">
          <div><label for="appid">appid</label><input id="appid" type="number" value="730" min="1"></div>
          <div><label for="ctx">contextid</label><input id="ctx" type="number" value="2" min="1"></div>
        </div>
        <label for="catfilter">物品分类</label>
        <select id="catfilter" title="按类型筛选展示，不影响实际出售集合">
          <option value="all">全部物品</option>
          <option value="case">仅武器箱（Case / 容器）</option>
          <option value="notcase">排除武器箱</option>
        </select>
        <label class="chk" for="hideunsellable" title="仅影响展示，不影响实际出售集合">
          <input type="checkbox" id="hideunsellable" checked>
          <span>自动隐藏不可售物品（不可市场出售 / 不可交易）</span>
        </label>
        <label class="chk" for="hidepriceless" title="抓完底价后生效；仅影响展示，不影响实际出售集合">
          <input type="checkbox" id="hidepriceless" checked>
          <span>自动隐藏无底价物品（抓完底价后生效）</span>
        </label>
        <div class="row">
          <button class="act" id="inv">抓库存</button>
          <button class="act" id="price">抓底价</button>
        </div>

        <div class="hd2">定价策略</div>
        <div class="row">
          <div><label for="mode">定价模式</label>
            <select id="mode"><option value="undercut">跟随市场最低价</option><option value="fixed">固定到手价</option></select>
          </div>
          <div><label for="under" id="lblUnd">压价（0=按最低价）</label><input id="under" type="number" value="0" min="0"></div>
        </div>
        <div class="row hidden" id="fixedrow">
          <div><label for="fixedp">固定到手价（最小单位）</label><input id="fixedp" type="number" value="100" min="1"></div>
          <div><label for="minr">最低到手（最小单位）</label><input id="minr" type="number" value="0" min="0"></div>
        </div>
        <div class="row" id="minrow"><div><label for="minr2">最低到手（最小单位）</label><input id="minr2" type="number" value="0" min="0"></div><div></div></div>
        <div class="row"><button class="act" id="preview">预览定价</button></div>
        <div class="sum" id="sum" style="display:none"></div>

        <div id="pickarea" class="hidden">
          <div class="hd2">待售物品（同种已堆叠）</div>
          <div class="invbar"><span class="cnt">共 <b id="kindcnt">0</b> 种 / <b id="itemcnt">0</b> 件</span><span class="hide" id="hidetip"></span></div>
          <div class="grid" id="grid"></div>
        </div>

        <div class="sellzone">
          <div class="hd2">执行出售（不可逆，请核对预览）</div>
          <div class="hint">在上方每张卡片点「出售本种 ×N」，只上架该种物品。</div>
          <div class="row">
            <button class="act stop" id="stop" disabled>停止</button>
          </div>
        </div>

        <div class="log" id="log">就绪。请先确认上方登录态为「已登录」。</div>
        <div class="warn">定价说明：默认「跟随市场最低价」（压价 0），挂牌价 = 当前在售最低价；
          压价 1 则低 1 个最小单位、排最前最快成交。<br>
          安全提示：出售逐件串行上架、每件间隔 1.2–1.8 秒，不并发；
          底价请求同名去重、节流 600ms（429 自适应退避）、并发 3，连续 5 次 4xx/429 自动熔断。<br>
          隐藏开关只影响展示；无论开关如何，出售只提交「可售且有底价」的物品。</div>
      </div>
    </div>
  `;

  const $ = (id) => shadow.getElementById(id);
  const logEl = $('log');
  const REPO = 'azurer0xy/steam-inventory-manager';
  const RELEASES_URL = 'https://github.com/' + REPO + '/releases';
  let items = [];
  let stacks = [];               // 堆叠后的展示数据（每组含 items[] 与 count）
  let hiddenInfo = { total: 0, hidden: 0, reasons: {} }; // 引擎层过滤统计
  let pricesLoaded = false;      // 未抓底价前不隐藏「无市场价」，避免误导
  let selling = false;
  let busy = false;
  let statusOk = false;
  $('ver').textContent = 'v' + ((window.SteamSeller && window.SteamSeller.meta.version) || '1.0.0');

  function log(msg) {
    logEl.textContent += '\n' + String(msg);
    logEl.scrollTop = logEl.scrollHeight;
  }
  function clearLog() { logEl.textContent = ''; }

  // 同种物品堆叠：market_hash_name + 磨损 相同则合并为一组
  function buildStacks(arr) {
    const map = new Map();
    arr.forEach((it) => {
      const key = (it.name || '') + '\u0001' + (it.wear || '');
      let s = map.get(key);
      if (!s) {
        s = { key, name: it.name, wear: it.wear, icon_url: it.icon_url || '',
              icon_thumb: it.icon_thumb || '', items: [] };
        map.set(key, s);
      }
      if (!s.icon_url && it.icon_url) s.icon_url = it.icon_url;
      if (!s.icon_thumb && it.icon_thumb) s.icon_thumb = it.icon_thumb;
      s.items.push(it);
    });
    return Array.from(map.values());
  }

  // 有底价的、可出售的原始物品（展开所有堆叠）。
  // 隐藏开关只管「看」，不管「卖」：不可售物品即使被显示也绝不进入出售集合。
  function sellableItems() { return items.filter((i) => i.sellable !== false && i.lowest); }

  // 面板展示用物品：分类筛选 + 两个独立开关分别控制「不可售」「无底价」的隐藏。
  // 老数据可能没有 category 字段，按 other 处理。
  function shownItems() {
    let out = items;
    const cat = $('catfilter') ? $('catfilter').value : 'all';
    if (cat === 'case') out = out.filter((i) => i.category === 'case');
    else if (cat === 'notcase') out = out.filter((i) => (i.category || 'other') !== 'case');
    if ($('hideunsellable') && $('hideunsellable').checked) {
      out = out.filter((i) => i.sellable !== false);
    }
    if (pricesLoaded && $('hidepriceless') && $('hidepriceless').checked) {
      out = out.filter((i) => !!i.lowest);
    }
    return out;
  }

  // 图片懒加载：只在卡片滚入可视区域（含 200px 预取）时才设置真实 src。
  // 大库存场景下避免一次性发起几十个 CDN 图片请求造成卡顿。
  // 加载失败的图替换为占位符，不留破图。
  let imgObserver = null;
  function observeImages() {
    const gridEl = $('grid');
    const lazy = gridEl.querySelectorAll('img.lazyimg[data-src]');
    if (typeof IntersectionObserver === 'undefined') {
      lazy.forEach((im) => { im.src = im.dataset.src; delete im.dataset.src; });
      return;
    }
    if (!imgObserver) {
      imgObserver = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (!en.isIntersecting) return;
          const im = en.target;
          if (im.dataset.src) {
            im.src = im.dataset.src;
            delete im.dataset.src;
            im.addEventListener('error', () => {
              const ph = document.createElement('span');
              ph.className = 'ph';
              ph.textContent = '▦';
              im.replaceWith(ph);
            }, { once: true });
          }
          imgObserver.unobserve(im);
        });
      }, { root: gridEl, rootMargin: '200px 0px' });
    }
    lazy.forEach((im) => imgObserver.observe(im));
  }

  // 渲染堆叠网格（无多选，纯展示）
  function renderGrid() {
    const area = $('pickarea');
    const grid = $('grid');
    const shown = shownItems();
    const hiddenTotal = items.length - shown.length;
    $('hidetip').textContent = hiddenTotal ? `已自动隐藏 ${hiddenTotal} 件` : '';
    // 即使无物品也要清空旧卡片 DOM，避免售出后残留
    if (!shown.length) { grid.innerHTML = ''; area.classList.toggle('hidden', !items.length); return; }
    area.classList.remove('hidden');
    stacks = buildStacks(shown);
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code || 18;
    const total = shown.length;
    $('kindcnt').textContent = String(stacks.length);
    $('itemcnt').textContent = String(total);
    grid.innerHTML = stacks.map((s, idx) => {
      const priced = s.items.filter((i) => i.sellable !== false && i.lowest);
      const noPrice = priced.length === 0;
      // 真实 src 放到 data-src，由 IntersectionObserver 在进入视口时才加载；
      // 先塞 1x1 透明占位，避免一次性发起几十张图片请求把页面拖卡。
      const thumb = s.icon_thumb || s.icon_url;
      const img = thumb
        ? `<img class="lazyimg" data-src="${esc(thumb)}" ` +
          `src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" ` +
          `alt="" loading="lazy" decoding="async" width="96" height="96">`
        : `<span class="ph">▦</span>`;
      const wear = s.wear ? `<span class="wear">${esc(s.wear)}</span>` : '';
      const price = noPrice
        ? '<small>无市场价</small>'
        : `${esc(fmt(priced[0].lowest, cur))} <small>/ 件</small>`;
      const stackCount = priced.length || s.items.length;
      const stackTag = stackCount > 1 ? `<span class="stack">×${stackCount}</span>` : '';
      const oneLabel = noPrice ? '本种无底价' : ('出售本种' + (priced.length > 1 ? ' ×' + priced.length : ''));
      return `<div class="card${noPrice ? ' no-price' : ''}">
        <div class="wearbar"></div>
        ${stackTag}
        <div class="img">${img}</div>
        <div class="meta">
          ${wear}
          <div class="nm" title="${esc(s.name)}">${esc(s.name)}</div>
          <div class="pr">${price}</div>
          <button class="sellone" data-i="${idx}"${noPrice || busy || selling ? ' disabled' : ''}>${oneLabel}</button>
        </div>
      </div>`;
    }).join('');
    observeImages();
  }

  function refreshSell() {
    $('stop').disabled = !(busy || selling);
    $('inv').disabled = busy || selling;
    $('price').disabled = busy || selling;
    refreshCardButtons();
  }

  // 只更新卡片按钮状态，避免重建整张网格导致图片重新加载。
  function refreshCardButtons() {
    $('grid').querySelectorAll('.sellone').forEach((b) => {
      const s = stacks[Number(b.dataset.i)];
      const ok = s && s.items.some((i) => i.sellable !== false && i.lowest);
      b.disabled = !ok || busy || selling;
    });
  }

  // 折叠/展开
  $('fab').addEventListener('click', () => $('panel').classList.toggle('open'));
  $('x').addEventListener('click', () => $('panel').classList.remove('open'));
  $('game').addEventListener('change', () => $('customrow').classList.toggle('hidden', $('game').value !== 'custom'));
  $('catfilter').addEventListener('change', () => {
    renderGrid();
    const v = $('catfilter').value;
    log(v === 'case' ? '分类筛选：仅显示武器箱' : v === 'notcase' ? '分类筛选：已排除武器箱' : '分类筛选：全部物品');
  });
  $('hideunsellable').addEventListener('change', () => {
    renderGrid();
    log($('hideunsellable').checked ? '已开启隐藏不可售物品' : '已关闭隐藏（显示不可售物品）');
  });
  $('hidepriceless').addEventListener('change', () => {
    renderGrid();
    log($('hidepriceless').checked ? '已开启隐藏无底价物品' : '已关闭隐藏（显示无底价物品）');
  });

  // ---- 登录流程（v1.0.0 优化：浏览器已登录时免二次点击）----
  // 本页 window.g_steamID 缺失 ≠ 浏览器没登录（可能只是本页全局变量没渲染全）。
  // 用同源 /profiles/me/?xml=true 探测：已登录 302 到本人资料页返回 XML（含
  // steamID64），未登录 302 到 /login/ 返回 HTML。按 content-type 区分即可，
  // 开销极小；在其他标签登录后本页也能感知。
  let browserLoggedIn = false;
  let loginWatchTimer = null;
  function stopLoginWatch() {
    if (loginWatchTimer) { clearInterval(loginWatchTimer); loginWatchTimer = null; }
  }
  async function probeLogin() {
    try {
      const r = await fetch('https://steamcommunity.com/profiles/me/?xml=true', { credentials: 'same-origin' });
      const ct = ((r.headers && r.headers.get && r.headers.get('content-type')) || '').toLowerCase();
      if (ct.indexOf('xml') !== -1) return true;
      if (ct.indexOf('html') !== -1) return false;
      const txt = await r.text();
      return /<steamID64>/i.test(txt);
    } catch (e) { return false; }
  }

  function invUrlFor(appid, ctx) {
    return 'https://steamcommunity.com/my/inventory/#' + appid + '_' + ctx;
  }
  // 尽量新标签打开。注意 window.open 带 'noopener' 时按规范恒返回 null，
  // 不能用返回值判断成败 —— 只有抛异常才回退当前标签导航。
  function openUrl(url) {
    try { window.open(url, '_blank', 'noopener'); return true; } catch (e) { /* 拦截 */ }
    try { location.assign(url); return true; } catch (e) { /* 忽略 */ }
    return false;
  }
  // 非用户手势（定时器里）的 window.open 可能被弹窗拦截且不抛异常，
  // 这里不带 noopener 以便用返回值区分成败，成功后立刻断开 opener。
  function openUrlDetect(url) {
    try {
      const w = window.open(url, '_blank');
      if (w) { try { w.opener = null; } catch (e) { /* 忽略 */ } return true; }
      return false;
    } catch (e) { return false; }
  }

  // 登录后轮询探测：一旦发现会话就绪，自动打开库存页 —— 免去用户回来再点一次
  function startLoginWatch(appid, ctx) {
    stopLoginWatch();
    const started = Date.now();
    loginWatchTimer = setInterval(async () => {
      if (Date.now() - started > 180000) {
        stopLoginWatch();
        log('等待登录超时（3 分钟）。登录完成后点「打开库存页」按钮即可。');
        return;
      }
      if (await probeLogin()) {
        stopLoginWatch();
        browserLoggedIn = true;
        log('检测到 Steam 会话已就绪，自动打开库存页…');
        if (!openUrlDetect(invUrlFor(appid, ctx))) {
          log('浏览器拦截了自动开标签：点上方按钮即可打开库存页');
          $('loginbtn').textContent = '✓ 已登录：打开库存页';
        }
      }
    }, 2500);
  }

  $('loginbtn').addEventListener('click', async () => {
    // 始终优先新标签打开绝对 URL —— 与用户自己打开 Steam 的路径完全一致。
    // 之前在当前标签用 location.assign 整页导航，会让沉重的 Steam 应用在同一
    // 页面上下文里重新初始化（登录页/库存页本身很重），表现就是「很卡」。
    const [appid, ctx] = gamePair();
    const invUrl = invUrlFor(appid, ctx);
    let st = null;
    try { st = await window.SteamSeller.status(); } catch (e) { /* 未就绪按未登录处理 */ }
    // 本页全局变量齐备（含熔断恢复）→ 直接开库存
    if (st && st.logged_in && st.sessionid && !st.circuit_open) {
      log(`新标签打开库存 ${appid}/${ctx}…`);
      openUrl(invUrl);
      return;
    }
    stopLoginWatch();
    log('本页登录态读取不全，正在探测浏览器登录态…');
    $('loginbtn').textContent = '探测登录态…';
    if (await probeLogin()) {
      // 浏览器早已登录（此前多被误判成未登录）：一次点击直达库存，不再绕登录页
      browserLoggedIn = true;
      log('浏览器已有 Steam 登录态，直接打开库存页（无需再登录）');
      $('loginbtn').textContent = '打开所选游戏的库存页';
      openUrl(invUrl);
      return;
    }
    const loginUrl = 'https://steamcommunity.com/login/home/?goto=' + encodeURIComponent(invUrl);
    log('新标签打开 Steam 登录页（登录后自动回库存并自动开库存页，无需再点第二次）…');
    openUrl(loginUrl);
    $('loginbtn').textContent = '等待登录中…';
    startLoginWatch(appid, ctx);
  });
  $('mode').addEventListener('change', () => {
    const fixed = $('mode').value === 'fixed';
    $('fixedrow').classList.toggle('hidden', !fixed);
    $('minrow').classList.toggle('hidden', fixed);
    $('lblUnd').textContent = fixed ? '压价（不适用）' : '压价（0=按最低价）';
    $('under').disabled = fixed;
  });

  function apiReady() {
    if (!window.SteamSeller) { log('引擎未就绪：请刷新 steamcommunity.com 页面'); return false; }
    return true;
  }


  // ---- 检查更新（GitHub API；面板运行于 MAIN world，可跨域 GET，无需后端） ----
  // "v1.0.0" / "1.0.0" -> [1,0,0]；无法解析返回 null
  function parseVer(v) {
    const m = String(v == null ? '' : v).match(/v?(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }
  // a > b 返回 1，a == b 返回 0，a < b 返回 -1
  function cmpVer(a, b) {
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
    }
    return 0;
  }

  // 带 8 秒超时的简单 GET（无自定义头，避免 CORS 预检）；返回 Response
  function getWithTimeout(url, ms) {
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal, cache: 'no-store' } : { cache: 'no-store' })
      .finally(() => { if (timer) clearTimeout(timer); });
  }

  async function checkUpdate() {
    const bar = $('updatebar');
    const cur = parseVer((window.SteamSeller && window.SteamSeller.meta.version) || '1.0.0') || [0, 0, 0];
    const ts = Date.now();
    // 先试 releases/latest（有 html_url 更好），失败回退 tags（仓库可能未发 release）
    let data;
    try {
      try {
        const r = await getWithTimeout(
          `https://api.github.com/repos/azurer0xy/steam-inventory-manager/releases/latest?t=${ts}`, 8000);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        data = await r.json();
      } catch (e1) {
        const r = await getWithTimeout(
          `https://api.github.com/repos/azurer0xy/steam-inventory-manager/tags?per_page=1&t=${ts}`, 8000);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const tags = await r.json();
        if (!Array.isArray(tags) || !tags.length) throw new Error('无版本标签');
        data = tags[0];
      }
      const tag = String(data.tag_name || data.name || '');
      const latest = parseVer(tag);
      if (!latest) throw new Error('无法解析版本号：' + tag);
      const link = String(data.html_url ||
        'https://github.com/azurer0xy/steam-inventory-manager/releases');
      const cmp = cmpVer(latest, cur);
      if (cmp > 0) {
        bar.className = 'updatebar new';
        bar.innerHTML = `发现新版本 <b>${esc(tag)}</b>（当前 v${esc(cur.join('.'))}） · ` +
          `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">查看更新 →</a>`;
        log(`检查更新：发现新版本 ${tag}`);
      } else {
        bar.className = 'updatebar';
        bar.innerHTML = `已是最新版本 <b>v${esc(cur.join('.'))}</b>`;
        log('检查更新：已是最新版本');
      }
    } catch (e) {
      bar.className = 'updatebar bad';
      bar.innerHTML = `检查失败：${esc(String(e && e.message || e))} · ` +
        `<a href="https://github.com/azurer0xy/steam-inventory-manager/releases" ` +
        `target="_blank" rel="noopener noreferrer">手动查看</a>`;
      log('检查更新失败：' + e);
    } finally {
      $('upd').disabled = false;
    }
  }

  $('upd').addEventListener('click', async () => {
    $('updatebar').classList.remove('hidden');
    $('updatebar').className = 'updatebar';
    $('updatebar').textContent = '正在检查更新…';
    $('upd').disabled = true;
    await checkUpdate();
  });

  // 登录态
  async function checkStatus() {
    if (!apiReady()) return;
    const st = $('status');
    try {
      const d = await window.SteamSeller.status();
      const m = window.SteamSeller.meta;
      statusOk = !!(d.logged_in && d.sessionid && !d.circuit_open);
      if (statusOk) {
        st.className = 'status ok';
        const acct = d.account || {};
        const nm = acct.name || 'Steam 玩家';
        const initial = esc(String(nm).charAt(0).toUpperCase() || 'S');
        const avatar = acct.avatar;
        // 钱包余额（engine.status().balance，最小单位）。null=读不到，不显示。
        const balText = d.balance != null ? ` · 余额 ${esc(fmt(d.balance, m.currency_code))}` : '';
        st.innerHTML =
          `<div class="acct">` +
            (avatar
              ? `<img class="ava" id="ava" src="${esc(avatar)}" alt="">` +
                `<span class="ava-fb" id="avafb">${initial}</span>`
              : `<span class="ava-fb" style="display:flex">${initial}</span>`) +
            `<div class="who"><div class="nm" title="${esc(nm)}">${esc(nm)}</div>` +
              `<div class="sub">已登录 · ${esc(d.currency || m.currency_name)}${balText}</div></div>` +
          `</div>` +
          `steamid ${esc(d.steamid)} · 会话正常<br>` +
          `手续费 ${(m.fee_percent * 100).toFixed(0)}% + 发行商 ${(m.publisher_fee * 100).toFixed(0)}% · ` +
          `${m.use_round ? 'round' : 'floor'} 规则`;
        // 头像加载失败 -> 显示首字母占位（用 JS 绑定，避免 inline 事件在 CSP 下失效）
        if (avatar) {
          const img = $('ava');
          const fb = $('avafb');
          if (img && fb) img.addEventListener('error', () => {
            img.style.display = 'none';
            fb.style.display = 'flex';
          });
        }
      } else {
        st.className = 'status bad';
        st.textContent = d.circuit_open ? '已熔断：连续错误过多，请刷新页面后重试'
          : (!d.logged_in ? '未登录：请先在当前页面登录 Steam'
            : '缺少 sessionid：刷新 Steam 页面后重试（禁止空 sessionid 提交）');
        // 本页状态不全时探测一次浏览器登录态：浏览器早已登录就直接引导开库存，
        // 不再让用户去走一遍登录页
        probeLogin().then((ok) => {
          if (!ok || selling || busy) return;
          browserLoggedIn = true;
          st.className = 'status';
          st.innerHTML = `浏览器已有 Steam 登录态（本页全局变量缺失），<br>点下方按钮可直接打开库存页。`;
          $('loginbtn').textContent = '打开所选游戏的库存页';
          refreshSell();
        });
      }
    } catch (e) { statusOk = false; st.className = 'status bad'; st.textContent = '状态读取失败：' + e; }
    $('loginbtn').textContent = statusOk ? '打开所选游戏的库存页'
      : (browserLoggedIn ? '打开所选游戏的库存页' : '去 Steam 登录');
    refreshSell();
  }

  function gamePair() {
    const v = $('game').value;
    return v === 'custom' ? [String(Number($('appid').value) || 730), String(Number($('ctx').value) || 2)]
                          : GAMES[v] || GAMES['730_2'];
  }

  // 抓库存
  $('inv').addEventListener('click', async () => {
    if (!apiReady() || busy || selling) return;
    const [appid, ctx] = gamePair();
    busy = true; refreshSell();
    window.SteamSeller.reset();
    items = [];
    hiddenInfo = { total: 0, hidden: 0, reasons: {} };
    pricesLoaded = false;
    log(`抓取库存 ${appid}/${ctx}…（自动翻页，自动隐藏不可售物品）`);
    try {
      items = await window.SteamSeller.loadInventory(appid, ctx, (n) => {
        if (n % 100 === 0) log(`已读取 ${n} 件…`);
      }, { includeUnsellable: true });
      hiddenInfo = items.hidden || hiddenInfo;
      const sellableCount = items.filter((i) => i.sellable !== false).length;
      log(`抓到 ${sellableCount} 件可售物品（库存共 ${items.length} 件）`);
      if (hiddenInfo.hidden) {
        const reasons = Object.keys(hiddenInfo.reasons || {})
          .map((k) => `${k} ${hiddenInfo.reasons[k]}`).join('、');
        log(`已自动隐藏 ${hiddenInfo.hidden} 件不可售物品（${reasons}）`);
      }
      if (hiddenInfo.coolDownDays > 0) {
        log(`提示：物品带有令牌重置后的历史冷却标记（${hiddenInfo.coolDownDays} 天），已按 SEE 规则视为可上架，不阻挡出售`);
      }
    } catch (e) { log('库存失败：' + e); }
    busy = false; renderGrid(); refreshSell();
  });

  // 抓底价
  $('price').addEventListener('click', async () => {
    if (!apiReady() || busy || selling) return;
    if (!items.length) { log('请先抓库存'); return; }
    busy = true; refreshSell();
    const targets = items.filter((i) => i.sellable !== false);
    log(`抓取 ${targets.length} 件底价…（同名去重 / 节流 600ms / 并发 3，可点停止中止）`);
    let last = 0;
    try {
      // 仅对可售物品请求底价；不可售物品保留在 items 中供面板按开关显示，但绝不提交。
      // fetchPrices 原地修改对象，targets 与 items 共享同一引用，无需重新赋值。
      await window.SteamSeller.fetchPrices(targets, 3, (done, total) => {
        const now = Date.now();
        if (done === total || now - last > 1500) { last = now; log(`底价进度 ${done}/${total}`); }
      });
      pricesLoaded = true;
      const priced = targets.filter((i) => i.lowest).length;
      log(`底价完成：${priced}/${targets.length} 件有市场价`);
      if ($('hidepriceless').checked && priced < targets.length) {
        log(`已自动隐藏 ${targets.length - priced} 件无市场价物品`);
      }
    } catch (e) { log('底价失败：' + e); }
    busy = false; renderGrid(); refreshSell();
  });

  function opts() {
    const fixed = $('mode').value === 'fixed';
    return {
      priceMode: fixed ? 'fixed' : 'undercut',
      undercut: Number($('under').value) || 0,
      fixedPrice: Number($('fixedp').value) || 0,
      minReceived: Number(fixed ? $('minr').value : $('minr2').value) || 0,
    };
  }

  // 预览（动态内容统一 HTML 转义，避免物品名注入）
  $('preview').addEventListener('click', () => {
    if (!apiReady()) return;
    if (!items.length) { log('请先抓库存和底价'); return; }
    const chosen = sellableItems();
    if (!chosen.length) { log('暂无有市场价的物品，请先抓底价'); return; }
    const plans = window.SteamSeller.plan(chosen, opts());
    const cur = (window.SteamSeller.meta || {}).currency_code || 18;
    const ok = plans.filter((p) => p.ok);
    const bad = plans.filter((p) => !p.ok);
    const recv = ok.reduce((s, p) => s + p.received * p.amount, 0);
    const sum = $('sum');
    sum.style.display = 'block';
    sum.innerHTML = `<b>预览：${ok.length} 件可上架 / ${bad.length} 件跳过</b><br>` +
      `预计到手 ${esc(fmt(recv, cur))} · 买家挂牌 ${esc(fmt(ok.reduce((s,p)=>s+p.listing*p.amount,0), cur))}` +
      ok.slice(0, 6).map((p) => `<br>· ${esc(p.name)} ×${esc(p.amount)} 到手 ${esc(fmt(p.received, cur))}`).join('') +
      (ok.length > 6 ? `<br>… 另 ${ok.length - 6} 件` : '');
    log(`预览完成：${ok.length} 可上架 / ${bad.length} 跳过（未提交）`);
  });

  // 出售执行体：所有出售均由卡片「出售本种」触发，共用引擎调用与进度/移除逻辑。
  async function runSell(chosen, label) {
    if (!apiReady() || selling || !statusOk || !chosen.length) return;
    if (!confirm(`即将逐件串行上架${label} ${chosen.length} 件物品（每件间隔 1.2-1.8 秒），不可逆。确认继续？`)) return;
    window.SteamSeller.reset();
    selling = true; refreshSell(); refreshCardButtons();
    clearLog();
    log(`开始批量出售${label} ${chosen.length} 件（串行，非并发）…`);
    let removed = false;
    try {
      const o = opts();
      o.onProgress = (d, t, rec) => log(`${d}/${t} ${rec.name || ''} ` +
        (rec.ok ? '成功' : '失败：' + (rec.error || '')));
      const rep = await window.SteamSeller.sell(chosen, o);
      log(`完成：成功 ${rep.success} / 失败 ${rep.failed} / 跳过 ${rep.skipped}` +
        (rep.aborted ? '（已中止）' : ''));
      // 出售成功的物品从列表移除，避免重复上架
      const okIds = new Set(rep.results.filter((r) => r.ok).map((r) => String(r.assetid)));
      if (okIds.size) { items = items.filter((it) => !okIds.has(String(it.assetid))); removed = true; }
    } catch (e) { log('出售异常：' + e); }
    selling = false; refreshSell();
    if (removed) renderGrid(); else refreshCardButtons();
  }

  // 单种出售：只上架该卡片对应的同种物品（同名+同磨损），其余种类不动。
  $('grid').addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('.sellone') : null;
    if (!btn || btn.disabled) return;
    if (!apiReady() || selling || busy || !statusOk) return;
    const stack = stacks[Number(btn.dataset.i)];
    if (!stack) return;
    const chosen = stack.items.filter((i) => i.sellable !== false && i.lowest);
    if (!chosen.length) { log('本种暂无有底价的可售物品'); return; }
    runSell(chosen, `「${stack.name}」`);
  });

  // 停止：出售中中断出售，抓价中中断抓价
  $('stop').addEventListener('click', () => {
    if (window.SteamSeller) { window.SteamSeller.stop(); log('已发送停止请求…'); }
  });

  checkStatus();
})();
