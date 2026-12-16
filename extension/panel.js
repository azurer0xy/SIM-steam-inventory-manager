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
      .hd small { color:#8f98a0; font-size:10px; margin-left:6px; font-weight:400; }
      .hd .x { background:none;border:none;color:#8f98a0;font-size:20px;cursor:pointer; }
      .body { padding:12px 14px; overflow-y:auto; }
      .status { font-size:12px; padding:8px 10px; border-radius:8px; margin-bottom:10px;
        background:#1b2838; border:1px solid #2a475e; line-height:1.5; }
      .status.ok { border-color:#3d6a4a; }
      .status.bad { border-color:#a4362f; color:#f0a9a4; }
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
      .hidden { display:none !important; }
    </style>
    <button class="fab" id="fab" title="批量出售面板" aria-label="打开批量出售面板">S</button>
    <div class="panel" id="panel">
      <div class="hd"><div><b>⚙ 批量出售引擎</b><small id="ver"></small></div><button class="x" id="x" aria-label="关闭">×</button></div>
      <div class="body">
        <div class="status" id="status">检测登录态…</div>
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
        <div class="hd2">出售（不可逆，请核对预览后由本人操作）</div>
        <div class="row">
          <button class="act sell" id="sell" disabled>▶ 批量出售</button>
          <button class="act stop" id="stop" disabled>■ 停止</button>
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
  let selling = false;
  let busy = false;
  let statusOk = false;
  $('ver').textContent = 'v' + ((window.SteamSeller && window.SteamSeller.meta.version) || '1.1.0');

  function log(msg) {
    logEl.textContent += '\n' + String(msg);
    logEl.scrollTop = logEl.scrollHeight;
  }
  function clearLog() { logEl.textContent = ''; }
  function refreshSell() {
    $('sell').disabled = !(statusOk && items.length > 0 && !busy && !selling);
    $('stop').disabled = !(busy || selling);
    $('inv').disabled = busy || selling;
    $('price').disabled = busy || selling;
  }

  // 折叠/展开
  $('fab').addEventListener('click', () => $('panel').classList.toggle('open'));
  $('x').addEventListener('click', () => $('panel').classList.remove('open'));
  $('game').addEventListener('change', () => $('customrow').classList.toggle('hidden', $('game').value !== 'custom'));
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
    log(`抓取库存 ${appid}/${ctx}…（自动翻页）`);
    try {
      items = await window.SteamSeller.loadInventory(appid, ctx, (n) => {
        if (n % 100 === 0) log(`已读取 ${n} 件…`);
      });
      log(`抓到 ${items.length} 件可售物品`);
    } catch (e) { log('库存失败：' + e); }
    busy = false; refreshSell();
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
    } catch (e) { log('底价失败：' + e); }
    busy = false; refreshSell();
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
    const plans = window.SteamSeller.plan(items, opts());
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
    if (!confirm('即将真实上架 ' + items.length + ' 件物品，不可逆。确认继续？')) return;
    window.SteamSeller.reset();
    selling = true; refreshSell();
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
    selling = false; refreshSell();
  });

  // 停止：出售中中断出售，抓价中中断抓价
  $('stop').addEventListener('click', () => {
    if (window.SteamSeller) { window.SteamSeller.stop(); log('已发送停止请求…'); }
  });

  checkStatus();
})();
