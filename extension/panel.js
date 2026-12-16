/* =============================================================================
 * panel.js —— 页面内浮动面板（运行于 steamcommunity.com 的 MAIN world）
 *
 * 直接调用同源注入的 window.SteamSeller。UI 用 Shadow DOM 隔离，避免与
 * Steam 页面样式互相污染。不依赖任何 chrome.* API，也不需要后台通信。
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
  const host = document.createElement('div');
  host.id = '__sbs_host__';
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host { all: initial; font-family: Arial, Helvetica, "Microsoft YaHei", sans-serif; }
      * { box-sizing: border-box; }
      /* Steam 蓝色滚动条 */
      ::-webkit-scrollbar { width: 8px; height: 8px; }
      ::-webkit-scrollbar-track { background: #16202d; }
      ::-webkit-scrollbar-thumb { background: #3d6a8a; border: 1px solid #16202d; }
      ::-webkit-scrollbar-thumb:hover { background: #66c0f4; }
      /* 悬浮球：Steam 圆形图标质感 */
      .fab {
        position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;
        width: 56px; height: 56px; border-radius: 50%; cursor: pointer;
        border: 2px solid #66c0f4;
        background: radial-gradient(circle at 34% 28%, #4b7a9e, #1b2838 72%);
        color: #fff; font-size: 24px; font-weight: 700;
        text-shadow: 0 1px 2px rgba(0,0,0,.6);
        box-shadow: 0 3px 14px rgba(0,0,0,.7), inset 0 1px 2px rgba(255,255,255,.25);
        transition: transform .12s, box-shadow .12s;
      }
      .fab:hover { transform: translateY(-2px);
        box-shadow: 0 5px 20px rgba(102,192,244,.35), inset 0 1px 2px rgba(255,255,255,.3); }
      /* 面板：Steam 客户端深色硬朗质感 */
      .panel {
        position: fixed; right: 20px; bottom: 88px; z-index: 2147483647;
        width: 400px; max-width: calc(100vw - 32px); max-height: 82vh;
        display: none; flex-direction: column;
        background: #16202d; color: #c7d5e0;
        border: 1px solid #3d6a8a; border-radius: 3px;
        box-shadow: 0 0 0 1px #0a0f16, 0 14px 50px rgba(0,0,0,.85);
        font-size: 12px;
      }
      .panel.open { display: flex; }
      /* 头部：Steam 顶栏渐变 */
      .hd { display:flex; align-items:center; justify-content:space-between;
        padding:11px 13px;
        background: linear-gradient(to right, #171a21, #1b2838 55%, #24384d);
        border-bottom: 1px solid #000;
        box-shadow: inset 0 -1px 0 rgba(102,192,244,.25); }
      .hd b { color:#fff; font-size:14px; font-weight:400; letter-spacing:.4px; }
      .hd .mark { display:inline-block; width:8px; height:8px; border-radius:50%;
        background:#66c0f4; box-shadow:0 0 8px #66c0f4; margin-right:8px; vertical-align:1px; }
      .hd small { color:#66c0f4; font-size:10px; margin-left:8px; font-weight:400; }
      .hd .x { background:none;border:none;color:#8f98a0;font-size:22px;cursor:pointer;line-height:1; }
      .hd .x:hover { color:#fff; }
      .body { padding:13px 14px 14px; overflow-y:auto; }
      /* 分区标题：Steam section header */
      .hd2 { font-size:11px; color:#66c0f4; margin:15px 0 3px; font-weight:700;
        text-transform:uppercase; letter-spacing:.6px; padding-bottom:5px;
        border-bottom:1px solid #2a475e; }
      .hd2:first-child { margin-top:2px; }
      /* 状态卡：Steam alert 风格 */
      .status { font-size:11.5px; padding:9px 11px; border-radius:2px; margin-bottom:12px;
        background:#1b2838; border:1px solid #2a475e; border-left:3px solid #417a9b;
        line-height:1.6; }
      .status.ok { border-left-color:#8ab017; }
      .status.bad { border-left-color:#a4362f; color:#f0a9a4; }
      label { display:block; font-size:10.5px; color:#8f98a0; margin:10px 0 5px;
        text-transform:uppercase; letter-spacing:.4px; }
      select, input { width:100%; padding:8px 9px; border-radius:2px;
        background:#0d1620; color:#c7d5e0; border:1px solid #2a475e; font-size:12px;
        font-family:inherit; box-shadow:inset 0 1px 3px rgba(0,0,0,.55); }
      select:focus, input:focus { outline:none; border-color:#66c0f4; }
      .row { display:flex; gap:8px; margin-top:10px; }
      .row > * { flex:1; min-width:0; }
      /* Steam 渐变按钮 */
      button.act { padding:9px 11px; border:none; border-radius:2px; cursor:pointer;
        background:linear-gradient(to bottom, #67c1f5 5%, #417a9b 95%);
        color:#fff; font-size:12px; font-weight:700; font-family:inherit;
        text-shadow:0 1px 1px rgba(0,0,0,.45);
        box-shadow:inset 0 1px 0 rgba(255,255,255,.28), 0 1px 2px rgba(0,0,0,.45);
        transition:filter .12s; }
      button.act:hover:not(:disabled) { filter:brightness(1.15); }
      button.act:active:not(:disabled) { filter:brightness(.88);
        box-shadow:inset 0 2px 5px rgba(0,0,0,.5); }
      button.act:disabled { opacity:.4; cursor:not-allowed; filter:grayscale(.4); }
      /* 出售按钮：Steam 绿色购买按钮 */
      button.sell { background:linear-gradient(to bottom, #a4d007 5%, #66900a 95%);
        color:#1b2805; text-shadow:0 1px 0 rgba(255,255,255,.3); }
      button.sell:hover:not(:disabled) { background:linear-gradient(to bottom, #b6e508 5%, #74a00b 95%); }
      /* 停止按钮：Steam 灰色按钮 */
      button.stop { background:linear-gradient(to bottom, #7d848c 5%, #4a5158 95%); }
      /* 预览汇总卡 */
      .sum { font-size:11.5px; margin-top:11px; padding:10px 11px; border-radius:2px;
        background:#1b2838; border:1px solid #2a475e; line-height:1.65;
        box-shadow:inset 0 1px 3px rgba(0,0,0,.35); }
      /* 日志：Steam 终端框 */
      .log { margin-top:11px; font-size:11px; line-height:1.6; max-height:190px;
        overflow-y:auto; background:#0a1017; border:1px solid #2a475e; border-radius:2px;
        padding:9px 10px; white-space:pre-wrap; word-break:break-word; color:#8f98a0;
        font-family:Consolas, "Courier New", monospace;
        box-shadow:inset 0 1px 5px rgba(0,0,0,.7); }
      /* 风控提示：Steam 黄色警示 */
      .warn { font-size:10.5px; color:#d8b25a; line-height:1.6; margin-top:10px;
        padding:8px 10px; background:rgba(216,178,90,.07);
        border-left:2px solid #d8b25a; border-radius:2px; }
      /* 物品卡片网格（借鉴 CS2 库存 App 风格） */
      .sellbar { display:flex; align-items:center; justify-content:space-between;
        margin:8px 0 2px; }
      .sellbar .selinfo { font-size:11px; color:#8f98a0; }
      .sellbar .selinfo b { color:#66c0f4; }
      .sellbar .tools { display:flex; gap:5px; }
      .sellbar .tools button { padding:4px 8px; border:1px solid #3d6a8a;
        border-radius:2px; background:#1b2838; color:#c7d5e0; font-size:10.5px;
        cursor:pointer; font-family:inherit; }
      .sellbar .tools button:hover { background:#2a475e; color:#fff; }
      .grid { display:grid; grid-template-columns:repeat(2,1fr); gap:7px;
        margin-top:7px; max-height:270px; overflow-y:auto; padding-right:2px; }
      .card { position:relative; background:#1b2838; border:1px solid #2a475e;
        border-radius:3px; overflow:hidden; cursor:pointer;
        transition:border-color .12s, box-shadow .12s; }
      .card:hover { border-color:#4d7a9e; }
      .card.sel { border-color:#66c0f4;
        box-shadow:0 0 0 1px #66c0f4, 0 0 12px rgba(102,192,244,.3); }
      .card .wearbar { height:3px; background:linear-gradient(to right,#5cb85c,#d8b25a,#c0392b); }
      .card .aid { position:absolute; top:5px; left:6px; font-size:8.5px;
        color:#7d8b97; font-family:Consolas,monospace; z-index:2;
        text-shadow:0 1px 2px #000; max-width:70%; overflow:hidden;
        white-space:nowrap; text-overflow:ellipsis; }
      .card .chk { position:absolute; top:4px; right:5px; width:15px; height:15px;
        border-radius:2px; border:1px solid #6b7c89; background:rgba(13,22,32,.75);
        z-index:2; font-size:11px; line-height:13px; text-align:center; color:transparent; }
      .card.sel .chk { background:#66c0f4; border-color:#66c0f4; color:#0d1620; }
      .card .img { height:74px; background:radial-gradient(circle at 50% 40%,#3a4450,#20262e);
        display:flex; align-items:center; justify-content:center; overflow:hidden; }
      .card .img img { max-width:92%; max-height:92%; object-fit:contain; }
      .card .ph { color:#5a6875; font-size:22px; }
      .card .wear { display:inline-block; margin:5px 5px 0; padding:1px 5px;
        font-size:9px; border-radius:2px; background:#3a4b3f; color:#b6d7b8; }
      .card .nm { font-size:10.5px; color:#c7d5e0; padding:4px 6px 1px;
        line-height:1.3; height:30px; overflow:hidden; }
      .card .pr { font-size:12.5px; color:#e59b3c; font-weight:700;
        padding:1px 6px 6px; }
      .card.disabled { opacity:.45; cursor:not-allowed; }
      /* 出售按钮区常驻底部：滚动卡片列表时始终可一键出售 */
      .sellzone { position:sticky; bottom:-14px; z-index:5; margin-top:4px;
        padding:9px 0 14px; background:linear-gradient(to top,#16202d 82%,rgba(22,32,45,0));
        border-top:1px solid #2a475e; }
      .sellzone .hd2 { margin-top:0; border-bottom:none; padding-bottom:3px; }
      .hidden { display:none !important; }
    </style>
    <button class="fab" id="fab" title="批量出售面板" aria-label="打开批量出售面板">S</button>
    <div class="panel" id="panel">
      <div class="hd"><div><span class="mark"></span><b>批量出售引擎</b><small id="ver"></small></div><button class="x" id="x" aria-label="关闭">×</button></div>
      <div class="body">
        <div class="status" id="status">检测登录态…</div>
        <div class="hd2">库存来源</div>
        <label>游戏</label>
        <select id="game">
          <option value="730_2">CS2</option>
          <option value="570_2">Dota 2</option>
          <option value="440_2">TF2</option>
          <option value="753_6">Steam 卡牌</option>
          <option value="custom">自定义 appid / contextid</option>
        </select>
        <div class="row hidden" id="customrow">
          <div><label>appid</label><input id="appid" type="number" value="730" min="1"></div>
          <div><label>contextid</label><input id="ctx" type="number" value="2" min="1"></div>
        </div>
        <div class="row">
          <button class="act" id="inv">抓库存</button>
          <button class="act" id="price">抓底价</button>
        </div>
        <div class="hd2">定价策略</div>
        <div class="row">
          <div><label>定价模式</label>
            <select id="mode"><option value="undercut">按底价压价</option><option value="fixed">固定到手价</option></select>
          </div>
          <div><label id="lblUnd">压价(最小单位)</label><input id="under" type="number" value="1" min="0"></div>
        </div>
        <div class="row hidden" id="fixedrow">
          <div><label>固定到手价(最小单位)</label><input id="fixedp" type="number" value="100" min="1"></div>
          <div><label>最低到手(最小单位)</label><input id="minr" type="number" value="0" min="0"></div>
        </div>
        <div class="row" id="minrow"><div><label>最低到手(最小单位)</label><input id="minr2" type="number" value="0" min="0"></div><div></div></div>
        <div class="row"><button class="act" id="preview">预览定价</button></div>
        <div class="sum" id="sum" style="display:none"></div>
        <div id="pickarea" class="hidden">
          <div class="hd2">选择出售物品（点击卡片多选）</div>
          <div class="sellbar">
            <span class="selinfo">已选 <b id="selcount">0</b> 件</span>
            <span class="tools">
              <button id="selall" type="button">全选</button>
              <button id="selnone" type="button">清空</button>
            </span>
          </div>
          <div class="grid" id="grid"></div>
        </div>
        <div class="sellzone">
          <div class="hd2">执行出售（已选 <span id="selsummary">0</span> 件 · 不可逆，请核对预览）</div>
          <div class="row">
            <button class="act sell" id="sell" disabled>▶ 一键出售选中</button>
            <button class="act stop" id="stop" disabled>■ 停止</button>
          </div>
        </div>
        <div class="log" id="log">就绪。请先确认上方登录态为「已登录」。</div>
        <div class="warn">风控提示（参考 Steam Economy Enhancer）：底价请求全局节流 800ms、并发 2，
          连续 5 次 4xx/429 自动熔断；出售串行并带 1.2–1.8s 随机间隔。</div>
      </div>
    </div>
  `;

  const $ = (id) => shadow.getElementById(id);
  const logEl = $('log');
  let items = [];
  let selected = new Set();          // 被选中的物品索引（一键出售只处理这些）
  let selling = false;
  let busy = false;
  let statusOk = false;
  $('ver').textContent = 'v' + ((window.SteamSeller && window.SteamSeller.meta.version) || '1.3.0');

  function log(msg) {
    logEl.textContent += '\n' + String(msg);
    logEl.scrollTop = logEl.scrollHeight;
  }
  function clearLog() { logEl.textContent = ''; }

  // 当前选中的物品数组
  function selectedItems() { return items.filter((_, i) => selected.has(i)); }

  // 同步两处选中计数显示
  function updateSelCount() {
    $('selcount').textContent = String(selected.size);
    if ($('selsummary')) $('selsummary').textContent = String(selected.size);
  }

  // 渲染物品卡片网格（借鉴 CS2 库存 App：磨损条 + 图标 + 磨损标签 + 名称 + 橙色价格）
  function renderGrid() {
    const area = $('pickarea');
    const grid = $('grid');
    if (!items.length) { area.classList.add('hidden'); return; }
    area.classList.remove('hidden');
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code || 18;
    grid.innerHTML = items.map((it, i) => {
      const sel = selected.has(i);
      const noPrice = !it.lowest;
      const img = it.icon_url
        ? `<img src="${esc(it.icon_url)}" alt="" loading="lazy">`
        : `<span class="ph">▦</span>`;
      const wear = it.wear ? `<span class="wear">${esc(it.wear)}</span>` : '';
      const price = noPrice ? '<span style="color:#8f98a0;font-size:10px">无市场价</span>'
                            : esc(fmt(it.lowest, cur));
      return `<div class="card${sel ? ' sel' : ''}${noPrice ? ' disabled' : ''}" data-i="${i}" role="checkbox" aria-checked="${sel}">
        <div class="wearbar"></div>
        <span class="aid">${esc(String(it.assetid).slice(0, 16))}</span>
        <span class="chk">✓</span>
        <div class="img">${img}</div>
        ${wear}
        <div class="nm" title="${esc(it.name)}">${esc(it.name)}</div>
        <div class="pr">${price}</div>
      </div>`;
    }).join('');
    updateSelCount();
    grid.querySelectorAll('.card').forEach((card) => {
      card.addEventListener('click', () => {
        const i = Number(card.getAttribute('data-i'));
        const it = items[i];
        if (!it || !it.lowest) { log('「' + (it ? it.name : '') + '」无市场价，无法定价出售'); return; }
        if (selected.has(i)) selected.delete(i); else selected.add(i);
        card.classList.toggle('sel', selected.has(i));
        card.setAttribute('aria-checked', selected.has(i) ? 'true' : 'false');
        updateSelCount();
        refreshSell();
      });
    });
  }

  function refreshSell() {
    const chosen = selectedItems().filter((i) => i.lowest).length;
    $('sell').disabled = !(statusOk && chosen > 0 && !busy && !selling);
    $('stop').disabled = !(busy || selling);
    $('inv').disabled = busy || selling;
    $('price').disabled = busy || selling;
  }

  // 折叠/展开
  $('fab').addEventListener('click', () => $('panel').classList.toggle('open'));
  $('x').addEventListener('click', () => $('panel').classList.remove('open'));
  $('game').addEventListener('change', () => $('customrow').classList.toggle('hidden', $('game').value !== 'custom'));
  // 全选 / 清空（只针对有底价的物品）
  $('selall').addEventListener('click', () => {
    items.forEach((it, i) => { if (it.lowest) selected.add(i); });
    renderGrid(); refreshSell();
  });
  $('selnone').addEventListener('click', () => {
    selected.clear(); renderGrid(); refreshSell();
  });
  $('mode').addEventListener('change', () => {
    const fixed = $('mode').value === 'fixed';
    $('fixedrow').classList.toggle('hidden', !fixed);
    $('minrow').classList.toggle('hidden', fixed);
    $('lblUnd').textContent = fixed ? '压价(不适用)' : '压价(最小单位)';
    $('under').disabled = fixed;
  });

  function apiReady() {
    if (!window.SteamSeller) { log('引擎未就绪：请刷新 steamcommunity.com 页面'); return false; }
    return true;
  }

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
        st.innerHTML = `✅ 已登录 · ${esc(d.currency || m.currency_name)}<br>` +
          `steamid ${esc(d.steamid)} · session 正常<br>` +
          `手续费 ${(m.fee_percent * 100).toFixed(0)}% + 发行商 ${(m.publisher_fee * 100).toFixed(0)}% · ` +
          `${m.use_round ? 'round' : 'floor'} 规则`;
      } else {
        st.className = 'status bad';
        st.textContent = d.circuit_open ? '⛔ 已熔断：连续错误过多，请刷新页面后重试'
          : (!d.logged_in ? '⚠️ 未登录：请先在当前页面登录 Steam'
            : '⚠️ 缺少 sessionid：刷新 Steam 页面后重试（禁止空 sessionid 提交）');
      }
    } catch (e) { statusOk = false; st.className = 'status bad'; st.textContent = '状态读取失败：' + e; }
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
    selected.clear();
    log(`抓取库存 ${appid}/${ctx}…（自动翻页）`);
    try {
      items = await window.SteamSeller.loadInventory(appid, ctx, (n) => {
        if (n % 100 === 0) log(`已读取 ${n} 件…`);
      });
      log(`抓到 ${items.length} 件可售物品`);
    } catch (e) { log('库存失败：' + e); }
    busy = false; renderGrid(); refreshSell();
  });

  // 抓底价
  $('price').addEventListener('click', async () => {
    if (!apiReady() || busy || selling) return;
    if (!items.length) { log('请先抓库存'); return; }
    busy = true; refreshSell();
    log(`抓取 ${items.length} 件底价…（节流 800ms / 并发 2，可点停止中止）`);
    let last = 0;
    try {
      items = await window.SteamSeller.fetchPrices(items, 2, (done, total) => {
        const now = Date.now();
        if (done === total || now - last > 1500) { last = now; log(`底价进度 ${done}/${total}`); }
      });
      const priced = items.filter((i) => i.lowest).length;
      log(`底价完成：${priced}/${items.length} 件有市场价`);
      // 抓完底价默认全选所有有价物品（用户可在卡片网格里点选/取消）
      selected.clear();
      items.forEach((it, i) => { if (it.lowest) selected.add(i); });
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
    const chosen = selectedItems().filter((i) => i.lowest);
    if (!chosen.length) { log('请先在卡片网格里选中至少一件有市场价的物品'); return; }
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

  // 批量出售
  $('sell').addEventListener('click', async () => {
    if (!apiReady() || selling || !statusOk) return;
    if (!items.length) { log('请先抓库存和底价'); return; }
    const chosen = selectedItems().filter((i) => i.lowest);
    if (!chosen.length) { log('请先在卡片网格里选中至少一件有市场价的物品'); return; }
    if (!confirm('即将真实上架选中的 ' + chosen.length + ' 件物品，不可逆。确认继续？')) return;
    window.SteamSeller.reset();
    selling = true; refreshSell();
    clearLog();
    log(`开始批量出售 ${chosen.length} 件…`);
    try {
      const o = opts();
      o.onProgress = (d, t, rec) => log(`${d}/${t} ${rec.name || ''} ` +
        (rec.ok ? '✅成功' : '❌ ' + (rec.error || '')));
      const rep = await window.SteamSeller.sell(chosen, o);
      log(`完成：成功 ${rep.success} / 失败 ${rep.failed} / 跳过 ${rep.skipped}` +
        (rep.aborted ? '（已中止）' : ''));
      // 出售成功的物品从列表移除，避免重复上架；失败/跳过的保留选中状态
      const okIds = new Set(rep.results.filter((r) => r.ok).map((r) => String(r.assetid)));
      if (okIds.size) {
        const nextItems = items.filter((it) => !okIds.has(String(it.assetid)));
        const nextSelected = new Set();
        nextItems.forEach((it, i) => {
          const oldIdx = items.indexOf(it);
          if (selected.has(oldIdx)) nextSelected.add(i);
        });
        items = nextItems;
        selected = nextSelected;
        renderGrid();
      }
    } catch (e) { log('出售异常：' + e); }
    selling = false; refreshSell();
  });

  // 停止：出售中中断出售，抓价中中断抓价
  $('stop').addEventListener('click', () => {
    if (window.SteamSeller) { window.SteamSeller.stop(); log('已发送停止请求…'); }
  });

  checkStatus();
})();
