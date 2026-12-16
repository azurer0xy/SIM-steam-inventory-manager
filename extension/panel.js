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

  function fmt(cents, cur) {
    try {
      const SYM = { 18: '₴', 1: '$', 3: '€', 22: '¥', 8: '¥', 5: '₽' };
      const s = SYM[Number(cur)] || '';
      return s + (Number(cents) / 100).toFixed(2);
    } catch (e) { return String(cents); }
  }

  // ---- 创建宿主与 Shadow DOM ----
  const host = document.createElement('div');
  host.id = '__sbs_host__';
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host { all: initial; font-family: -apple-system, "Segoe UI", Roboto, sans-serif; }
      * { box-sizing: border-box; }
      .fab {
        position: fixed; right: 18px; bottom: 18px; z-index: 2147483647;
        width: 54px; height: 54px; border-radius: 50%; border: none; cursor: pointer;
        background: linear-gradient(135deg,#1b2838,#2a475e); color: #fff;
        font-size: 22px; font-weight: 700; box-shadow: 0 4px 18px rgba(0,0,0,.5);
      }
      .panel {
        position: fixed; right: 18px; bottom: 84px; z-index: 2147483647;
        width: 380px; max-width: calc(100vw - 32px); max-height: 78vh;
        display: none; flex-direction: column;
        background: #16212e; color: #c7d5e0; border: 1px solid #2a475e;
        border-radius: 14px; box-shadow: 0 10px 40px rgba(0,0,0,.6); overflow: hidden;
      }
      .panel.open { display: flex; }
      .hd { display:flex; align-items:center; justify-content:space-between;
        padding:12px 14px; background:#1b2838; border-bottom:1px solid #2a475e; }
      .hd b { color:#fff; font-size:15px; }
      .hd .x { background:none;border:none;color:#8f98a0;font-size:20px;cursor:pointer; }
      .body { padding:12px 14px; overflow-y:auto; }
      .status { font-size:12px; padding:8px 10px; border-radius:8px; margin-bottom:10px;
        background:#1b2838; border:1px solid #2a475e; line-height:1.5; }
      .status.ok { border-color:#3d6a4a; }
      label { display:block; font-size:12px; color:#8f98a0; margin:10px 0 4px; }
      select, input { width:100%; padding:8px 10px; border-radius:7px;
        background:#0e1620; color:#e5e9ec; border:1px solid #2a475e; font-size:13px; }
      .row { display:flex; gap:8px; margin-top:10px; }
      .row > * { flex:1; }
      button.act { padding:9px 10px; border:none; border-radius:7px; cursor:pointer;
        background:#2a475e; color:#fff; font-size:13px; font-weight:600; }
      button.act:hover { background:#365b78; }
      button.act:disabled { opacity:.45; cursor:not-allowed; }
      button.sell { background:#a4362f; }
      button.sell:hover { background:#c0433b; }
      button.stop { background:#5c5c5c; }
      .sum { font-size:12px; margin-top:10px; padding:8px; border-radius:7px;
        background:#1b2838; border:1px solid #2a475e; }
      .log { margin-top:10px; font-size:11.5px; line-height:1.55; max-height:200px;
        overflow-y:auto; background:#0c1219; border:1px solid #2a475e; border-radius:7px;
        padding:8px; white-space:pre-wrap; word-break:break-word; color:#a9b6c2; }
      .warn { font-size:11px; color:#e5b567; line-height:1.5; margin-top:6px; }
      .hd2 { font-size:12px;color:#66c0f4;margin:12px 0 2px;font-weight:600; }
    </style>
    <button class="fab" id="fab" title="批量出售面板">S</button>
    <div class="panel" id="panel">
      <div class="hd"><b>⚙ 批量出售引擎</b><button class="x" id="x">×</button></div>
      <div class="body">
        <div class="status" id="status">检测登录态…</div>
        <label>游戏</label>
        <select id="game">
          <option value="730_2">CS2</option>
          <option value="570_2">Dota 2</option>
          <option value="440_2">TF2</option>
          <option value="753_6">Steam 卡牌</option>
        </select>
        <div class="row">
          <button class="act" id="inv">抓库存</button>
          <button class="act" id="price">抓底价</button>
        </div>
        <div class="row">
          <div><label>压价(分)</label><input id="under" type="number" value="1" min="0"></div>
          <div><label>最低到手(分)</label><input id="minr" type="number" value="0" min="0"></div>
        </div>
        <div class="row"><button class="act" id="preview">预览定价</button></div>
        <div class="sum" id="sum" style="display:none"></div>
        <div class="hd2">出售（不可逆，请核对预览后由本人操作）</div>
        <div class="row">
          <button class="act sell" id="sell" disabled>▶ 批量出售</button>
          <button class="act stop" id="stop" disabled>■ 停止</button>
        </div>
        <div class="log" id="log">就绪。请先确认上方登录态为「已登录」。</div>
      </div>
    </div>
  `;

  const $ = (id) => shadow.getElementById(id);
  const logEl = $('log');
  let items = [];
  let selling = false;
  let lastLog = 0;

  function log(msg) {
    logEl.textContent += '\n' + String(msg);
    logEl.scrollTop = logEl.scrollHeight;
  }
  function clearLog() { logEl.textContent = ''; }

  // 折叠/展开
  $('fab').addEventListener('click', () => $('panel').classList.toggle('open'));
  $('x').addEventListener('click', () => $('panel').classList.remove('open'));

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
      if (d.logged_in) {
        st.className = 'status ok';
        st.innerHTML = `✅ 已登录 · ${d.currency || m.currency_name}<br>` +
          `steamid ${d.steamid} · session ${d.sessionid ? '正常' : '缺失'}<br>` +
          `手续费 ${(m.fee_percent * 100).toFixed(0)}% + 发行商 ${(m.publisher_fee * 100).toFixed(0)}% · ` +
          `${m.use_round ? 'round' : 'floor'} 规则`;
      } else {
        st.className = 'status';
        st.textContent = '⚠️ 未登录：请先在左侧/当前页面登录 Steam';
      }
    } catch (e) { st.textContent = '状态读取失败：' + e; }
  }

  // 抓库存
  $('inv').addEventListener('click', async () => {
    if (!apiReady()) return;
    const [appid, ctx] = GAMES[$('game').value];
    log(`抓取库存 ${appid}/${ctx}…`);
    try {
      items = await window.SteamSeller.loadInventory(appid, ctx);
      $('sell').disabled = items.length === 0;
      log(`抓到 ${items.length} 件可售物品`);
    } catch (e) { log('库存失败：' + e); }
  });

  // 抓底价
  $('price').addEventListener('click', async () => {
    if (!apiReady()) return;
    if (!items.length) { log('请先抓库存'); return; }
    log(`抓取 ${items.length} 件底价…`);
    try {
      items = await window.SteamSeller.fetchPrices(items, 4);
      const priced = items.filter((i) => i.lowest).length;
      log(`底价完成：${priced}/${items.length} 件有市场价`);
    } catch (e) { log('底价失败：' + e); }
  });

  function opts() {
    return { priceMode: 'undercut', undercut: Number($('under').value) || 0,
             minReceived: Number($('minr').value) || 0 };
  }

  // 预览
  $('preview').addEventListener('click', () => {
    if (!apiReady()) return;
    if (!items.length) { log('请先抓库存和底价'); return; }
    const plans = window.SteamSeller.plan(items, opts());
    const cur = (window.SteamSeller.meta || {}).currency_code || 18;
    const ok = plans.filter((p) => p.ok);
    const bad = plans.filter((p) => !p.ok);
    const recv = ok.reduce((s, p) => s + p.received * p.amount, 0);
    const sum = $('sum');
    sum.style.display = 'block';
    sum.innerHTML = `<b>预览：${ok.length} 件可上架 / ${bad.length} 件跳过</b><br>` +
      `预计到手 ${fmt(recv, cur)} · 买家挂牌 ${fmt(ok.reduce((s,p)=>s+p.listing*p.amount,0), cur)}` +
      ok.slice(0, 6).map((p) => `<br>· ${p.name} ×${p.amount} 到手 ${fmt(p.received, cur)}`).join('') +
      (ok.length > 6 ? `<br>… 另 ${ok.length - 6} 件` : '');
    log(`预览完成：${ok.length} 可上架 / ${bad.length} 跳过（未提交）`);
  });

  // 批量出售
  $('sell').addEventListener('click', async () => {
    if (!apiReady() || selling) return;
    if (!items.length) { log('请先抓库存和底价'); return; }
    if (!confirm('即将真实上架 ' + items.length + ' 件物品，不可逆。确认继续？')) return;
    selling = true;
    $('sell').disabled = true;
    $('stop').disabled = false;
    clearLog();
    log('开始批量出售…');
    try {
      const o = opts();
      o.onProgress = (d, t, rec) => log(`${d}/${t} ${rec.name || ''} ` +
        (rec.ok ? '✅成功' : '❌ ' + (rec.error || '')));
      const rep = await window.SteamSeller.sell(items, o);
      log(`完成：成功 ${rep.success} / 失败 ${rep.failed} / 跳过 ${rep.skipped}` +
        (rep.aborted ? '（已中止）' : ''));
    } catch (e) { log('出售异常：' + e); }
    selling = false;
    $('sell').disabled = false;
    $('stop').disabled = true;
  });

  // 停止
  $('stop').addEventListener('click', () => {
    if (window.SteamSeller) { window.SteamSeller.stop(); log('已发送停止请求…'); }
  });

  checkStatus();
})();
