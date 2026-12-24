/* =============================================================================
 * panel.js —— 页面内浮动面板（运行于 steamcommunity.com 的 MAIN world）
 *
 * 直接调用同源注入的 window.SteamSeller。UI 用 Shadow DOM 隔离，避免与
 * Steam 页面样式互相污染。不依赖任何 chrome.* API，也不需要后台通信。
 *
 * 出售交互：同种物品（market_hash_name + 磨损）堆叠成一张卡片，显示 ×N。
 * 两种出售方式（共用引擎串行上架，1.2–1.8s 随机间隔，不并发）：
 *   1) 勾选多张卡片后点「一键出售选中」批量上架；
 *   2) 点单张卡片「出售本种 ×N」只上架该种。
 * UI 重心：筛选/定价压缩成紧凑工具条，主体留给待售物品网格。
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
  // v1.6：库存分类自动发现。优先读 Steam 库存页全局 g_rgAppContextData，
  // 找不到时同源抓一次库存页 HTML 解析，只展示用户真实拥有（asset_count>0）的分类；
  // 全部失败才回退到旧预设清单，保证老测试/异常页面仍可使用。
  const GAME_LABELS = {
    '730_2': ['CS2', 'CS2'],
    '570_2': ['Dota 2', 'Dota 2'],
    '440_2': ['TF2', 'TF2'],
    '753_6': ['Steam 卡牌', 'Steam Cards'],
  };
  let inventoryCatalog = null;
  let catalogPromise = null;
  let catalogFallback = false;

  function gameLabelByKey(key) {
    const known = GAME_LABELS[key];
    if (known) return lang === 'zh' ? known[0] : known[1];
    if (inventoryCatalog) {
      const e = inventoryCatalog.find((x) => x.key === key);
      if (e && e.label) return e.label;
    }
    if (GAMES[key]) return GAMES[key][2];
    return key;
  }

  function parseInventoryCatalog(data) {
    const out = [];
    if (!data || typeof data !== 'object') return out;
    try {
      Object.keys(data).forEach((appKey) => {
        const app = data[appKey];
        if (!app || typeof app !== 'object') return;
        const appid = String(app.appid || appKey);
        if (!/^\d+$/.test(appid)) return;
        const appName = String(app.name || '').trim() || appid;
        const ctxs = app.rgContexts || {};
        Object.keys(ctxs).forEach((ctxKey) => {
          const c = ctxs[ctxKey] || {};
          const ctx = String(c.id || ctxKey);
          if (!/^\d+$/.test(ctx)) return;
          let count = null;
          if (typeof c.asset_count === 'number') count = c.asset_count;
          else if (c.asset_count != null && isFinite(Number(c.asset_count))) count = Number(c.asset_count);
          if (count != null && count <= 0) return;
          const key = appid + '_' + ctx;
          const ctxName = String(c.name || '').trim();
          let label = appName;
          if (ctxName && ctxName.toLowerCase() !== 'inventory' && ctxName.toLowerCase() !== appName.toLowerCase()) {
            label = appName + ' · ' + ctxName;
          }
          out.push({ appid: appid, ctx: ctx, key: key, name: appName, label: label, count: count });
        });
      });
    } catch (e) { /* 忽略损坏数据 */ }
    out.sort((a, b) => {
      const diff = (b.count == null ? -1 : b.count) - (a.count == null ? -1 : a.count);
      return diff || String(a.label).localeCompare(String(b.label));
    });
    return out;
  }

  function parseCatalogFromHtml(html) {
    if (!html) return null;
    const m = /g_rgAppContextData\s*=\s*(\{[\s\S]*?\})\s*;/.exec(html);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (e) { return null; }
  }

  function syncCustomRow() {
    const row = $('customrow');
    const sel = $('game');
    if (row && sel) row.classList.toggle('hidden', sel.value !== 'custom');
  }

  function renderGameOptions(list, allowCustom) {
    const sel = $('game');
    if (!sel) return;
    const prev = sel.value;
    let desired = prev;
    if (!list.some((e) => e.key === desired)) {
      let hp = '';
      if (/\/inventory\/?$/.test(location.pathname || '')) {
        const m = /^#(\d+)_(\d+)/.exec(location.hash || '');
        if (m) hp = m[1] + '_' + m[2];
      }
      if (hp && list.some((e) => e.key === hp)) desired = hp;
      else desired = list.length ? list[0].key : '';
      if (prev === 'custom' && allowCustom) desired = 'custom';
    }
    sel.innerHTML = '';
    list.forEach((e) => {
      const o = document.createElement('option');
      o.value = e.key;
      const label = gameLabelByKey(e.key);
      o.textContent = (typeof e.count === 'number' && e.count > 0) ? `${label} (${e.count})` : label;
      sel.appendChild(o);
    });
    if (allowCustom) {
      const o = document.createElement('option');
      o.value = 'custom';
      o.textContent = L('自定义 appid / contextid');
      sel.appendChild(o);
    }
    if (desired) sel.value = desired;
    sel.disabled = busy || selling || !sel.value;
    syncCustomRow();
  }

  async function ensureCatalog(force) {
    if (inventoryCatalog && !force) return inventoryCatalog;
    if (catalogPromise && !force) return catalogPromise;
    const p = (async () => {
      let data = null;
      try {
        if (window.g_rgAppContextData && typeof window.g_rgAppContextData === 'object') {
          data = window.g_rgAppContextData;
        }
      } catch (e) { /* 忽略 */ }
      if (!data) {
        const urls = [];
        const sid = window.g_steamID;
        if (sid) urls.push('/profiles/' + sid + '/inventory/');
        urls.push('/my/inventory/');
        for (const u of urls) {
          try {
            const r = await fetch(u, { credentials: 'same-origin', cache: 'no-store' });
            if (!r || !r.ok) continue;
            data = parseCatalogFromHtml(await r.text());
            if (data) break;
          } catch (e) { /* 尝试下一个地址 */ }
        }
      }
      let list = parseInventoryCatalog(data);
      let fallback = false;
      if (!list.length) {
        fallback = true;
        list = Object.keys(GAMES).map((k) => ({
          appid: GAMES[k][0], ctx: GAMES[k][1], key: k,
          name: GAMES[k][2], label: GAMES[k][2], count: null,
        }));
      }
      inventoryCatalog = list;
      catalogFallback = fallback;
      renderGameOptions(list, fallback);
      return list;
    })();
    catalogPromise = p;
    try { return await p; } finally { if (catalogPromise === p) catalogPromise = null; }
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmt(units, cur) {
    try {
      const SYM = {
        1: '$', 2: '£', 3: '€', 5: '₽', 6: 'zł', 7: 'R$', 8: '¥', 9: 'kr', 10: 'kr',
        11: 'CHF ', 12: 'lei', 13: '₺', 14: 'HK$', 15: 'A$', 16: 'NZ$', 17: 'S$', 18: '₴',
        19: 'MX$', 20: 'C$', 21: 'R', 22: '¥', 23: '₹', 24: 'CLP$', 25: 'S/', 26: '₱',
        27: 'NT$', 28: '₩', 29: '₫', 30: 'Rp', 32: '₸', 34: '₡', 38: '$U',
      };
      const s = SYM[Number(cur)] || '';
      const unit = (window.SteamSeller && window.SteamSeller.meta.price_unit) || 100;
      return s + (Number(units) / unit).toFixed(unit === 1 ? 0 : 2);
    } catch (e) { return String(units); }
  }

  // ===== v1.5.2：钱包币种标识与人民币参考价 =====
  // 场景：国区用户转入低价区（如 UAH）后，钱包价用当地币种表示，对数值缺少概念。
  // 这里只做只读换算展示，不改变上架/定价/台账所用的钱包币种与金额。
  const CURRENCY_NAME_BY_CODE = {
    1: 'USD', 2: 'GBP', 3: 'EUR', 5: 'RUB', 6: 'PLN', 7: 'BRL', 8: 'JPY', 9: 'NOK',
    10: 'SEK', 11: 'CHF', 12: 'RON', 13: 'TRY', 14: 'HKD', 15: 'AUD', 16: 'NZD',
    17: 'SGD', 18: 'UAH', 19: 'MXN', 20: 'CAD', 21: 'ZAR', 22: 'CNY', 23: 'INR',
    24: 'CLP', 25: 'PEN', 26: 'PHP', 27: 'TWD', 28: 'KRW', 29: 'VND', 30: 'IDR',
    32: 'KZT', 34: 'CRC', 38: 'UYU',
  };
  const FX_CACHE_KEY = 'sim_cny_fx_v1';
  const DISP_KEY = 'sim_disp_cur_v1';
  const FX_TTL_MS = 6 * 3600 * 1000;
  const ZERO_DEC_CODES = new Set([8, 24, 28, 29, 30]);
  const PRESET_CURRENCIES = [
    { code: 22, zh: '人民币 CNY', en: 'Chinese yuan CNY' },
    { code: 1, zh: '美元 USD', en: 'US dollar USD' },
    { code: 3, zh: '欧元 EUR', en: 'Euro EUR' },
    { code: 2, zh: '英镑 GBP', en: 'British pound GBP' },
    { code: 14, zh: '港币 HKD', en: 'Hong Kong dollar HKD' },
    { code: 8, zh: '日元 JPY', en: 'Japanese yen JPY' },
    { code: 5, zh: '卢布 RUB', en: 'Russian ruble RUB' },
    { code: 28, zh: '韩元 KRW', en: 'Korean won KRW' },
    { code: 27, zh: '新台币 TWD', en: 'New Taiwan dollar TWD' },
    { code: 17, zh: '新加坡元 SGD', en: 'Singapore dollar SGD' },
    { code: 15, zh: '澳元 AUD', en: 'Australian dollar AUD' },
    { code: 20, zh: '加元 CAD', en: 'Canadian dollar CAD' },
  ];
  function walletCurInfo() {
    const m = (window.SteamSeller && window.SteamSeller.meta) || null;
    if (!m) return { code: 0, name: '', unit: 100 };
    const code = m.currency_code != null ? Number(m.currency_code) : 1;
    const name = String(m.currency_name || CURRENCY_NAME_BY_CODE[code] || '').toUpperCase();
    return { code, name, unit: Number(m.price_unit) || 100 };
  }
  function currencyNameOf(cur) {
    const info = walletCurInfo();
    if (cur == null || Number(cur) === info.code) return info.name || CURRENCY_NAME_BY_CODE[Number(cur)] || '';
    return CURRENCY_NAME_BY_CODE[Number(cur)] || '';
  }
  function currencyGlyph(code) {
    try { return fmt(0, code).replace(/[0-9.,\s-]/g, '') || CURRENCY_NAME_BY_CODE[Number(code)] || ''; }
    catch (e) { return CURRENCY_NAME_BY_CODE[Number(code)] || ''; }
  }
  function loadDispCfg() {
    try {
      const d = JSON.parse(localStorage.getItem(DISP_KEY) || 'null');
      if (d && ['wallet', 'preset', 'custom'].includes(d.mode)) {
        return Object.assign({ mode: 'wallet', code: 22, symbol: '¥', rate: 0, decimals: 2 }, d);
      }
    } catch (e) { /* 忽略损坏配置 */ }
    return { mode: 'wallet', code: 22, symbol: '¥', rate: 0, decimals: 2 };
  }
  let dispCfg = loadDispCfg();
  function saveDispCfg() {
    try { localStorage.setItem(DISP_KEY, JSON.stringify(dispCfg)); } catch (e) {}
  }
  let fxInfo = (() => {
    try {
      const d = JSON.parse(localStorage.getItem(FX_CACHE_KEY) || 'null');
      if (d && Number(d.rate) > 0 && d.currency && d.rates && !Array.isArray(d.rates) &&
          Date.now() - Number(d.at || 0) < FX_TTL_MS) return d;
    } catch (e) { /* 本地缓存损坏时忽略 */ }
    return { currency: '', rate: 0, rates: null, at: 0, source: '' };
  })();
  let fxReqPromise = null;
  function isCnyWallet() { return walletCurInfo().name === 'CNY'; }
  function displayInfo() {
    const info = walletCurInfo();
    if (!info.name) return null;
    const cfg = dispCfg;
    if (cfg.mode === 'wallet') {
      return { mode: 'wallet', code: info.code, name: info.name, symbol: currencyGlyph(info.code), native: true, decimals: info.unit === 1 ? 0 : 2 };
    }
    if (cfg.mode === 'custom') {
      const rate = Number(cfg.rate);
      if (!(rate > 0)) return null;
      const sym = String(cfg.symbol || cfg.name || '¤').trim().slice(0, 6) || '¤';
      return { mode: 'custom', code: 0, name: sym, symbol: sym, native: false, rate,
        decimals: Number.isInteger(Number(cfg.decimals)) ? Math.max(0, Math.min(4, Number(cfg.decimals))) : 2 };
    }
    if (cfg.mode === 'preset') {
      const code = Number(cfg.code);
      if (!(code > 0)) return null;
      const name = CURRENCY_NAME_BY_CODE[code] || '';
      const sym = currencyGlyph(code);
      if (code === info.code) {
        return { mode: 'wallet', code, name: info.name, symbol: sym || currencyGlyph(info.code), native: true,
          decimals: ZERO_DEC_CODES.has(code) || info.unit === 1 ? 0 : 2 };
      }
      if (!name) return null;
      const rates = fxInfo && fxInfo.rates;
      const wR = rates && Number(rates[info.name]);
      const dR = rates && Number(rates[name]);
      if (!(wR > 0) || !(dR > 0)) return null;
      return { mode: 'preset', code, name, symbol: sym || name, native: false, factor: dR / wR,
        decimals: ZERO_DEC_CODES.has(code) ? 0 : 2 };
    }
    return null;
  }
  function isDispOverride() {
    const d = displayInfo();
    return !!(d && !d.native);
  }
  function fmtDisp(units, cur) {
    const info = walletCurInfo();
    const n = Number(units);
    if (!info.name || !isFinite(n) || (cur != null && Number(cur) !== info.code)) return fmt(units, cur);
    const d = displayInfo();
    if (!d) return fmt(units, cur);
    if (d.native) return fmt(units, cur);
    const major = n / info.unit;
    const val = d.mode === 'custom' ? major * d.rate : major * d.factor;
    if (!isFinite(val)) return fmt(units, cur);
    const sign = val < 0 ? '-' : '';
    const sym = d.symbol || '';
    if (d.mode === 'custom' && (/[\u4e00-\u9fa5]/.test(sym) || sym.length > 2)) {
      return sign + Math.abs(val).toFixed(d.decimals) + ' ' + sym;
    }
    return sign + sym + Math.abs(val).toFixed(d.decimals);
  }
  function cnyEnabled() { return !isCnyWallet() && !isDispOverride(); }
  function fxRateFor(cur) {
    const info = walletCurInfo();
    if (!info.name) return 0;
    if (info.name === 'CNY') return cur == null || Number(cur) === info.code ? 1 : 0;
    if (cur != null && Number(cur) !== info.code) return 0;
    const rates = fxInfo && fxInfo.rates;
    const fromTable = rates && Number(rates[info.name]);
    if (fromTable > 0) return fromTable;
    return fxInfo && fxInfo.currency === info.name && Number(fxInfo.rate) > 0 ? Number(fxInfo.rate) : 0;
  }
  function fmtCnyAmount(v) {
    const n = Number(v);
    if (!isFinite(n)) return '';
    const a = Math.abs(n);
    const d = a >= 1 ? 2 : (a >= 0.1 ? 3 : (a >= 0.01 ? 4 : (a >= 0.001 ? 5 : 6)));
    return (n < 0 ? '-¥' : '¥') + a.toFixed(d);
  }
  function fmtFxRate(v) {
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return '';
    if (n >= 100) return n.toFixed(0);
    if (n >= 1) return n.toFixed(2);
    if (n >= 0.1) return n.toFixed(3);
    if (n >= 0.01) return n.toFixed(4);
    return n.toPrecision(2);
  }
  function cnyValueFromUnits(units, cur) {
    const rate = fxRateFor(cur);
    if (!(rate > 0)) return null;
    const n = Number(units);
    if (!isFinite(n)) return null;
    return (n / walletCurInfo().unit) / rate;
  }
  function cnyTextRaw(units, cur) {
    const v = cnyValueFromUnits(units, cur);
    return v == null ? '' : '≈ ' + fmtCnyAmount(v);
  }
  function cnyText(units, cur) {
    if (!cnyEnabled()) return '';
    return cnyTextRaw(units, cur);
  }
  function altPriceText(units, cur) {
    const info = walletCurInfo();
    if (!info.name || (cur != null && Number(cur) !== info.code)) return '';
    if (isDispOverride()) return fmt(units, cur);
    return cnyText(units, cur);
  }
  function cnyNativeText(amount) {
    if (!cnyEnabled()) return '';
    const n = Number(amount);
    if (!isFinite(n) || n <= 0) return '';
    return '≈ ' + fmtCnyAmount(n);
  }
  function cnyNoteTitle() {
    return T('按参考汇率换算，仅供参考，不影响实际钱包币种结算',
      'Converted at a reference rate. For reference only; wallet currency settlement is unchanged');
  }
  function cnySubHtml(units, cur, cls) {
    const t = cnyText(units, cur);
    if (!t) return '';
    return `<div class="cnyref${cls ? ' ' + cls : ''}" title="${esc(cnyNoteTitle())}">${esc(t)}</div>`;
  }
  function altSubHtml(units, cur, cls) {
    const t = altPriceText(units, cur);
    if (!t) return '';
    const tip = isDispOverride()
      ? T('钱包原币金额；实际挂牌与结算使用该币种', 'Wallet-currency amount; listing and settlement use this currency')
      : cnyNoteTitle();
    return `<div class="cnyref altref${cls ? ' ' + cls : ''}" title="${esc(tip)}">${esc(t)}</div>`;
  }
  function displayNoteText() {
    const info = walletCurInfo();
    if (!info.name) return '';
    const d = displayInfo();
    if (!d) return '';
    if (d.native) {
      const rate = fxRateFor(info.code);
      return info.name !== 'CNY' && rate > 0
        ? T(`1 ${info.name} ≈ ¥${fmtFxRate(1 / rate)}`, `1 ${info.name} ≈ ¥${fmtFxRate(1 / rate)}`) : '';
    }
    if (d.mode === 'custom') {
      return T(`1 ${info.name} = ${fmtFxRate(d.rate)} ${d.symbol}（自定义）`,
        `1 ${info.name} = ${fmtFxRate(d.rate)} ${d.symbol} (custom)`);
    }
    return T(`1 ${info.name} ≈ ${d.symbol}${fmtFxRate(d.factor)}`, `1 ${info.name} ≈ ${d.symbol}${fmtFxRate(d.factor)}`);
  }
  function renderCurPop() {
    const sel = $('cursel');
    if (!sel) return;
    const info = walletCurInfo();
    const val = dispCfg.mode === 'custom' ? '__custom__' : (dispCfg.mode === 'preset' ? String(dispCfg.code) : 'wallet');
    let opts = `<option value="wallet">${esc(T(`钱包原币（${info.name || '—'}）`, `Wallet currency (${info.name || '—'})`))}</option>`;
    PRESET_CURRENCIES.forEach((c) => {
      opts += `<option value="${c.code}">${esc(T(c.zh, c.en))}</option>`;
    });
    opts += `<option value="__custom__">${esc(T('自定义显示单位…', 'Custom display unit…'))}</option>`;
    sel.innerHTML = opts;
    sel.value = val;
    const customOpen = val === '__custom__';
    if ($('curcustom')) $('curcustom').classList.toggle('hidden', !customOpen);
    if (customOpen) {
      if ($('cursym')) {
        $('cursym').value = dispCfg.symbol || '';
        $('cursym').placeholder = T('如 ¥ / 积分', 'e.g. ¥ / pts');
      }
      if ($('curratein')) $('curratein').value = Number(dispCfg.rate) > 0 ? String(dispCfg.rate) : '';
      if ($('curbase')) $('curbase').textContent = `1 ${info.name || '—'} =`;
    }
    const hint = $('currate');
    if (hint) {
      const d = displayInfo();
      if (customOpen) {
        const r = Number(dispCfg.rate);
        hint.textContent = r > 0
          ? T(`自定义：1 ${info.name} = ${fmtFxRate(r)} ${dispCfg.symbol || ''}；仅影响显示换算。`,
              `Custom: 1 ${info.name} = ${fmtFxRate(r)} ${dispCfg.symbol || ''}; display conversion only.`)
          : T('填写单位符号与 1 钱包币种可兑换的自定义单位数，然后点应用。',
              'Enter a unit symbol and how many custom units equal 1 wallet unit, then Apply.');
      } else if (dispCfg.mode === 'wallet') {
        const rate = fxRateFor(info.code);
        hint.textContent = info.name && info.name !== 'CNY' && rate > 0
          ? T(`钱包原币显示；参考汇率 1 ${info.name} ≈ ¥${fmtFxRate(1 / rate)}`,
              `Showing wallet currency; reference rate 1 ${info.name} ≈ ¥${fmtFxRate(1 / rate)}`)
          : T('按 Steam 钱包原币显示价格。', 'Prices are shown in your Steam wallet currency.');
      } else if (d && !d.native) {
        hint.textContent = T(`1 ${info.name} ≈ ${d.symbol}${fmtFxRate(d.factor)} · 价格以 ${d.name} 显示`,
          `1 ${info.name} ≈ ${d.symbol}${fmtFxRate(d.factor)} · prices shown in ${d.name}`);
      } else if (d && d.native) {
        hint.textContent = T(`所选货币与钱包币种相同（${info.name}）。`, `Selected currency matches your wallet (${info.name}).`);
      } else {
        const cName = CURRENCY_NAME_BY_CODE[Number(dispCfg.code)] || '';
        hint.textContent = fxReqPromise
          ? T(`正在获取 ${cName} 汇率…`, `Fetching ${cName} exchange rate…`)
          : T(`${cName} 汇率暂不可用，当前按钱包原币显示。`, `${cName} rate unavailable; showing wallet currency for now.`);
      }
    }
  }
  let setOpen = false;
  function updateSettingsButtons() {
    const mb = $('modebtn');
    if (mb) {
      const full = viewMode === 'full';
      mb.textContent = full ? T('切换回浮窗', 'Switch to floating') : T('切换全屏', 'Switch to fullscreen');
      mb.title = full ? T('切换回浮窗模式', 'Switch back to floating mode') : T('切换为全屏模式', 'Switch to fullscreen mode');
      mb.setAttribute('aria-label', mb.title);
    }
    const lb = $('lang');
    if (lb) {
      lb.textContent = lang === 'zh' ? 'English' : 'Chinese';
      lb.title = T('切换界面语言', 'Switch interface language');
      lb.setAttribute('aria-label', lb.title);
    }
  }
  function openSettings() {
    setOpen = true;
    if (sideOpen) closeSide();
    const d = $('setdrawer');
    if (d) d.classList.add('open');
    renderCurPop();
    updateCnyButton();
    updateSettingsButtons();
  }
  function closeSettings() {
    setOpen = false;
    const d = $('setdrawer');
    if (d) d.classList.remove('open');
  }
  function applyDisplayRefresh() {
    updateCnyButton();
    renderCurPop();
    refreshCnyViews();
    loadFxInfo(false);
  }
  function onCurSelectChange() {
    const sel = $('cursel');
    if (!sel) return;
    const v = sel.value;
    const info = walletCurInfo();
    if (v === 'wallet') {
      dispCfg = Object.assign({}, dispCfg, { mode: 'wallet', code: info.code || 22 });
      saveDispCfg(); applyDisplayRefresh(); return;
    }
    if (v === '__custom__') {
      dispCfg = Object.assign({}, dispCfg, { mode: 'custom' });
      saveDispCfg(); updateCnyButton(); renderCurPop(); refreshCnyViews();
      return;
    }
    dispCfg = Object.assign({}, dispCfg, { mode: 'preset', code: Number(v) || 22 });
    saveDispCfg(); applyDisplayRefresh();
  }
  function applyCustomCurrency() {
    const symRaw = String(($('cursym') && $('cursym').value) || '').trim();
    const sym = symRaw.slice(0, 6) || '¤';
    const rawRate = String(($('curratein') && $('curratein').value) || '').trim().replace(',', '.');
    const rate = Number(rawRate);
    if (!isFinite(rate) || rate <= 0) {
      if ($('currate')) {
        $('currate').textContent = T('请输入大于 0 的汇率（例如 1 UAH = 0.17 人民币，则填 0.17）。',
          'Enter a rate greater than 0 (e.g. 0.17 if 1 UAH = 0.17 CNY).');
      }
      if ($('curratein')) $('curratein').focus();
      return;
    }
    dispCfg = { mode: 'custom', code: dispCfg.code || 22, symbol: sym, rate, decimals: 2 };
    saveDispCfg(); updateCnyButton(); renderCurPop(); refreshCnyViews();
  }

  function updateCnyButton() {
    const btn = $('setbtn');
    if (!btn) return;
    const info = walletCurInfo();
    const d = displayInfo();
    const override = isDispOverride();
    btn.classList.toggle('on', override);
    const note = displayNoteText();
    let label = T(`钱包原币 ${info.name || '—'}`, `Wallet currency ${info.name || '—'}`);
    if (override && d) {
      label = d.mode === 'custom'
        ? T(`自定义单位 ${d.symbol}`, `Custom unit ${d.symbol}`)
        : `${T('预设货币', 'Preset currency')} ${d.name} ${d.symbol}`;
    }
    let tip = T(`设置 · 显示单位：${label}`, `Settings · Display: ${label}`) + (note ? ' · ' + note : '');
    if (dispCfg.mode !== 'wallet' && !d) {
      tip += ' · ' + (fxReqPromise ? T('正在获取汇率…', 'fetching rate…') : T('汇率暂不可用，暂按钱包原币显示', 'rate unavailable; showing wallet currency'));
    }
    btn.title = tip;
    btn.setAttribute('aria-label', T('设置', 'Settings'));
  }
  function refreshCnyViews() {
    updateCnyButton();
    renderCurPop();
    try { if (items.length || $('grid').children.length) renderGrid(); } catch (e) {}
    try { if ($('feeSample')) renderSellPanel(); } catch (e) {}
    if (confirmCtx) { try { updateConfirmUI(false); } catch (e) {} }
    if (detailCtx) { try { renderDetailModal(); } catch (e) {} }
    if (sideOpen) { try { renderSide(); } catch (e) {} }
    if (statusOk) { try { checkStatus(); } catch (e) {} }
  }
  function loadFxInfo(force) {
    const info = walletCurInfo();
    if (!info.name) { updateCnyButton(); return Promise.resolve(fxInfo); }
    const needRefs = info.name !== 'CNY' && dispCfg.mode === 'wallet';
    const needPreset = dispCfg.mode === 'preset' && Number(dispCfg.code) !== info.code;
    if (!force && !needRefs && !needPreset) { updateCnyButton(); return Promise.resolve(fxInfo); }
    const fresh = fxInfo && fxInfo.currency === info.name && Number(fxInfo.rate) > 0 && fxInfo.rates &&
      Date.now() - Number(fxInfo.at || 0) < FX_TTL_MS;
    if (!force && fresh) { updateCnyButton(); renderCurPop(); return Promise.resolve(fxInfo); }
    if (fxReqPromise) { renderCurPop(); return fxReqPromise; }
    const reqCur = info.name;
    updateCnyButton();
    fxReqPromise = bgSend('sim:fx-rates', { currencyName: reqCur }, 8000).then((res) => {
      const nowInfo = walletCurInfo();
      const rates = res && res.rates && !Array.isArray(res.rates) ? res.rates : null;
      const rVal = rates && Number(rates[reqCur]) > 0 ? Number(rates[reqCur]) : Number(res && res.rate) || 0;
      if (res && rVal > 0 && nowInfo.name === reqCur) {
        fxInfo = { currency: reqCur, rate: rVal, rates: rates || { [reqCur]: rVal },
          at: Date.now(), source: res.source || 'open.er-api.com' };
        try { localStorage.setItem(FX_CACHE_KEY, JSON.stringify(fxInfo)); } catch (e) {}
        return fxInfo;
      }
      return fxInfo;
    }).catch(() => fxInfo).then((val) => {
      fxReqPromise = null;
      updateCnyButton();
      renderCurPop();
      if (val && Number(val.rate) > 0) refreshCnyViews();
      return val;
    });
    renderCurPop();
    return fxReqPromise;
  }

  // ---- 创建宿主与 Shadow DOM ----
  // CDN 预热：在首次显示物品卡片前就完成到 Steam 图片 CDN 的 DNS + TLS 握手，
  // 首屏图片明显更快出现（幂等：重复注入只加一次）。
  (function preconnectCdn() {
    try {
      // 主用 cloudflare，回退用 akamai —— 两者都预热，回退切换时不再额外付 DNS/TLS 握手。
      const hosts = [
        'https://community.cloudflare.steamstatic.com',
        'https://community.akamai.steamstatic.com',
      ];
      hosts.forEach((href, i) => {
        if (document.querySelector('link[data-sbs-preconnect="' + i + '"]')) return;
        const l = document.createElement('link');
        l.rel = 'preconnect';
        l.href = href;
        l.setAttribute('data-sbs-preconnect', String(i));
        (document.head || document.documentElement).appendChild(l);
      });
    } catch (e) { /* 忽略 */ }
  })();
  const host = document.createElement('div');
  host.id = '__sbs_host__';
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host { all: initial;
        --bg:#1b2838; --deep:#171a21; --panel:#16202d; --panel2:#223247;
        --line:#2a475e; --line2:#3d5a6c; --blue:#66c0f4; --blue2:#417a9b;
        --green:#a4d007; --green2:#536d09; --lime:#beee11; --gold:#d8b25a;
        --text:#c7d5e0; --muted:#8f98a0; --dim:#7c8b97;
        font-family: "Motiva Sans", "Segoe UI", "PingFang SC",
                     "Hiragino Sans GB", "Microsoft YaHei", Roboto, Helvetica, Arial, sans-serif;
        -webkit-font-smoothing: antialiased; }
      * { box-sizing: border-box; }
      ::-webkit-scrollbar { width: 9px; height: 9px; }
      ::-webkit-scrollbar-track { background: #101822; }
      ::-webkit-scrollbar-thumb { background: #2a475e; border: 2px solid #101822; border-radius: 5px; }
      ::-webkit-scrollbar-thumb:hover { background: #417a9b; }

      /* 悬浮球：Steam 深色蓝底 + 细边框，克制的方形圆角 */
      .fab {
        position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;
        width: 54px; height: 54px; border-radius: 7px; cursor: pointer;
        border: 1px solid var(--blue); padding: 7px;
        background: linear-gradient(180deg, #2f5875 0%, #193247 100%);
        display: flex; align-items: center; justify-content: center;
        box-shadow: 0 2px 10px rgba(0,0,0,.8), inset 0 1px 0 rgba(255,255,255,.12);
        transition: filter .12s ease, transform .12s ease;
      }
      .fab img { display: block; pointer-events: none; width: 38px; height: 38px; }
      .fab:hover { filter: brightness(1.16); transform: translateY(-1px); }

      /* 面板：Steam 社区市场深蓝窗口 */
      .panel {
        position: fixed; right: 20px; bottom: 86px; z-index: 2147483647;
        width: 520px; max-width: calc(100vw - 24px); max-height: 88vh;
        display: none; flex-direction: column;
        background: linear-gradient(180deg, #1b2838 0%, #182534 100%);
        color: var(--text);
        border: 1px solid var(--line); border-radius: 3px;
        box-shadow: 0 0 0 1px #0b1118, 0 18px 56px rgba(0,0,0,.88);
        font-size: 13px; line-height: 1.5;
      }
      .panel.open { display: flex; }

      /* 顶部栏：Steam 黑蓝页头 + 细蓝底线 */
      .hd { display:flex; align-items:center; justify-content:space-between; gap:8px;
        padding:9px 11px; background:#171a21; border-bottom:1px solid #000;
        box-shadow: inset 0 -2px 0 rgba(102,192,244,.26); }
      .hd .ttl { display:flex; align-items:center; gap:7px; min-width:0; }
      .hd .mark { width:24px; height:24px; flex:0 0 24px; border-radius:2px;
        display:flex; align-items:center; justify-content:center;
        background:linear-gradient(180deg,#417a9b 0%,#2a475e 100%);
        border:1px solid #66c0f4; color:#fff; font-size:12px; font-weight:700;
        letter-spacing:-.3px; box-shadow:inset 0 1px 0 rgba(255,255,255,.18); }
      .hd b { color:#fff; font-size:16px; font-weight:600; letter-spacing:.5px; line-height:1; }
      .hd .bsub { color:#758694; font-size:10px; letter-spacing:.35px; white-space:nowrap;
        margin-left:1px; }
      .hd small { color:var(--blue); font-size:10.5px; font-weight:400; margin-left:2px;
        white-space:nowrap; }
      .hd .hdacts { display:flex; align-items:center; gap:4px; flex:0 0 auto; }
      .hd .x, .hd .iconbtn, .hd .lang {
        width:26px; height:26px; padding:0; border-radius:2px; cursor:pointer;
        background:#223247; color:#9fbfd6; border:1px solid var(--line);
        font-family:inherit; font-size:11px; font-weight:600;
        display:flex; align-items:center; justify-content:center;
        box-shadow:inset 0 1px 0 rgba(255,255,255,.04);
        transition:background .1s, color .1s, border-color .1s; }
      .hd .x { font-size:18px; font-weight:400; line-height:1; color:#8f98a0; }
      .hd .iconbtn:hover:not(:disabled), .hd .lang:hover, .hd .x:hover {
        background:#2a475e; color:#fff; border-color:#417a9b; }
      .hd .x:hover { background:#3a2525; border-color:#a4362f; }
      .hd .iconbtn:disabled { opacity:.45; cursor:default; }

      .body { padding:11px 14px 14px; overflow-y:auto; }

      /* 检查更新结果条 */
      .updatebar { font-size:11.5px; margin:0 0 8px; padding:8px 10px; border-radius:2px;
        background:#16202d; border:1px solid var(--line); border-left:3px solid var(--blue2);
        line-height:1.6; }
      .updatebar.new { border-left-color:var(--green); }
      .updatebar.warn { border-left-color:#c58b25; color:#e7c97a; }
      .updatebar.bad { border-left-color:#a4362f; color:#f0a9a4; }
      .updatebar b { color:#fff; }
      .updatebar a { color:var(--blue); text-decoration:none; }
      .updatebar a:hover { text-decoration:underline; }

      /* 分区标题：市场式深蓝条 + 左侧蓝线 */
      .hd2 { display:flex; align-items:center; gap:5px; font-size:11.5px; color:#dbe9f5;
        margin:9px 0 0; padding:6px 9px; font-weight:600; letter-spacing:.3px;
        background:#16202d; border:1px solid var(--line); border-left:3px solid var(--blue);
        border-radius:2px; }
      .hd2-ico { display:inline-flex; width:14px; height:14px; align-items:center;
        justify-content:center; color:var(--blue); margin:0; font-size:12px; }
      .hd2 .sortsel { margin-left:auto; width:auto; min-width:96px; height:21px; padding:0 4px;
        font-size:10.5px; line-height:1; background:#223247; color:#c7d5e0;
        border:1px solid var(--line); border-radius:2px; box-shadow:none; cursor:pointer; }
      .hd2 .sortsel:focus { border-color:var(--blue); }

      /* 状态卡：社区账号条，头像方角、钱包直接显示绿色余额 */
      .status { font-size:12px; padding:8px 10px; border-radius:2px; margin-bottom:7px;
        background:#16202d; border:1px solid var(--line);
        line-height:1.45; cursor:pointer; user-select:none; display:flex; align-items:center;
        gap:9px; min-height:48px; transition:border-color .12s, background .12s; }
      .status:hover { border-color:#417a9b; background:#192838; }
      .status.ok { border-left:3px solid var(--green); }
      .status.bad { border-left:3px solid #a4362f; color:#f0a9a4; }
      .status .acct { display:flex; align-items:center; gap:9px; flex:1; min-width:0; }
      .status .acct .ava { width:36px; height:36px; flex:0 0 36px; border-radius:1px;
        object-fit:cover; border:1px solid var(--blue); background:#0e1621; }
      .status .acct .ava-fb { width:36px; height:36px; flex:0 0 36px; border-radius:1px;
        display:none; align-items:center; justify-content:center;
        background:linear-gradient(180deg,#417a9b,#2a475e);
        border:1px solid var(--blue); color:#fff; font-size:15px; font-weight:700; }
      .status .acct .who { min-width:0; flex:1; }
      .status .acct .nm { color:#fff; font-weight:600; font-size:13px; line-height:1.3;
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .status .acct .sub { font-size:11px; color:var(--muted); margin-top:2px; display:flex;
        align-items:center; gap:6px; white-space:nowrap; overflow:hidden; }
      .dot { width:6px; height:6px; border-radius:50%; flex:0 0 6px; display:inline-block;
        background:var(--green); box-shadow:0 0 4px rgba(164,208,7,.65); }
      .wallet { padding:0; border:none; background:none; color:var(--lime); font-weight:600;
        font-variant-numeric:tabular-nums; }
      .fee { width:19px; height:19px; flex:0 0 19px; border-radius:2px; cursor:help;
        display:flex; align-items:center; justify-content:center; font-size:10px; font-weight:700;
        color:#8fb8d4; background:#223247; border:1px solid var(--line); }
      .fee:hover { background:#2a475e; color:#fff; border-color:#417a9b; }

      label { display:block; font-size:11px; color:#8fb8d4; margin:9px 0 4px;
        font-weight:600; letter-spacing:.2px; }
      label.chk { display:flex; align-items:flex-start; gap:7px; margin:10px 0 0;
        font-weight:500; cursor:pointer; line-height:1.5; }
      label.chk input { width:auto; flex:0 0 auto; margin:1px 0 0; cursor:pointer;
        accent-color:var(--blue); }
      .invbar .hide { font-size:10.5px; color:var(--gold); }
      .stat-pill { display:inline-flex; align-items:center; gap:2px; padding:0;
        border:none; border-radius:0; background:none; font-size:11px; color:var(--muted); }
      .stat-pill b { color:var(--text); font-size:11.5px; font-weight:600;
        font-variant-numeric:tabular-nums; }
      .stat-pill.sel { background:none; border:none; }
      .stat-pill.sel b { color:var(--lime); }
      .stat-pill + .stat-pill::before { content:"/"; color:#3d5a6c; margin-right:5px; }
      .row { display:flex; gap:7px; margin-top:8px; }
      .row > * { flex:1; min-width:0; }
      .toolrow { display:flex; gap:5px; margin-top:6px; }
      .toolrow select, .toolrow input { flex:1; min-width:0; padding:6px 7px; font-size:12px; }
      .toolrow input[type="number"] { flex:0 0 82px; text-align:center; }
      .toolrow button.act { flex:0 0 auto; padding:6px 10px; font-size:12px; }
      select, input { width:100%; padding:7px 8px; border-radius:2px;
        background:#16202d; color:var(--text); border:1px solid var(--line); font-size:12.5px;
        font-family:inherit; box-shadow:inset 0 1px 3px rgba(0,0,0,.45); }
      select:focus, input:focus { outline:none; border-color:var(--blue);
        box-shadow:inset 0 1px 3px rgba(0,0,0,.45), 0 0 0 1px rgba(102,192,244,.35); }

      /* Steam 按钮体系：蓝色主按钮 / 绿色交易按钮 / 灰蓝次按钮 */
      button.act { padding:8px 12px; border:1px solid #1a2f42; border-radius:2px; cursor:pointer;
        background:linear-gradient(to bottom, #67c1f5 5%, #417a9b 95%);
        color:#fff; font-size:12.5px; font-weight:600; font-family:inherit;
        text-shadow:0 1px 1px rgba(0,0,0,.45);
        box-shadow:inset 0 1px 0 rgba(255,255,255,.22), 0 1px 2px rgba(0,0,0,.4);
        transition:filter .1s, transform .06s; }
      button.act:hover:not(:disabled) { filter:brightness(1.13); }
      button.act:active:not(:disabled) { filter:brightness(.9); transform:translateY(1px); }
      button.act:disabled { opacity:.42; cursor:not-allowed; filter:grayscale(.45); }
      button.sell { background:linear-gradient(to bottom, #a4d007 5%, #536d09 95%);
        border-color:#3d5211; color:#fff; font-size:13.5px; font-weight:700;
        text-shadow:0 1px 1px rgba(0,0,0,.55); }
      button.sell:hover:not(:disabled) { filter:brightness(1.1); }
      button.stop { background:linear-gradient(to bottom, #5c6a75 5%, #3c4751 95%);
        border-color:#232c33; }

      /* 预览汇总 */
      .sum { font-size:12px; margin:7px 0 0; padding:9px 11px; border-radius:2px;
        background:#16202d; border:1px solid var(--line); border-left:3px solid var(--gold);
        line-height:1.65; box-shadow:inset 0 1px 3px rgba(0,0,0,.3); }
      .sum b { color:#fff; }

      /* 物品网格：Steam 库存方格 */
      .invbar { display:flex; align-items:center; justify-content:space-between;
        margin:5px 0 3px; padding:0 1px; }
      .invbar .cnt { font-size:11px; color:var(--muted); }
      .invbar .cnt b { color:var(--text); font-size:11.5px; }
      .invbar .cnt .selc { color:var(--lime); }
      .selops { display:flex; align-items:center; gap:4px; }
      .selops button { width:22px; height:22px; padding:0; font-size:10.5px; cursor:pointer;
        font-family:inherit; background:#223247; color:#9fbfd6;
        border:1px solid var(--line); border-radius:2px; line-height:1; }
      .selops button:hover { background:#2a475e; color:#fff; border-color:#417a9b; }
      .grid { display:grid; grid-template-columns:repeat(2,1fr); gap:8px;
        margin-top:5px; max-height:50vh; overflow-y:auto; padding:2px 4px 4px 0; }
      .card { position:relative; background:#16202d; border:1px solid var(--line);
        border-radius:2px; overflow:hidden;
        box-shadow:0 1px 2px rgba(0,0,0,.35); transition:border-color .12s, background .12s; }
      .card:hover { border-color:#417a9b; }
      .card.no-price { opacity:.55; }
      .card .wearbar { height:2px; background:linear-gradient(to right,#5cb85c,#d8b25a,#c0392b); }
      .card .stack { position:absolute; top:5px; right:5px; z-index:2;
        min-width:22px; padding:1px 5px; text-align:center;
        font-size:11px; font-weight:600; font-family:inherit; color:var(--text);
        background:#0e1621; border:1px solid #3d6a8a; border-radius:2px;
        box-shadow:0 1px 2px rgba(0,0,0,.55); }
      .card .img { height:94px; background:radial-gradient(circle at 50% 42%,#2f4256 0%,#16202d 72%);
        border-bottom:1px solid #223247; display:flex; align-items:center;
        justify-content:center; overflow:hidden; }
      .card .img img { max-width:92%; max-height:92%; object-fit:contain; }
      .card .ph { color:#3d5a6c; font-size:26px; }
      .card .meta { padding:7px 8px 8px; background:linear-gradient(180deg,#1b2b3c 0%,#172330 100%); }
      .card .wear { display:inline-block; padding:1px 5px; margin-bottom:4px;
        font-size:9.5px; border-radius:1px; background:#354c3a; color:#b7d5b0; }
      .card .nm { font-size:11.5px; color:var(--text); line-height:1.35;
        height:31px; overflow:hidden; }
      .card .pr { margin-top:4px; font-size:14px; color:var(--lime); font-weight:600;
        font-variant-numeric:tabular-nums; }
      .card .pr small { color:var(--muted); font-size:10px; font-weight:400; }
      .card .sellone { width:100%; margin-top:7px; padding:5px 6px; font-size:11px;
        border:1px solid #1a2f42; border-radius:2px; cursor:pointer;
        background:linear-gradient(to bottom,#3d6a8a,#2a475e); color:#dbe9f5;
        font-family:inherit; text-shadow:0 1px 0 rgba(0,0,0,.4); }
      .card .sellone:hover:not(:disabled) { filter:brightness(1.15); color:#fff; }
      .card .sellone:disabled { opacity:.4; cursor:not-allowed; }
      .card .qtyrow { display:flex; align-items:center; gap:5px; margin-top:6px; }
      .card .qty { width:48px; padding:3px 5px; font-size:11px; border-radius:2px;
        background:#0e1621; color:#e2ecf4; border:1px solid var(--line); font-family:inherit;
        box-shadow:inset 0 1px 3px rgba(0,0,0,.5); }
      .card .qty:focus { outline:none; border-color:var(--blue); }
      .card .qty:disabled { opacity:.4; }
      .card .qtymax { font-size:10px; color:var(--dim); }
      .card .chkwrap { position:absolute; top:5px; left:5px; z-index:2;
        width:18px; height:18px; display:flex; align-items:center; justify-content:center;
        background:#0e1621; border:1px solid #3d6a8a; border-radius:2px;
        cursor:pointer; transition:border-color .12s; }
      .card .chkwrap:hover { border-color:var(--blue); }
      .card .chkwrap input { width:12px; height:12px; margin:0; cursor:pointer;
        accent-color:var(--blue); }
      .card.sel { border-color:var(--blue); background:#192a3c;
        box-shadow:inset 0 0 0 1px var(--blue), 0 1px 3px rgba(0,0,0,.4); }

      .chinline { display:flex; gap:14px; margin-top:8px; }
      .chinline label.mini { display:flex; align-items:center; gap:5px; margin:0;
        font-size:11px; color:#9fb0bd; cursor:pointer; font-weight:500; }
      .chinline label.mini input { width:auto; flex:0 0 auto; margin:0; cursor:pointer;
        accent-color:var(--blue); }

      /* 底部出售操作栏：像市场固定结算条 */
      .sellzone { position:sticky; bottom:-14px; z-index:5; margin:8px -14px -14px;
        padding:9px 14px 12px; background:#171a21; border-top:1px solid var(--line);
        box-shadow:0 -4px 12px rgba(0,0,0,.35); }
      .sellzone::before { content:""; position:absolute; left:0; right:0; top:-20px; height:20px;
        background:linear-gradient(180deg, rgba(27,40,56,0), #1b2838 88%); pointer-events:none; }
      .sellzone .row { margin-top:0; gap:6px; }
      .sellzone #sellsel { flex:1; padding:9px 10px; }
      .sellzone .stop { flex:0 0 44px; padding:9px 0; }

      /* 日志 */
      .log { margin-top:8px; font-size:11px; line-height:1.6; max-height:170px;
        overflow-y:auto; background:#0e1621; border:1px solid var(--line); border-radius:2px;
        padding:8px 9px; white-space:pre-wrap; word-break:break-word; color:var(--muted);
        font-family:"SFMono-Regular",Consolas,"Liberation Mono",monospace;
        box-shadow:inset 0 1px 4px rgba(0,0,0,.65); }
      .warn { font-size:11px; color:var(--gold); line-height:1.65; margin-top:9px;
        padding:8px 9px; background:rgba(216,178,90,.07);
        border-left:2px solid var(--gold); border-radius:1px; }
      .hidden { display:none !important; }

      /* 快捷栏与抽屉 */
      .quick { display:flex; align-items:stretch; gap:6px; margin:0 0 7px; }
      .quick #game { flex:1; min-width:0; height:32px; padding:5px 8px; font-size:12.5px; }
      .quick button.act { flex:0 0 auto; padding:0 10px; min-height:32px; font-size:12px;
        display:flex; align-items:center; gap:4px; }
      .quick .filterbtn { background:linear-gradient(to bottom,#3d6a8a,#2a475e);
        border-color:#1a2f42; color:var(--text); text-shadow:0 1px 0 rgba(0,0,0,.5); }
      .quick .filterbtn:hover:not(:disabled) { background:linear-gradient(to bottom,#4c7da0,#336078); filter:none; }
      .quick .filterbtn .ico { font-size:13px; line-height:1; color:#9fd4f5; }
      .quick .filterbtn .lbl { font-size:12px; }
      .drawer { margin:0 0 7px; padding:9px 10px 10px; border-radius:2px;
        background:#16202d; border:1px solid var(--line); border-top:2px solid var(--blue2);
        box-shadow:inset 0 1px 0 rgba(255,255,255,.03); }
      .drawer .dttl { display:flex; justify-content:space-between; align-items:center;
        font-size:12px; color:var(--blue); font-weight:600; margin-bottom:7px;
        padding-bottom:5px; border-bottom:1px solid #223247; }
      .drawer label { margin:7px 0 3px; }
      .drawer .toolrow { margin-top:5px; }
      .drawer .chinline { margin-top:7px; }
      .drawer .applyrow { display:flex; gap:6px; margin-top:9px; }
      .drawer .applyrow button { flex:1; padding:7px 8px; font-size:12px; }
      .drawer .applyrow #preview { background:linear-gradient(to bottom,#3d6a8a,#2a475e);
        border-color:#1a2f42; }
      .drawer .tip { font-size:10.5px; color:var(--dim); line-height:1.5; margin-top:7px; }
      .progress { margin-top:7px; height:14px; border-radius:2px; overflow:hidden;
        background:#0e1621; border:1px solid var(--line); position:relative; }
      .progress .fill { height:100%; width:0; border-radius:1px;
        background:linear-gradient(90deg,#417a9b,#66c0f4); transition:width .18s; }
      .progress .fill.indet { width:36%; animation:simslide 1.1s linear infinite; }
      .progress .lab { position:absolute; inset:0; display:flex; align-items:center;
        justify-content:center; font-size:10px; color:#eaf6ff; text-shadow:0 1px 2px #000; }
      @keyframes simslide { 0%{transform:translateX(-100%)} 100%{transform:translateX(300%)} }
      .logwrap { margin-top:8px; }
      .logtoggle { font-size:11px; color:var(--blue); background:none; border:none;
        padding:0; cursor:pointer; font-family:inherit; }
      .logtoggle:hover { text-decoration:underline; }
      .meta-mini { font-size:11px; color:var(--muted); margin-top:3px; }

      /* 批量压价条 */
      .pricebar { display:flex; align-items:center; gap:5px; margin:0 0 7px; padding:6px 8px;
        background:#16202d; border:1px solid var(--line); border-radius:2px; }
      .pricebar .pbl { font-size:11.5px; color:#8fb8d4; font-weight:600; white-space:nowrap; }
      .pricebar .pstep { width:23px; height:23px; padding:0; border:1px solid #1a2f42; border-radius:2px;
        background:linear-gradient(to bottom,#3d6a8a,#2a475e); color:#c7d5e0; cursor:pointer;
        font-family:inherit; font-size:14px; line-height:1; flex:0 0 23px; }
      .pricebar .pstep:hover:not(:disabled) { filter:brightness(1.15); color:#fff; }
      .pricebar .pstep:disabled { opacity:.4; cursor:not-allowed; }
      .pricebar #underamt { width:58px; padding:2px 3px; text-align:center; font-size:12px;
        background:#0e1621; color:var(--lime); border:1px solid var(--line); border-radius:2px;
        box-shadow:inset 0 1px 3px rgba(0,0,0,.5); -moz-appearance:textfield; font-weight:600; }
      .pricebar #underamt::-webkit-outer-spin-button,
      .pricebar #underamt::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }
      .pricebar .pcur { font-size:11px; color:var(--lime); min-width:12px; }
      .pricebar .pbhint { margin-left:auto; font-size:10.5px; color:var(--dim); white-space:nowrap;
        overflow:hidden; text-overflow:ellipsis; }

      /* 确认上架弹窗：Steam 交易确认盒 */
      .cmask { position:fixed; inset:0; z-index:2147483647; padding:16px;
        background:rgba(5,9,14,.78); display:flex; align-items:center; justify-content:center; }
      .cbox { width:560px; max-width:100%; max-height:88vh; display:flex; flex-direction:column;
        background:#1b2838; color:var(--text); border:1px solid var(--line); border-radius:3px;
        box-shadow:0 0 0 1px #0a0f16, 0 18px 64px rgba(0,0,0,.92); overflow:hidden; text-align:left;
        font-family:"Motiva Sans",-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",
          "Microsoft YaHei",Roboto,Arial,sans-serif; }
      .chead { display:flex; justify-content:space-between; align-items:center;
        padding:10px 15px; background:#171a21; border-bottom:1px solid #000;
        box-shadow:inset 0 -2px 0 rgba(102,192,244,.26); }
      .chead b { color:#fff; font-size:15px; font-weight:600; letter-spacing:.3px; }
      .cx { width:26px; height:26px; background:#223247; border:1px solid var(--line);
        border-radius:2px; color:#8f98a0; font-size:18px; line-height:1;
        padding:0; cursor:pointer; font-family:inherit;
        display:flex; align-items:center; justify-content:center; }
      .cx:hover { background:#2a475e; color:#fff; border-color:#417a9b; }
      .cbody { padding:11px 15px 4px; overflow-y:auto; }
      .csum { padding:9px 11px; border-radius:2px; border:1px solid var(--line);
        border-left:3px solid var(--blue); background:#16202d; }
      .cmain { font-size:12.5px; color:#dbe9f5; font-weight:600; }
      .ctot { margin-top:4px; font-size:12px; color:var(--muted); }
      .ctot b { color:#dbe9f5; font-weight:600; font-variant-numeric:tabular-nums; }
      .ctot b:last-child { color:var(--lime); }
      .cbase { margin:8px 1px 6px; font-size:11px; color:var(--dim); }
      .cheadrow, .crow { display:grid; grid-template-columns:minmax(0,1fr) 30px 140px 68px;
        gap:6px; align-items:center; }
      .cheadrow { padding:6px 5px; background:#16202d; border:1px solid #223247;
        border-radius:2px 2px 0 0; font-size:10.5px; color:#8fb8d4; letter-spacing:.25px; }
      .cheadrow span:nth-child(2) { text-align:center; }
      .cheadrow span:nth-child(3) { text-align:center; }
      .cheadrow span:nth-child(4) { text-align:right; }
      .crow { padding:7px 5px; background:#182737; border-bottom:1px solid #223247; }
      .crow:nth-child(even) { background:#16202d; }
      .crow.bad { background:rgba(164,54,47,.18); border:1px solid #a4362f; border-radius:2px; }
      .cinfo { min-width:0; }
      .cnm { font-size:12px; color:#dbe9f5; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .cwear { display:inline-block; margin-left:4px; padding:0 4px; font-size:9.5px; border-radius:1px;
        background:#354c3a; color:#b7d5b0; vertical-align:1px; }
      .csub { margin-top:2px; font-size:10.5px; color:var(--dim); white-space:nowrap;
        overflow:hidden; text-overflow:ellipsis; }
      .crow.bad .csub { color:#f0a9a4; }
      .cqty { font-size:12px; color:var(--muted); text-align:center; }
      .cpricewrap { display:flex; align-items:center; gap:3px; }
      .cstep { width:22px; height:24px; flex:0 0 22px; padding:0; border:1px solid #1a2f42;
        border-radius:2px; background:linear-gradient(to bottom,#3d6a8a,#2a475e);
        color:#c7d5e0; cursor:pointer; font-family:inherit; font-size:13px; line-height:1; }
      .cstep:hover:not(:disabled) { filter:brightness(1.15); color:#fff; }
      .cstep:disabled { opacity:.4; cursor:not-allowed; }
      .cprice { flex:1; min-width:0; width:100%; padding:4px 5px; text-align:right; font-size:12px;
        background:#0e1621; color:#eaf2f8; border:1px solid var(--line); border-radius:2px;
        box-shadow:inset 0 1px 3px rgba(0,0,0,.5); -moz-appearance:textfield;
        font-variant-numeric:tabular-nums; }
      .cprice::-webkit-outer-spin-button,
      .cprice::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }
      .cprice:focus { outline:none; border-color:var(--blue); }
      .cprice.edited { border-color:#c79a38; color:#ffe2a3; background:#1b1b13; }
      .crow.bad .cprice { border-color:#a4362f; }
      .cnet { font-size:12px; color:var(--lime); font-weight:600; text-align:right;
        white-space:nowrap; font-variant-numeric:tabular-nums; }
      .cnet.err { color:#f0a9a4; font-size:10.5px; font-weight:400; }
      .cnote { margin:8px 1px 0; font-size:11px; color:var(--gold); }
      .cfoot { display:flex; justify-content:flex-end; gap:8px; padding:10px 15px 12px;
        background:#171a21; border-top:1px solid var(--line); }
      .cfoot button { min-width:108px; padding:8px 16px; }
      #cfmcancel { background:linear-gradient(to bottom,#5c6a75 5%,#3c4751 95%);
        border-color:#232c33; color:#dbe6ee; }
      #cfmok { background:linear-gradient(to bottom,#a4d007 5%,#536d09 95%);
        border-color:#3d5211; color:#fff; text-shadow:0 1px 1px rgba(0,0,0,.55); }
      @media (max-width:520px) {
        .cheadrow, .crow { grid-template-columns:minmax(0,1fr) 24px 116px 58px; gap:5px; }
        .cbox { border-radius:3px; }
        .hd .bsub { display:none; }
      }

      /* ===== v1.5 Beta：几何图形语言 + 全屏模式 + 二级面板/抽屉 ===== */
      .panel::before { content:""; position:absolute; inset:0; pointer-events:none; opacity:.28;
        background-image:linear-gradient(135deg, rgba(102,192,244,.08) 25%, transparent 25%),
          linear-gradient(225deg, rgba(102,192,244,.05) 25%, transparent 25%);
        background-size:28px 28px, 28px 28px; mask-image:linear-gradient(180deg,#000 0%,transparent 32%); }
      .panel > * { position:relative; z-index:1; }
      .hd::after { content:""; position:absolute; right:86px; bottom:0; width:64px; height:2px;
        background:linear-gradient(90deg,transparent,var(--blue),transparent); opacity:.8; }
      .panel.full { right:0; bottom:0; width:100vw; max-width:none; height:100vh; max-height:none;
        border-radius:0; border:0; }
      .panel.full .body { flex:1; max-height:none; padding:16px 20px 20px; }
      .panel.full .grid { grid-template-columns:repeat(5,minmax(0,1fr)); max-height:none; }
      .panel.full .panel-inner { max-width:1500px; margin:0 auto; width:100%; }
      @media (max-width:900px) { .panel.full .grid { grid-template-columns:repeat(3,minmax(0,1fr)); } }
      @media (max-width:560px) { .panel.full .grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
      .modebtn.active { background:#2f5875; color:#fff; border-color:var(--blue); }
      .acctbtn { width:30px; height:30px; flex:0 0 30px; border-radius:2px; cursor:pointer;
        background:linear-gradient(135deg,#223247 0%,#2a475e 100%); color:var(--blue);
        border:1px solid var(--line); font-size:14px; padding:0; display:flex; align-items:center;
        justify-content:center; box-shadow:inset 0 1px 0 rgba(255,255,255,.08); }
      .acctbtn:hover { color:#fff; border-color:var(--blue); background:#2a475e; }
      .status .acct .who { cursor:pointer; }
      .pricingbtn { background:linear-gradient(180deg,#2c4c66 0%,#20374b 100%) !important;
        border-color:#3d6a8a !important; color:#dbe9f5 !important; position:relative; overflow:hidden; }
      .pricingbtn::before { content:""; position:absolute; left:0; top:0; width:0; height:0;
        border-top:12px solid rgba(102,192,244,.75); border-right:12px solid transparent; }
      .pricingbtn .pchip { display:inline-block; margin-left:4px; padding:0 4px; border-radius:2px;
        background:#16202d; color:var(--lime); font-size:10px; font-variant-numeric:tabular-nums; }
      .card::after { content:""; position:absolute; right:0; bottom:0; width:0; height:0;
        border-bottom:12px solid rgba(102,192,244,.22); border-left:12px solid transparent;
        pointer-events:none; }
      .card .cardacts { display:flex; gap:5px; margin-top:7px; }
      .card .cardacts .sellone { flex:1; margin-top:0; }
      .card .cardacts .detailbtn, .card .cardacts .favbtn {
        flex:0 0 auto; padding:5px 7px; font-size:11px; border-radius:2px; cursor:pointer;
        border:1px solid #2a475e; background:#1c2d3f; color:#9fbfd6; font-family:inherit; }
      .card .cardacts .detailbtn:hover, .card .cardacts .favbtn:hover { background:#2a475e; color:#fff; border-color:var(--blue); }
      .card .cardacts .favbtn.on { color:#f2c94c; border-color:#8a6d1f; background:#2a2416; }
      .card .mini-metrics { display:flex; gap:4px; margin-top:4px; font-size:9.5px; color:var(--muted); }
      .card .mini-metrics span { padding:0 4px; border:1px solid #223247; border-radius:2px; background:#101a25; }
      .status .acct .sub .geo-dot { width:5px; height:5px; transform:rotate(45deg); background:var(--gold); display:inline-block; }
      .hd2::after { content:""; margin-left:6px; width:0; height:0; border-left:5px solid transparent;
        border-right:5px solid transparent; border-bottom:7px solid var(--blue2); opacity:.8; }
      .progress .fill { background:linear-gradient(90deg,#417a9b,#66c0f4,#a4d007); }
      .submask { position:fixed; inset:0; z-index:2147483647; background:rgba(7,12,18,.76);
        backdrop-filter:blur(2px); display:flex; align-items:center; justify-content:center; padding:12px; }
      .submask.hidden { display:none; }
      .spbox { width:min(500px,96%); max-height:92%; overflow-y:auto; background:linear-gradient(180deg,#1b2838,#16202d);
        border:1px solid var(--line2); border-radius:3px; box-shadow:0 14px 48px rgba(0,0,0,.8); }
      .spbox .sphead, .dbox .dhead { display:flex; align-items:center; justify-content:space-between;
        padding:9px 12px; background:#171a21; border-bottom:1px solid #000; color:#fff; font-weight:600; }
      .spbox .spbody { padding:12px 14px 14px; }
      .spx { width:24px; height:24px; border:1px solid var(--line); background:#223247; color:#9fbfd6;
        border-radius:2px; cursor:pointer; font-size:16px; line-height:1; }
      .spx:hover { color:#fff; border-color:#a4362f; background:#3a2525; }
      /* 倒余额（挂刀）参考模块 */
      .arbcfg { border:1px solid #223247; background:#13202d; border-radius:3px; padding:8px 10px; margin-bottom:8px; font-size:11px; }
      .arbtip { border:1px solid #2f536b; background:#122130; color:#b9d5e8; border-radius:2px; padding:5px 7px; margin-bottom:7px; line-height:1.5; font-size:10.5px; }
      .arbline { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-top:4px; color:#9fbfd6; }
      .arbline b { color:#dbe9f5; }
      .arbline a { color:var(--blue); text-decoration:none; }
      .arbline a:hover { text-decoration:underline; }
      .arbstate { padding:1px 5px; border-radius:2px; border:1px solid #2a475e; background:#101a25; }
      .arbstate.ok { color:var(--lime); border-color:#3d5211; }
      .arbstate.bad { color:#e0a96d; border-color:#5a4320; }
      .arbcfg .row { display:flex; gap:5px; margin-top:5px; align-items:center; flex-wrap:wrap; }
      .arbcfg input[type=password], .arbcfg input[type=text], .arbcfg textarea {
        flex:1 1 160px; min-width:110px; background:#0e1620; color:#dbe6ee; border:1px solid #223247;
        border-radius:2px; padding:4px 6px; font:inherit; font-size:11px; }
      .arbcfg textarea { width:100%; flex:1 1 100%; height:90px; resize:vertical; word-break:break-all; }
      .arbmsg { color:#9fbfd6; font-size:10.5px; margin-left:4px; }
      .arbmsg.bad { color:#e08a82; }
      .arbnote { color:#7f9db3; font-size:10px; line-height:1.5; margin-top:6px; }
      .arbbar { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin:6px 0; font-size:11px; }
      .arbbar select, .arbbar input { background:#0e1620; color:#dbe6ee; border:1px solid #223247; border-radius:2px; padding:3px 5px; font:inherit; font-size:11px; }
      .arbbar .arbf { flex:1 1 130px; min-width:110px; }
      .arbbar .arbnum { display:flex; align-items:center; gap:3px; color:#9fbfd6; white-space:nowrap; }
      .arbbar .arbnum input { width:58px; text-align:right; }
      .arbbar input::-webkit-outer-spin-button, .arbbar input::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }
      .arbhead, .arbrow { display:grid; grid-template-columns:minmax(0,1fr) 64px 64px 72px 42px 38px; gap:4px; align-items:center; }
      .arbhead { font-size:10px; color:#8fb8d4; padding:3px 5px; border-bottom:1px solid #223247; }
      .arbrow { padding:5px; border-bottom:1px solid #1a2836; font-size:11px; }
      .arbrow:hover { background:#172b3a; }
      .arbrow .an { display:flex; align-items:center; gap:5px; min-width:0; overflow:hidden; color:#dbe9f5; }
      .arbrow .arbico { flex:0 0 26px; width:26px; height:26px; border:1px solid #223247; border-radius:2px; background:#0e1620; overflow:hidden; display:flex; align-items:center; justify-content:center; }
      .arbrow .arbico img { width:100%; height:100%; object-fit:contain; display:block; }
      .arbrow .antxt { min-width:0; display:flex; flex-direction:column; line-height:1.25; overflow:hidden; }
      .arbrow .anm { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .arbrow .an small { display:block; color:#8fb8d4; margin-left:0; font-size:9.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .arbrow .num { text-align:right; font-variant-numeric:tabular-nums; color:#9fbfd6; }
      .arbrow .rat { text-align:right; font-weight:600; color:#dbe9f5; font-variant-numeric:tabular-nums; }
      .arbrow .rat.good { color:var(--lime); }
      .arbrow .rat.low { color:#9fbfd6; }
      @media (max-width:520px) { .arbhead, .arbrow { grid-template-columns:minmax(0,1fr) 58px 0 64px 0 40px; gap:3px; font-size:10px; } .arbhead .hide-sm, .arbrow .hide-sm { display:none; } }
      .spsec { font-size:10.5px; letter-spacing:.5px; color:#8fb8d4; margin:10px 0 5px; text-transform:uppercase; }
      .fee-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:6px; margin-top:6px; }
      .fee-tile { background:#101a25; border:1px solid #223247; padding:7px 6px; position:relative; overflow:hidden; }
      .fee-tile::after { content:""; position:absolute; right:-8px; top:-8px; width:18px; height:18px;
        transform:rotate(45deg); background:rgba(102,192,244,.12); }
      .fee-tile .k { font-size:9.5px; color:var(--muted); }
      .fee-tile .v { font-size:12.5px; color:#fff; font-weight:600; font-variant-numeric:tabular-nums; margin-top:2px; }
      .fee-tile.good .v { color:var(--lime); }
      .fee-tile.cost .v { color:#f0c36a; }
      .fee-bar { height:8px; margin:8px 0 4px; display:flex; background:#0e1621; border:1px solid #223247; overflow:hidden; }
      .fee-bar i { display:block; height:100%; }
      .fee-bar .net { background:linear-gradient(90deg,#536d09,#a4d007); }
      .fee-bar .steam { background:linear-gradient(90deg,#417a9b,#66c0f4); }
      .fee-bar .pub { background:linear-gradient(90deg,#8a6d1f,#d8b25a); }
      .fee-note { font-size:10.5px; color:var(--muted); line-height:1.5; }
      .presetrow { display:flex; gap:5px; margin-top:6px; flex-wrap:wrap; }
      .presetrow button { padding:4px 8px; font-size:10.5px; background:#223247; color:#9fbfd6;
        border:1px solid var(--line); border-radius:2px; cursor:pointer; }
      .presetrow button:hover { color:#fff; border-color:var(--blue); }
      .dmask { position:fixed; inset:0; z-index:2147483647; background:rgba(5,9,14,.78);
        display:flex; align-items:center; justify-content:center; padding:16px; }
      .dmask.hidden { display:none; }
      .dbox { width:min(620px,96vw); max-height:90vh; overflow-y:auto; background:linear-gradient(180deg,#1b2838,#141e2b);
        border:1px solid var(--line2); border-radius:3px; box-shadow:0 20px 70px rgba(0,0,0,.9); color:var(--text); }
      .dbody { padding:12px 14px 14px; }
      .dtop { display:flex; gap:12px; align-items:center; }
      .dtop .dimg { width:74px; height:74px; flex:0 0 74px; border:1px solid var(--line); background:#101a25;
        display:flex; align-items:center; justify-content:center; }
      .dtop .dimg img { max-width:92%; max-height:92%; }
      .dtop .dname { font-size:14px; color:#fff; font-weight:600; line-height:1.35; }
      .dtop .dprice { font-size:19px; color:var(--lime); font-weight:700; margin-top:3px; font-variant-numeric:tabular-nums; }
      .dtop .dsub { font-size:10.5px; color:var(--muted); margin-top:2px; }
      .chg { display:inline-block; padding:1px 5px; border-radius:2px; font-size:10.5px; margin-left:5px; }
      .chg.up { color:#b8e986; background:#25361c; } .chg.down { color:#ff9b9b; background:#3a2222; }
      .sparkwrap { margin-top:10px; background:#101a25; border:1px solid #223247; padding:6px 6px 2px; position:relative; }
      .sparkwrap svg { display:block; width:100%; height:112px; }
      .sparkwrap .geo-bg { background-image:linear-gradient(rgba(102,192,244,.07) 1px,transparent 1px),
        linear-gradient(90deg,rgba(102,192,244,.07) 1px,transparent 1px); background-size:22px 22px; }
      .dgrid { display:grid; grid-template-columns:repeat(4,1fr); gap:6px; margin-top:9px; }
      .dcell { background:#101a25; border:1px solid #223247; padding:7px 8px; border-radius:2px; }
      .dcell .k { font-size:9.5px; color:var(--muted); } .dcell .v { font-size:12.5px; color:#fff; font-weight:600; margin-top:2px; }
      .dcell .v.good { color:var(--lime); } .dcell .v.buy { color:#66c0f4; }
      .dacts { display:flex; gap:6px; margin-top:10px; }
      .dacts button.act, .dacts a.act { flex:1; text-align:center; text-decoration:none; font-size:11.5px; padding:7px 8px; }
      .dacts a.act { color:#9fd4f4 !important; background:#223247; border:1px solid var(--line); }
      .dacts a.act:hover { color:#fff !important; border-color:var(--blue); }
      .dnote { font-size:10px; color:var(--dim); margin-top:7px; line-height:1.5; }
      .side { position:fixed; top:0; right:0; width:min(440px,100vw); height:100vh; z-index:2147483647;
        background:linear-gradient(180deg,#1b2838 0%,#131c28 100%); color:var(--text);
        border-left:1px solid var(--line2); box-shadow:-12px 0 42px rgba(0,0,0,.75);
        transform:translateX(104%); transition:transform .18s ease; display:flex; flex-direction:column;
        font-family:"Motiva Sans","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; font-size:13px; }
      .side.open { transform:translateX(0); }
      .side::before { content:""; position:absolute; left:0; top:0; bottom:0; width:3px;
        background:linear-gradient(180deg,#66c0f4,#a4d007,transparent); }
      .side .shead { display:flex; align-items:center; justify-content:space-between; padding:11px 12px;
        background:#171a21; border-bottom:1px solid #000; }
      .side .shead b { color:#fff; font-size:15px; letter-spacing:.4px; }
      .side .tabs { display:flex; gap:0; border-bottom:1px solid var(--line); background:#16202d; }
      .side .tabs button { flex:1; padding:8px 4px; font-size:11px; color:#8fb8d4; background:none;
        border:none; border-bottom:2px solid transparent; cursor:pointer; font-family:inherit; }
      .side .tabs button.on { color:#fff; border-bottom-color:var(--blue); background:#1b2b3c; }
      .side .sbody { flex:1; overflow-y:auto; padding:12px; }
      .acct-card { background:#101a25; border:1px solid #223247; padding:9px 10px; display:flex; align-items:center; gap:9px; }
      .acct-card img { width:42px; height:42px; border:1px solid var(--blue); object-fit:cover; }
      .acct-card .nm { color:#fff; font-weight:600; } .acct-card .sub { font-size:10.5px; color:var(--muted); }
      .acct-grid { display:grid; grid-template-columns:repeat(2,1fr); gap:7px; margin-top:9px; }
      .acct-tile { background:#101a25; border:1px solid #223247; padding:8px 10px; position:relative; }
      .acct-tile::before { content:""; position:absolute; left:0; top:0; bottom:0; width:2px; background:var(--blue2); }
      .acct-tile .k { font-size:10px; color:var(--muted); } .acct-tile .v { font-size:14px; color:#fff; font-weight:700; margin-top:2px; }
      .acct-tile.good .v { color:var(--lime); }
      .srow { display:flex; align-items:center; gap:8px; padding:7px 8px; border:1px solid #223247;
        background:#101a25; margin-bottom:5px; }
      .srow .ic { width:30px; height:30px; flex:0 0 30px; border:1px solid #2a475e; background:#16202d; }
      .srow .nm { min-width:0; flex:1; color:#dbe9f5; font-size:11.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .srow .mt { text-align:right; font-size:10.5px; color:var(--muted); white-space:nowrap; }
      .srow .mt b { color:var(--lime); }
      .shead-actions { display:flex; align-items:center; gap:5px; }
      .smini { padding:4px 7px; font-size:10.5px; background:#223247; color:#9fbfd6; border:1px solid var(--line);
        border-radius:2px; cursor:pointer; font-family:inherit; }
      .smini:hover { color:#fff; border-color:var(--blue); }
      .sfilter { display:flex; gap:6px; align-items:center; margin:7px 0; flex-wrap:wrap; font-size:10.5px; color:#9fb0bd; }
      .sfilter select, .sfilter input { width:auto; padding:4px 5px; font-size:10.5px; }
      .empty { padding:18px 8px; text-align:center; color:var(--dim); font-size:11.5px; }
      .geo-hex { display:inline-block; width:8px; height:8px; background:var(--blue2); clip-path:polygon(25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%); margin-right:4px; }
      .side.fullscreen-side { width:min(520px,100vw); }

      /* ===== Clean UI：降低文字密度，收敛边框与装饰，突出价格和主操作 ===== */
      .panel { width:500px; background:#151e29; border-color:#273545;
        box-shadow:0 0 0 1px #0b1118, 0 14px 44px rgba(0,0,0,.82); }
      .panel::before, .hd::after, .hd2::after, .pricingbtn::before, .card::after,
      .status .acct .sub .geo-dot { display:none !important; }
      .hd { padding:8px 10px; background:#111821; border-bottom:1px solid #243141;
        box-shadow:none; }
      .hd .ttl { gap:6px; }
      .hd .mark { width:22px; height:22px; flex-basis:22px; border-radius:2px;
        background:#2d5875; border-color:#417a9b; font-size:11px; box-shadow:none; }
      .hd b { font-size:14px; letter-spacing:.35px; }
      .hd .bsub { display:none; }
      .hd small { color:#7fa4bf; font-size:10px; margin-left:1px; }
      .hd .hdacts { gap:3px; }
      .hd .x, .hd .iconbtn, .hd .lang { width:25px; height:25px; background:transparent;
        border-color:transparent; color:#829eb3; box-shadow:none; }
      .hd .iconbtn:hover:not(:disabled), .hd .lang:hover { background:#20303f; border-color:#2d4153; }
      .hd .x { color:#7f8e9b; }
      .hd .x:hover { background:#3a2525; border-color:#7c3530; }
      .body { padding:10px 12px 12px; }

      .status { min-height:40px; padding:5px 8px; margin-bottom:6px; gap:7px;
        background:#18232f; border-color:#263646; border-left-width:2px; }
      .status.ok { border-left-color:#7fa30a; }
      .status:hover { background:#1b2937; border-color:#35516a; }
      .status .acct { gap:8px; }
      .status .acct .ava, .status .acct .ava-fb { width:30px; height:30px; flex-basis:30px;
        border-radius:50%; border-color:#36566d; }
      .status .acct .nm { font-size:12.5px; font-weight:600; }
      .status .acct .sub { margin-top:1px; font-size:10.5px; gap:5px; color:#8194a4; }
      .status .fee { width:20px; height:20px; flex-basis:20px; background:transparent;
        border-color:#2b3b4b; color:#7d97aa; }
      .acctbtn { width:28px; height:28px; flex-basis:28px; background:transparent;
        border-color:#2b3b4b; color:#89abc1; box-shadow:none; }
      .acctbtn:hover { background:#223649; }

      .quick { gap:5px; margin-bottom:6px; }
      .quick #game { height:30px; padding:4px 8px; font-size:12px;
        background:#18232f; border-color:#273747; box-shadow:none; }
      .quick button.act { min-height:30px; padding:0 9px; font-size:11.5px;
        background:#1d2b3a; border-color:#2b3c4d; color:#c3d3e0; box-shadow:none; text-shadow:none; }
      .quick button.act:hover:not(:disabled) { background:#263a4e; border-color:#395873; filter:none; }
      .quick .filterbtn { background:#1d2b3a; border-color:#2b3c4d; color:#c3d3e0; }
      .quick .filterbtn:hover:not(:disabled) { background:#263a4e; }
      .quick .filterbtn .ico { color:#85b7d8; font-size:12px; }
      .quick .filterbtn .lbl { font-size:11.5px; }
      .quick .pricingbtn { background:#1d2b3a !important; border-color:#2b3c4d !important;
        color:#c3d3e0 !important; }
      .quick .pricingbtn:hover:not(:disabled) { background:#263a4e !important; border-color:#395873 !important; }
      .pricingbtn .pchip { background:transparent; margin-left:2px; padding:0; color:var(--lime); font-size:11px; }

      .drawer { margin:0 0 6px; padding:9px 10px 8px; background:#17212d; border-color:#273747;
        border-top:1px solid #2d465c; }
      .drawer .dttl { margin-bottom:6px; padding-bottom:4px; border-bottom-color:#223140;
        font-size:11.5px; font-weight:600; color:#9fc3da; }
      .drawer .dttl .logtoggle { color:#7e98ab; font-size:10.5px; }
      .drawer > label[for="catfilter"] { display:none; }
      .drawer select { padding:5px 8px; font-size:11.5px; background:#131d28; border-color:#293b4d; }
      .drawer .chinline { margin-top:6px; gap:12px; }
      .drawer .applyrow { margin-top:7px; }
      .drawer .applyrow button { padding:6px 8px; font-size:11.5px; }

      /* 列表头：单行紧凑，去掉整条蓝边盒子 */
      .listhead { display:flex; align-items:center; flex-wrap:wrap; gap:5px 6px; margin:6px 0 0; padding:6px 1px 5px;
        background:none; border:0; border-left:0; border-radius:0; color:#dbe9f5; }
      .listhead .hd2-ico { display:none; }
      .listhead .hd2-ttl { font-size:12px; font-weight:600; letter-spacing:.2px; flex:0 0 auto; }
      .listhead .cnt { display:flex; align-items:center; gap:0; margin-left:2px; min-width:0;
        font-size:10.5px; color:#8194a3; white-space:nowrap; }
      .listhead .stat-pill { font-size:10.5px; gap:2px; }
      .listhead .stat-pill b { font-size:10.5px; color:#c7d5e0; }
      .listhead .stat-pill.sel b { color:var(--lime); }
      .listhead .stat-pill + .stat-pill::before { content:"·"; color:#465463; margin:0 4px 0 2px; }
      .listhead #hidetip { margin-left:auto; max-width:112px; overflow:hidden; text-overflow:ellipsis;
        white-space:nowrap; font-size:9.5px; color:#8e815d; }
      .listhead .selops { margin-left:0; gap:3px; }
      .listhead .selops button { width:21px; height:21px; background:transparent;
        border-color:#2a3a4a; color:#8ba4b8; font-size:10px; }
      .listhead .selops button:hover { background:#223447; }
      .listhead .sortsel { margin-left:0; min-width:0; width:92px; height:22px; padding:0 4px;
        background:#18232f; border-color:#273747; color:#9eb0bf; font-size:10px; }
      @media (max-width:420px) { .listhead #hidetip { display:none; } }

      .grid { gap:7px; margin-top:4px; max-height:52vh; padding:1px 3px 3px 0; }
      .card { background:#17212d; border-color:#263545; border-radius:3px; box-shadow:none; }
      .card:hover { border-color:#3d617c; }
      .card.sel { border-color:#66c0f4; background:#192a3a;
        box-shadow:inset 0 0 0 1px rgba(102,192,244,.65); }
      .card .wearbar { display:none; }
      .card .img { position:relative; height:84px; border-bottom:1px solid #22303f;
        background:radial-gradient(circle at 50% 44%,#293e52 0%,#141d28 78%); }
      .card .img .wear { position:absolute; left:6px; bottom:5px; margin:0; padding:1px 4px;
        font-size:9px; line-height:1.25; background:rgba(13,20,27,.78); color:#aec8a8;
        border:1px solid rgba(112,146,108,.35); }
      .card .chkwrap { top:6px; left:6px; width:17px; height:17px; background:rgba(10,16,23,.82);
        border-color:#3c5870; }
      .card .chkwrap input { width:11px; height:11px; }
      .card .stack { top:6px; right:6px; min-width:20px; padding:0 4px; font-size:10px;
        background:rgba(10,16,23,.86); border-color:#3c5870; box-shadow:none; }
      .card .meta { padding:6px 8px 7px; background:#17212d; }
      .card .nm { height:16px; font-size:11px; line-height:16px; color:#b9c9d7;
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .card .priceline { display:flex; align-items:center; justify-content:space-between;
        gap:5px; margin-top:5px; min-height:19px; }
      .card .pr { margin-top:0; font-size:15px; line-height:1.2; font-weight:600; }
      .card .pr small { font-size:9.5px; color:#7e8d9a; }
      .card .qtyrow { margin-top:0; gap:1px; flex:0 0 auto; }
      .card .qty { width:28px; padding:0 2px; height:18px; text-align:center; font-size:10px;
        background:transparent; border-color:#2b3d4e; box-shadow:none; }
      .card .qtymax { font-size:9px; color:#71808d; }
      .card .mini-metrics { gap:7px; margin-top:3px; font-size:9px; color:#728494; }
      .card .mini-metrics span { padding:0; border:0; background:none; }
      .card .cardacts { display:flex; align-items:center; gap:4px; margin-top:6px; }
      .card .cardacts .sellone { flex:1; min-width:0; margin:0; padding:4px 5px; font-size:10.5px;
        background:#243c50; border-color:#365873; color:#d8e8f4; white-space:nowrap;
        overflow:hidden; text-overflow:ellipsis; text-shadow:none; }
      .card .cardacts .sellone:hover:not(:disabled) { background:#2c4a62; }
      .card .cardacts .detailbtn, .card .cardacts .favbtn { width:25px; height:25px;
        flex:0 0 25px; padding:0; display:flex; align-items:center; justify-content:center;
        font-size:12px; line-height:1; background:transparent; border-color:#2b3d4e; color:#8ba5b9; }
      .card .cardacts .detailbtn:hover, .card .cardacts .favbtn:hover { background:#223447; color:#fff; }
      .card .cardacts .favbtn.on { color:#f2c94c; border-color:#7b621c; background:#292314; }

      .sum { margin-top:6px; padding:8px 9px; background:#17212d; border-color:#273747;
        border-left:2px solid #b9933e; font-size:11px; line-height:1.55; }
      .progress { margin-top:5px; height:12px; }
      .logwrap { margin-top:5px; }
      .log { display:none; margin-top:5px; padding:6px 8px; font-size:10.5px; line-height:1.5; }
      .log.open { display:block; }
      .logwrap .logtoggle { padding:1px 0; font-size:10px; color:#7e98ab; }
      .logwrap .logtoggle:hover { color:#a9c4d8; text-decoration:none; }
      .sellzone { margin:6px -12px -12px; padding:8px 12px 10px; background:#111821; box-shadow:none; }
      .sellzone::before { display:none; }
      .sellzone #sellsel { padding:8px 10px; font-size:12px; }

      /* 出售与压价弹窗：压缩说明文字与重复区块 */
      .spbox { width:min(500px,96%); }
      .spbody { padding:10px 12px 12px; }
      .sphead, .dhead { padding:8px 12px; font-size:13px; }
      .spsec { margin:9px 0 4px; font-size:9.5px; color:#7893a7; letter-spacing:.35px; }
      #sp_target { margin:0 0 6px; color:#8ea5b7; }
      .pricebar { margin:0 0 5px; padding:5px 7px; background:#16212c; border-color:#273747; }
      .pricebar .pbhint { display:none; }
      .pricebar .pstep { width:22px; height:22px; flex-basis:22px; }
      .pricebar #underamt { width:52px; padding:2px 3px; height:22px; }
      .presetrow { margin-top:4px; gap:4px; }
      .presetrow button { padding:3px 7px; font-size:10px; background:#1c2b3a; border-color:#2a3b4c; }
      .spbody .row { gap:5px; margin-top:6px; }
      .spbody .row button.act { padding:6px 8px; font-size:11.5px; }
      .fee-grid { gap:4px; margin-top:4px; }
      .fee-tile { padding:5px 6px; background:#141e29; border-color:#233241; }
      .fee-tile::after { display:none; }
      .fee-tile .k { font-size:9px; color:#7f91a0; }
      .fee-tile .v { margin-top:1px; font-size:12px; }
      .fee-bar { height:6px; margin:6px 0 2px; }
      .fee-note { font-size:9.5px; line-height:1.45; color:#718291; }
      .fee-itemname { margin-bottom:4px; font-size:10.5px; color:#c2d3e0; white-space:nowrap;
        overflow:hidden; text-overflow:ellipsis; }
      .fee-itemname span { color:#c9a94a; font-size:9.5px; }
      .acct-grid.three { grid-template-columns:repeat(3,1fr); }
      .spbody #feeSample > .fee-note:first-child { margin-bottom:4px; font-size:10.5px; }
      .spbody .toolrow { margin-top:3px; }
      .spbody .toolrow select { padding:5px 7px; font-size:11.5px; }
      .spbody label { margin:6px 0 3px; font-size:10px; }
      .spbody input { padding:5px 6px; font-size:11.5px; }

      /* 市场详情：保留 8 个核心字段，减少说明文字 */
      .dbody { padding:10px 12px 12px; }
      .dtop { gap:10px; }
      .dtop .dimg { width:64px; height:64px; flex-basis:64px; }
      .dtop .dname { font-size:13px; }
      .dtop .dprice { font-size:17px; }
      .dgrid { grid-template-columns:repeat(4,1fr); gap:4px; margin-top:7px; }
      .dcell { padding:6px 7px; background:#141e29; border-color:#233241; }
      .dcell .k { font-size:9px; }
      .dcell .v { font-size:11.5px; }
      .dacts { margin-top:8px; gap:5px; }
      .dacts button.act, .dacts a.act { padding:6px 7px; font-size:11px; }
      .dnote { margin-top:5px; font-size:9.5px; color:#667887; }

      /* 账号抽屉与倒余额：更少文字、更清晰的卡片层级 */
      .side { width:min(460px,100vw); background:#141d28; }
      .side::before { width:2px; background:#417a9b; }
      .side .shead { padding:9px 11px; background:#111821; }
      .side .shead b { font-size:14px; }
      .shead .smini { padding:3px 6px; font-size:10px; }
      .side .tabs { background:#151f2a; border-bottom-color:#263647; }
      .side .tabs button { padding:8px 4px; font-size:11px; color:#829bb0; }
      .side .tabs button.on { background:#1b2b3b; }
      .side .sbody { padding:10px 12px 14px; }
      .smini { background:#1c2b3a; border-color:#2a3b4c; color:#a7bdce; padding:4px 7px; }
      .smini:hover { background:#25394c; border-color:#3c5d77; }
      .acct-card { position:relative; padding:8px 9px; gap:8px; background:#17212d;
        border-color:#263646; border-radius:2px; }
      .acct-card img, .acct-card .ava-fb { width:36px; height:36px; flex:0 0 36px; border-color:#36566d; }
      .acct-meta { min-width:0; flex:1; }
      .acct-card .nm { font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .acct-card .sub { display:flex; align-items:center; gap:4px; margin-top:2px; font-size:10px; color:#8092a2; }
      .acct-bal { text-align:right; flex:0 0 auto; }
      .acct-bal span { display:block; font-size:9px; color:#7d8f9f; }
      .acct-bal b { display:block; margin-top:1px; font-size:13px; color:var(--lime); font-variant-numeric:tabular-nums; }
      .acct-grid { grid-template-columns:repeat(2,1fr); gap:5px; margin-top:6px; }
      .acct-tile { padding:6px 8px; background:#141e29; border-color:#233241; }
      .acct-tile::before { width:2px; background:#33566f; }
      .acct-tile .k { font-size:9.5px; color:#7f91a0; }
      .acct-tile .v { margin-top:1px; font-size:13px; }
      .side-actions { display:flex; gap:5px; margin-top:7px; }
      .side-actions button.act { flex:1; padding:6px 8px; font-size:11px; }
      .sfilter { gap:5px; margin:6px 0; font-size:10px; color:#8899a8; }
      .spsec { font-size:9.5px; color:#7893a7; margin:8px 0 4px; }
      .srow { padding:5px 6px; gap:6px; background:#17212d; border-color:#233241; margin-bottom:4px; }
      .srow .ic { width:26px; height:26px; flex-basis:26px; background:#131d28; border-color:#2a3b4c; }
      .srow .nm { font-size:11px; }
      .srow .mt { font-size:9.5px; color:#7f91a0; line-height:1.45; }

      .arbcfg { margin-bottom:6px; padding:7px 8px; background:#17212d; border-color:#263646; border-radius:3px; }
      .arbtip { margin-bottom:5px; padding:4px 6px; background:#162633; border-color:#29485d;
        font-size:9.5px; line-height:1.4; color:#9fbdd2; }
      .arbfield { padding:4px 0; }
      .arbfield + .arbfield { border-top:1px solid #202e3d; margin-top:3px; padding-top:6px; }
      .arbline { gap:5px; margin-top:0; font-size:10px; color:#8fa8ba; }
      .arbline b { font-size:10.5px; color:#dbe9f5; }
      .arbstate { padding:0 4px; font-size:8.5px; line-height:1.5; }
      .arblinks { margin-left:auto; display:flex; gap:6px; }
      .arblinks a { font-size:9.5px; }
      .arbcfg .row { margin-top:4px; gap:4px; }
      .arbinputrow { display:flex; gap:4px; margin-top:4px; align-items:center; }
      .arbinputrow input { flex:1; min-width:0; padding:4px 6px; height:25px;
        background:#111a24; border-color:#263748; font-size:10px; }
      .arbinputrow .smini { flex:0 0 auto; padding:3px 7px; font-size:10px; }
      .arbfoot { display:flex; align-items:center; gap:4px; margin-top:6px; padding-top:5px;
        border-top:1px solid #202e3d; }
      .arbfoot .smini { padding:3px 6px; font-size:9.5px; }
      .arbmsg { font-size:9.5px; margin-left:2px; }
      .arbnote { font-size:9px; line-height:1.4; margin-top:4px; color:#6f8495; }
      .arbbar { display:flex; flex-direction:column; gap:5px; margin:6px 0 4px; }
      .arbbar-l1, .arbbar-l2 { display:flex; align-items:center; flex-wrap:wrap; gap:4px; min-width:0; }
      .arbbar input[type=search] { flex:1; min-width:0; padding:4px 6px; height:26px;
        background:#111a24; border-color:#263748; font-size:10.5px; }
      .arbbar select { padding:3px 4px; height:26px; background:#111a24; border-color:#263748;
        font-size:10px; color:#c7d5e0; }
      #arb_filter { max-width:96px; }
      #arb_sort { flex:0 0 78px; height:24px; }
      .arbbar-l2 .arbnum { display:flex; align-items:center; gap:2px; font-size:9px;
        color:#8296a7; white-space:nowrap; min-width:0; }
      .arbbar-l2 .arbnum input { width:42px; height:22px; padding:2px 3px; text-align:center;
        background:#111a24; border-color:#263748; font-size:9.5px; }
      .arbicobtn { width:24px; height:24px; padding:0; display:flex; align-items:center;
        justify-content:center; font-size:13px; color:#9db5c7; }
      .arbmsg#arbts { margin-left:auto; font-size:9px; color:#6c8090; white-space:nowrap; }
      .arbcaption { margin:5px 0 3px; font-size:9px; line-height:1.35; color:#6f8495; }
      .arbhead, .arbrow { grid-template-columns:minmax(0,1fr) 66px 70px 44px; gap:5px; }
      .arbhead { padding:3px 4px; font-size:9px; color:#7e98ac; }
      .arbhead .num { text-align:right; }
      .arbrow { padding:5px 4px; border-bottom-color:#1d2a37; align-items:center; }
      .arbrow .an { gap:6px; }
      .arbrow .arbico { width:28px; height:28px; flex:0 0 28px; background:#111a24; border-color:#243443; }
      .arbrow .anm { font-size:10.5px; color:#d4e2ee; }
      .arbrow .antxt small { margin-top:1px; font-size:8.5px; color:#718696; }
      .arbrow .acell { display:flex; flex-direction:column; align-items:flex-end; line-height:1.2; min-width:0; }
      .arbrow .acell .av { font-size:10.5px; color:#dbe9f5; font-weight:500;
        font-variant-numeric:tabular-nums; white-space:nowrap; }
      .arbrow .acell small { margin-top:1px; font-size:8px; color:#6f8190; white-space:nowrap; }
      .arbrow .rat { font-size:11px; color:#c7d5e0; font-variant-numeric:tabular-nums; }
      .arbrow .rat.good { color:var(--lime); }
      .arbempty { padding:18px 8px; text-align:center; color:#728493; font-size:10.5px; line-height:1.6; }
      .arbempty b { color:#b8ccdc; font-weight:500; }
      @media (max-width:520px) {
        .listhead .sortsel { width:82px; }
        .arbhead, .arbrow { grid-template-columns:minmax(0,1fr) 62px 66px 42px; gap:4px; }
        .arbhead { font-size:8.5px; }
        .arbrow .anm { font-size:10px; }
      }
      /* ===== v1.5.2：钱包币种标识与人民币参考价 ===== */
      .cnyref { color:#8fa6b8; font-size:9.5px; line-height:1.3; font-weight:400;
        font-variant-numeric:tabular-nums; white-space:nowrap; }
      .cnyref:empty { display:none; }
      .status .acct .sub { flex-wrap:wrap; row-gap:1px; white-space:normal; overflow:visible; }
      .status .acct .sub > span { white-space:nowrap; }
      .curcode { padding:0 4px; border:1px solid #2e4a60; border-radius:2px; color:#9ccbe8;
        background:#182a39; font-size:9.5px; font-weight:600; line-height:14px; letter-spacing:.2px; }
      .wallet .cnyref.inline { margin-left:4px; padding-left:5px; border-left:1px solid #2c4154;
        color:#a9bccb; font-weight:500; font-size:10px; }
      .card .cnyref.cardcny { margin-top:0; margin-bottom:1px; font-size:9.5px; color:#8ba4b7; }
      .fee-tile .cnyref { margin-top:1px; font-size:9px; color:#7f97a9; }
      .feesum { margin-top:4px; padding-top:3px; border-top:1px solid #253646; font-size:10px;
        color:#9db2c3; white-space:normal; }
      .ctotsub { margin-top:3px; font-size:10.5px; color:#9db2c3; white-space:normal; }
      .dprice-cny { margin-top:1px; font-size:10.5px; color:#93aec1; }
      .acct-bal small.cnyref { display:block; margin-top:0; font-size:9px; color:#8ba4b6; text-align:right; }
      .acct-tile .cnyref { margin-top:1px; font-size:9px; color:#8299aa; }
      .srow .mt .cnyref { display:block; font-size:9px; color:#849cae; }
      .hd .iconbtn#acctbtn, .hd .iconbtn#setbtn { font-size:14px; color:#8fa8ba; }
      .hd .iconbtn#acctbtn svg { display:block; width:14px; height:14px; }
      .hd .iconbtn#acctbtn:hover:not(:disabled) { color:#d5e5f2; }
      .hd .iconbtn#setbtn:hover:not(:disabled) { color:#d5e5f2; }
      .hd .iconbtn#setbtn.on { color:#b6e019; border-color:#3f5214; background:#1b2615; }

      /* 底部出售抽屉：定价入口与费用详情 */
      .sellzone .pricingbar { display:flex; align-items:center; gap:6px; width:100%; margin:0 0 6px;
        padding:5px 8px; background:#192735; border:1px solid #2a3f52; border-radius:2px;
        color:#b8cfdf; font-family:inherit; font-size:11px; line-height:1.2; cursor:pointer; text-align:left; }
      .sellzone .pricingbar:hover { background:#203247; border-color:#3d617c; }
      .sellzone .pricingbar .pbar-ico { color:#78b6de; font-size:11px; }
      .sellzone .pricingbar .pbar-lbl { color:#d6e4ef; font-weight:600; }
      .sellzone .pricingbar .pchip { color:var(--lime); font-weight:600; font-variant-numeric:tabular-nums; }
      .sellzone .pricingbar .pbar-more { margin-left:auto; color:#7f97a9; font-size:10px; }
      .sellzone .pricingbar:focus-visible { outline:none; border-color:var(--blue); }

      /* 设置抽屉 */
      .set-side { width:min(400px,100vw); }
      .set-side .sbody { padding:10px 11px 14px; }
      .setsec { background:#101a25; border:1px solid #223247; border-radius:2px;
        padding:8px 10px 9px; margin-bottom:8px; }
      .setsec-ttl { margin-bottom:4px; font-size:9.5px; color:#7690a4; letter-spacing:.45px; }
      .setrow { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:5px 0; }
      .setrow + .setrow { border-top:1px solid #1b2938; }
      .setrow label, .setrow .setlabel { flex:0 0 auto; margin:0; font-size:11px; font-weight:500;
        letter-spacing:0; color:#c3d4e2; }
      .setrow select, .setrow input { flex:1; min-width:0; max-width:190px; padding:4px 6px;
        font-size:11px; background:#0e1621; color:#dbe9f5; border:1px solid #2a3f52;
        border-radius:2px; font-family:inherit; box-shadow:none; }
      .setrow input#cursym { max-width:96px; flex:0 0 96px; text-align:center; }
      .setrow select:focus, .setrow input:focus { outline:none; border-color:var(--blue); }
      .curratein-wrap { display:flex; align-items:center; gap:5px; flex:1; justify-content:flex-end;
        font-size:10.5px; color:#8fa6b8; white-space:nowrap; }
      .curratein-wrap input { flex:0 0 84px; width:84px; max-width:84px; }
      .sethint { margin:4px 0 2px; font-size:10px; line-height:1.45; color:#7f95a7; }
      .curcustom { margin:4px 0 6px; padding:3px 7px 7px; background:#0d161f;
        border:1px solid #263b4d; border-radius:2px; }
      .curcustom .setrow { padding:4px 0; }
      .curcustom .setrow + .setrow { border-top:0; }
      .setrow-actions { display:flex; gap:6px; align-items:center; margin-top:3px; }
      .setrow-actions .act { padding:5px 10px; font-size:11px; }
      .set-side .updatebar { margin:6px 0 0; font-size:10.5px; }
      @media (max-width:520px) {
        .sellzone .pricingbar .pbar-more { display:none; }
      }
    </style>
    <button class="fab" id="fab" title="SIM · Steam Inventory Manager" aria-label="打开 SIM 批量出售面板"><img src="data:image/png;base64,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" width="56" height="56" alt="" aria-hidden="true" style="pointer-events:none;display:block"></button>
    <div class="panel" id="panel">
      <div class="hd">
        <div class="ttl"><span class="mark">S</span><b>SIM</b>
          <span class="bsub">STEAM INVENTORY MANAGER</span><small id="ver"></small></div>
        <div class="hdacts">
          <button class="iconbtn" id="acctbtn" title="账号中心" aria-label="账号中心"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1.1"/><path d="M4.7 5h6.6M4.7 8h6.6M4.7 11h6.6"/></svg></button>
          <button class="iconbtn" id="setbtn" title="设置" aria-label="设置">⚙</button>
          <button class="x" id="x" aria-label="关闭">×</button>
        </div>
      </div>
      <div class="body">
        <div class="status" id="status" title="点击：打开所选游戏库存页 / 登录 Steam">检测登录态…</div>
        <!-- v1.0.8：登录/开库存页已融入状态卡点击与自动探测；按钮保留供内部与测试调用，UI 隐藏 -->
        <button class="act hidden" id="loginbtn">检测登录态…</button>

        <div class="quick">
          <select id="game" title="库存分类">
            <option value="">检测库存分类…</option>
          </select>
          <!-- v1.0.8：抓库存/抓底价已并入自动流程（开库存页自动抓库存、应用筛选自动抓底价）。
               保留隐藏按钮仅供引擎内部与自动化测试调用，主界面不再展示。 -->
          <button class="act hidden" id="inv" title="重新抓取当前游戏的库存">抓库存</button>
          <button class="act hidden" id="price" title="抓取可售物品的市场底价">抓底价</button>
          <!-- v1.1.5：抓价中断/抓不全后的可见续抓入口。自动化隐藏了「抓底价」按钮，
               剩余件此前只能靠藏起来的「应用筛选」补抓，用户无从发现。此按钮仅当有
               未取到的可售件时出现，点击后引擎命中缓存、只请求未取到的物品。 -->
          <button class="act resume hidden" id="resumeprice" title="补抓上次未取到的底价">续抓剩余</button>
          <button class="act filterbtn" id="filterbtn" title="筛选 / 定价"><span class="ico">⚙</span><span class="lbl">筛选</span></button>
        </div>
        <div class="progress hidden" id="progress"><div class="fill" id="progressfill"></div><div class="lab" id="progresslab"></div></div>

        <div class="drawer hidden" id="drawer">
          <div class="dttl"><span data-i18n-src="筛选">筛选</span><button class="logtoggle" id="drawerclose" title="收起 ×" aria-label="收起">×</button></div>
          <label for="catfilter">分类</label>
          <select id="catfilter" aria-label="分类">
            <option value="all">全部物品</option>
            <option value="case">仅武器箱</option>
            <option value="notcase">排除武器箱</option>
            <option value="fav">仅收藏</option>
          </select>
          <div class="chinline">
            <label class="mini" for="hideunsellable"><input type="checkbox" id="hideunsellable" checked><span data-i18n-src="隐藏不可售">隐藏不可售</span></label>
            <label class="mini" for="hidepriceless"><input type="checkbox" id="hidepriceless" checked><span data-i18n-src="隐藏无底价">隐藏无底价</span></label>
          </div>
          <div class="row hidden" id="customrow">
            <div><label for="appid">appid</label><input id="appid" type="number" value="730" min="1"></div>
            <div><label for="ctx">contextid</label><input id="ctx" type="number" value="2" min="1"></div>
          </div>
          <div class="applyrow">
            <button class="act" id="filterapply" title="应用筛选并收起">应用筛选</button>
          </div>
        </div>
        <div class="sum" id="sum" style="display:none"></div>

        <div id="pickarea" class="hidden">
          <div class="hd2 listhead">
            <span class="hd2-ico">▦</span>
            <span class="hd2-ttl" data-i18n-src="待售物品">待售物品</span>
            <span class="cnt">
              <span class="stat-pill"><b id="kindcnt">0</b> <span data-i18n-src="种">种</span></span>
              <span class="stat-pill"><b id="itemcnt">0</b> <span data-i18n-src="件">件</span></span>
              <span class="stat-pill sel"><b class="selc" id="selcnt">0</b> <span data-i18n-src="选">选</span></span>
            </span>
            <span class="hide" id="hidetip"></span>
            <span class="selops">
              <button id="favonly" type="button" title="仅看收藏 / Favorites only" aria-label="仅看收藏">★</button>
              <button id="selall" type="button" title="全选" aria-label="全选">✓</button>
              <button id="selnone" type="button" title="清空" aria-label="清空">✕</button>
            </span>
            <select id="sortby" class="sortsel" title="排序" aria-label="排序">
              <option value="default">默认排序</option>
              <option value="price_desc">价格从高到低</option>
              <option value="price_asc">价格从低到高</option>
            </select>
          </div>
          <div class="grid" id="grid"></div>
        </div>

        <div class="logwrap">
          <button class="logtoggle" id="logtoggle">日志 ▾</button>
          <div class="log" id="log">就绪。</div>
        </div>

        <div class="sellzone" id="sellzone">
          <button type="button" class="pricingbar" id="pricingbtn" title="定价与费用详情"><span class="pbar-ico">◈</span><span class="pbar-lbl" data-i18n-src="定价">定价</span><span class="pchip" id="pricingchip">−0</span><span class="pbar-more" data-i18n-src="费用详情 ›">费用详情 ›</span></button>
          <div class="row">
            <button class="act sell" id="sellsel" disabled><span data-i18n-src="出售选中">出售选中</span> · <span id="sellcnt">0</span></button>
            <button class="act stop hidden" id="stop" disabled title="停止当前操作">■</button>
          </div>
        </div>
      </div>
    </div>
    <!-- v1.5：确认上架弹窗（自家紧凑布局，支持逐项微调买家价） -->
    <div class="cmask hidden" id="cmask">
      <div class="cbox" id="cbox" role="dialog" aria-modal="true" aria-labelledby="cfmtitle">
        <div class="chead"><b id="cfmtitle">确认上架</b><button type="button" class="cx" id="cfmx" aria-label="关闭">×</button></div>
        <div class="cbody">
          <div class="csum" id="cfmsum"></div>
          <div class="cbase" id="cfmbase"></div>
          <div class="cheadrow"><span>物品</span><span>件</span><span>买家价</span><span>到手</span></div>
          <div id="cfmlist"></div>
          <div class="cnote" id="cfmnote">部分上架可能需在手机端确认</div>
        </div>
        <div class="cfoot">
          <button type="button" class="act" id="cfmcancel">取消</button>
          <button type="button" class="act sell" id="cfmok">上架出售</button>
        </div>
      </div>
    </div>
    <!-- v1.5 Beta：出售二级面板（压价/费用明细/初始价 → 手续费 → 到手价） -->
    <div class="submask hidden" id="sellmask">
      <div class="spbox" id="sellpanel" role="dialog" aria-modal="true">
        <div class="sphead"><span><span class="geo-hex"></span><span id="sptitle">出售与压价</span></span><button type="button" class="spx" id="spx" aria-label="关闭">×</button></div>
        <div class="spbody">
          <div class="spsec" id="sp_target">定价对象：有底价物品</div>
          <div class="pricebar" id="pricebar">
            <span class="pbl" data-i18n-src="压价">压价</span>
            <button type="button" class="pstep" id="underdec" title="少压一个最小单位">−</button>
            <input id="underamt" type="number" min="0" step="0.01" value="0" inputmode="decimal" aria-label="压价金额">
            <button type="button" class="pstep" id="underinc" title="多压一个最小单位">+</button>
            <span class="pcur" id="pbcur"></span>
          </div>
          <div class="presetrow" id="presets">
            <button type="button" data-u="0">0</button><button type="button" data-u="1">+1</button>
            <button type="button" data-u="2">+2</button><button type="button" data-u="5">+5</button>
            <button type="button" data-u="10">+10</button>
          </div>
          <div class="row" style="margin-top:8px">
            <button class="act" id="preview" title="按当前定价模式预览全部卡片价格">预览定价</button>
            <button class="act sell" id="sp_open_confirm" title="打开确认上架弹窗">确认出售选中</button>
          </div>
          <div class="spsec" data-i18n-src="费用明细">费用明细</div>
          <div id="feePreview"></div>
          <div class="spsec" data-i18n-src="单件示例">单件示例</div>
          <div id="feeSample"><div class="fee-note">选择有底价物品或抓取底价后显示逐项费用。</div></div>
          <div class="spsec" data-i18n-src="定价模式">定价模式</div>
          <div class="toolrow">
            <select id="mode">
              <option value="undercut">跟随市场最低价（压价）</option>
              <option value="fixed">固定到手价</option>
            </select>
            <input id="under" type="hidden" value="0">
          </div>
          <div class="row hidden" id="fixedrow">
            <div><label for="fixedp">固定到手价（最小单位）</label><input id="fixedp" type="number" value="100" min="1"></div>
            <div><label for="minr">最低到手（最小单位）</label><input id="minr" type="number" value="0" min="0"></div>
          </div>
          <div class="row hidden" id="minrow"><div><label for="minr2">最低到手（最小单位）</label><input id="minr2" type="number" value="0" min="0"></div><div></div></div>
        </div>
      </div>
    </div>

    <!-- v1.5 Beta：物品市场详情弹窗 -->
    <div class="dmask hidden" id="detailmask">
      <div class="dbox" id="detailbox" role="dialog" aria-modal="true">
        <div class="dhead"><span><span class="geo-hex"></span><span id="dtitle">市场详情</span></span><button type="button" class="spx" id="dx" aria-label="关闭">×</button></div>
        <div class="dbody" id="dbody"></div>
      </div>
    </div>

    <!-- v1.5 Beta：头像旁账号抽屉（账号 / 交易记录 / 收藏） -->
    <div class="side" id="side">
      <div class="shead"><b><span class="geo-hex"></span><span id="sideTitle">账号</span></b>
        <div class="shead-actions">
          <button type="button" class="smini" id="srefresh" title="刷新" aria-label="刷新">↻</button>
          <button type="button" class="spx" id="sx" aria-label="关闭">×</button>
        </div>
      </div>
      <div class="tabs" id="sidetabs">
        <button type="button" data-tab="account" class="on">账号</button>
        <button type="button" data-tab="history">交易记录</button>
        <button type="button" data-tab="arb">倒余额</button>
          <button type="button" data-tab="fav">收藏</button>
      </div>
      <div class="sbody" id="sidebody"></div>
    </div>

    <!-- v1.5.2：统一设置抽屉（价格显示单位 / 窗口模式 / 语言 / 更新） -->
    <div class="side set-side" id="setdrawer">
      <div class="shead"><b><span class="geo-hex"></span><span data-i18n-src="设置">设置</span></b>
        <div class="shead-actions"><button type="button" class="spx" id="setx" aria-label="关闭">×</button></div>
      </div>
      <div class="sbody" id="setbody">
        <div class="setsec">
          <div class="setsec-ttl" data-i18n-src="显示">显示</div>
          <div class="setrow"><label for="cursel" data-i18n-src="价格显示单位">价格显示单位</label><select id="cursel"></select></div>
          <div class="sethint" id="currate"></div>
          <div class="curcustom hidden" id="curcustom">
            <div class="setrow"><label for="cursym" data-i18n-src="单位符号">单位符号</label><input id="cursym" type="text" maxlength="6" placeholder="¥"></div>
            <div class="setrow"><label for="curratein" data-i18n-src="自定义汇率">自定义汇率</label><span class="curratein-wrap"><span id="curbase">1 UAH =</span><input id="curratein" type="number" min="0" step="0.0001" inputmode="decimal"></span></div>
            <div class="setrow-actions"><button type="button" class="act" id="curapply" data-i18n-src="应用">应用</button><button type="button" class="smini" id="curreset" data-i18n-src="恢复钱包原币">恢复钱包原币</button></div>
          </div>
          <div class="sethint" data-i18n-src="仅影响显示换算，实际挂牌与结算仍使用钱包币种。">仅影响显示换算，实际挂牌与结算仍使用钱包币种。</div>
          <div class="setrow"><span class="setlabel" data-i18n-src="窗口模式">窗口模式</span><button type="button" class="smini" id="modebtn">切换全屏</button></div>
        </div>
        <div class="setsec">
          <div class="setsec-ttl" data-i18n-src="界面与更新">界面与更新</div>
          <div class="setrow"><span class="setlabel" data-i18n-src="界面语言">界面语言</span><button type="button" class="smini" id="lang">中文</button></div>
          <div class="setrow"><span class="setlabel" data-i18n-src="版本更新">版本更新</span><button type="button" class="smini" id="upd" data-i18n-src="检查更新">检查更新</button></div>
          <div class="updatebar hidden" id="updatebar"></div>
        </div>
      </div>
    </div>
  `;

  const $ = (id) => shadow.getElementById(id);
  const logEl = $('log');
  const REPO = 'azurer0xy/SIM-steam-inventory-manager';
  const RELEASES_URL = 'https://github.com/' + REPO + '/releases';
  let items = [];
  let allStacks = [];            // 全部物品的堆叠（不受筛选/隐藏开关影响，供选中集合计算）
  let stacks = [];               // 当前展示的堆叠（每组含 items[] 与 count）
  const selected = new Set();    // 已勾选的堆叠 key（跨重渲染保持）
  const qtyMap = new Map();      // 每种自定义出售数量（key → N；缺省=全部）
  let hiddenInfo = { total: 0, hidden: 0, reasons: {} }; // 引擎层过滤统计
  let pricesLoaded = false;      // 未抓底价前不隐藏「无市场价」，避免误导
  let autoPriceDone = false;     // 筛选确认后只自动抓一次底价，换库存时重置
  let selling = false;
  let busy = false;              // 抓库存 / 出售等全局互斥操作
  let pricing = false;           // 底价抓取中（不锁筛选、选择与出售提交）
  let priceRunToken = 0;         // 抓价代次：切换游戏/中止后旧回调不得覆盖新界面
  let activePricePromise = null; // 当前抓价 Promise，切换游戏时先中止并等待其收口
  let sortMode = 'default';      // 待售物品排序：default / price_desc / price_asc
  let statusOk = false;
  let statusSeq = 0;             // checkStatus 异步竞态保护
  // v1.1.5 自动化续抓兜底状态：
  //   autoResumeTries —— 本轮库存已自动补抓的次数（上限 AUTO_RESUME_MAX），防止无限循环；
  //   abortAutoResume  —— 用户点「停止」后置位，取消已安排的自动补抓、尊重用户中止意图；
  //   autoResumeTimer  —— 待执行的补抓定时器句柄，换库存/停止时清除。
  const AUTO_RESUME_MAX = 2;
  let autoResumeTries = 0;
  let abortAutoResume = false;
  let autoResumeTimer = null;
  let resumeOnVisible = false;
  // v1.3.1：后台缓存预取 / 多标签前台抓价租约状态
  const PAGE_ID = 'page-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  let bgSeedPromise = null;
  let bgSeedAt = 0;
  let bgSeedGeneration = 0;
  let tpPrefetchState = null; // { key, at, promise } 第三方批量表预取，库存加载完即开始、抓价时直接复用
  let userStopRequested = false;
  let leasePreempted = false;
  // v1.5：确认上架弹窗上下文（打开时快照，取消/确认后清空）
  let confirmCtx = null;
  // ===== v1.5 Beta 新状态：收藏 / 本地成交台账 / 展示形态 / 市场详情 =====
  const FAV_KEY = 'sim_favorites_v1';
  const LEDGER_KEY = 'sim_sales_ledger_v1';
  let favorites = {};
  try { const raw = JSON.parse(localStorage.getItem(FAV_KEY) || '{}'); if (raw && typeof raw === 'object') favorites = raw; } catch (e) { favorites = {}; }
  let salesLedger = [];
  try { const raw = JSON.parse(localStorage.getItem(LEDGER_KEY) || '[]'); if (Array.isArray(raw)) salesLedger = raw; } catch (e) { salesLedger = []; }
  let viewMode = (() => { try { return localStorage.getItem('sim_view_mode') === 'full' ? 'full' : 'float'; } catch (e) { return 'float'; } })();
  let detailCtx = null; // 当前详情弹窗 { stack, data, loading }
  let sideTab = 'account';
  let sideOpen = false;
  const DETAIL_CACHE = new Map();
  let accountRemote = { loading: false, items: [], error: '', ts: 0, total: 0 };
  let accountSnap = null;
  let historyFilter = 'all';
  { const vm = (window.SteamSeller && window.SteamSeller.meta) || {};
    const ch = vm.channel ? (' ' + String(vm.channel).charAt(0).toUpperCase() + String(vm.channel).slice(1)) : '';
    $('ver').textContent = 'v' + (vm.version || '1.5') + ch; }

  // ---- v1.0.8 中英双语 ----
  // 规范：代码里一律写中文源串；L() 按当前语言翻译。静态节点在初始化时记录原文，
  // 切换语言时统一重新套用，避免二次翻译把英文当中文源。
  const I18N_PAIRS = [
    ['检查更新', 'Check updates'], ['切换语言', 'Switch language'],
    ['检测登录态…', 'Checking login…'], ['探测登录态…', 'Detecting session…'],
    ['去 Steam 登录', 'Sign in to Steam'], ['打开所选游戏的库存页', 'Open inventory page'],
    ['✓ 已登录：打开库存页', '✓ Signed in: Open inventory'], ['等待登录中…', 'Waiting for sign-in…'],
    ['抓库存', 'Load inventory'], ['抓底价', 'Fetch prices'],     ['筛选 ▾', 'Filters ▾'], ['筛选', 'Filters'],
    ['筛选与定价', 'Filters & pricing'], ['收起 ×', 'Collapse ×'], ['应用筛选', 'Apply'],
    ['分类', 'Category'], ['检测库存分类…', 'Detecting inventories…'],
    ['物品类型', 'Item type'], ['稀有度', 'Rarity'], ['品质', 'Quality'],
    ['卡牌', 'Cards'], ['普通卡', 'Standard card'], ['闪卡', 'Foil card'],
    ['仅收藏', 'Favorites only'], ['武器箱', 'Cases'],
    ['自定义 appid / contextid', 'Custom appid / contextid'],
    ['仅影响显示，自动收起。', 'Display only; closes on apply.'],
    ['分类筛选（仅影响展示）', 'Category (display only)'], ['全部物品', 'All items'],
    ['仅武器箱', 'Cases only'], ['排除武器箱', 'Exclude cases'],
    ['隐藏不可售', 'Hide unsellable'], ['隐藏无底价', 'Hide no-price'],
    ['倒余额', 'Balance flip'],
    ['定价模式', 'Pricing mode'], ['费用明细', 'Fee breakdown'], ['单件示例', 'Per-item sample'],
    ['跟随市场最低价', 'Follow lowest price'],
    ['固定到手价', 'Fixed received price'], ['预览定价', 'Preview prices'],
    ['固定到手价（最小单位）', 'Fixed price (units)'], ['最低到手（最小单位）', 'Min received (units)'],
    ['筛选只影响展示，不影响出售集合。确认后自动收起。',
      'Filters affect display only, never the sell set. The drawer closes on apply.'],
    ['排序', 'Sort'], ['默认排序', 'Default order'],
    ['价格从高到低', 'Price: high → low'], ['价格从低到高', 'Price: low → high'],
    ['待售物品（同种已堆叠）', 'Items for sale (stacked)'],
    ['待售物品', 'Items'], ['出售选中', 'Sell selected'],
    ['一键出售选中（', 'Sell selected ('], ['停止', 'Stop'], ['件）', ' items)'],
    ['日志 ▾', 'Log ▾'], ['展开日志 ▾', 'Show log ▾'], ['收起日志 ▴', 'Hide log ▴'], ['就绪。', 'Ready.'],
    ['读取中', 'Loading'], ['计算中', 'Computing'], ['待处理', 'Pending'],
    ['无市场价', 'No market'], ['未取到价（重试抓底价）', 'Price not fetched (retry)'],
    ['本种无底价', 'No price'], ['本种已取到价', 'Price ready'], ['本种未取到价', 'Price missing'],
    ['出售本种', 'Sell this stack'], ['出售本种 ×', 'Sell this stack ×'], ['/ 件', '/ item'],
    ['已自动隐藏 ', 'Auto-hidden '], [' 件', ' items'], [' 种 / ', ' kinds / '],
    ['共 ', 'Total '], [' 件可售', ' items sellable'], ['已选 ', 'Selected '],
    ['全选', 'All'], ['清空', 'Clear'], ['预览：', 'Preview: '],
    [' 件可上架 / ', ' items listable / '], [' 件跳过', ' items skipped'],
    ['预计到手 ', 'Est. received '], ['买家挂牌 ', 'Buyer listing '],
    ['正在检查更新…', 'Checking for updates…'], ['已是最新版本 ', 'Up to date '],
    ['发现新版本 ', 'New version '], ['查看更新 →', 'View update →'],
    ['手动查看', 'View manually'], ['检查更新：', 'Update check: '],
    ['检查失败：', 'Check failed: '], ['检查更新失败：', 'Update check failed: '],
    ['当前 v', 'current v'], ['开始批量出售', 'Starting batch sale '],
    ['完成：成功 ', 'Done: success '], ['失败 ', ' failed '], ['跳过 ', ' skipped '],
    ['库存失败：', 'Inventory failed: '], ['底价失败：', 'Prices failed: '],
    ['本种暂无有底价的可售物品', 'No priced sellable items in this stack'],
    ['请先抓库存和底价', 'Load inventory and prices first'],
    ['请先抓库存', 'Load inventory first'],
    ['请先勾选有底价的可售物品', 'Select priced sellable items first'],
    ['暂无有市场价的物品，请先抓底价', 'No priced items. Fetch prices first.'],
    ['抓取库存 ', 'Loading inventory '], ['抓取 ', 'Fetching '],
    ['件底价…', ' prices…'], ['底价进度 ', 'Price progress '],
    ['底价完成', 'Prices done'], ['底价结束', 'Prices finished'], ['底价已中止', 'Prices aborted'],
    ['有市场价 ', 'with market price '], ['无市场数据 ', 'no market data '],
    ['仍未取到 ', 'still missing '], ['件有市场价', ' items with market price'],
    ['其中 ', 'including '], ['件市场明确无挂单', ' items with no listings'],
    ['价格缓存 5 分钟有效，过期后重抓即为最新价。', 'Prices cached 5 min; expired prices are re-fetched.'],
    ['已发送停止请求…', 'Stop requested…'], ['已发送自动抓取请求…', 'Auto-fetch requested…'],
    ['自动', 'Auto '], ['检测到所选游戏库存页，自动抓取库存；底价将在应用筛选后自动抓取…',
      'Selected game inventory detected. Loading inventory; prices will load after you apply filters…'],
    ['筛选已确认，自动抓取底价…', 'Filters applied, loading prices automatically…'],
    ['筛选已确认，补抓未取到的底价…', 'Filters applied, fetching missing prices…'],
    ['再点「抓底价」只补抓剩余物品。', 'Click "Fetch prices" again to fetch the missing ones.'],
    ['续抓剩余', 'Resume remaining'], ['补抓上次未取到的底价', 'Fetch prices still missing from last run'],
    ['点「续抓剩余」只补抓未取到的物品。', 'Click "Resume remaining" to fetch only the missing ones.'],
    ['自动补抓剩余底价…', 'Auto-resuming remaining prices…'],
    ['筛选已应用：', 'Filters applied: '], ['筛选 ▴', 'Filters ▴'],
    ['已切换为中文', 'Switched to Chinese'], ['已登录 · ', 'Signed in · '],
    ['会话正常', 'Session OK'], ['手续费 ', 'Fee '], ['+ 发行商 ', '+ publisher '],
    ['状态读取失败：', 'Status read failed: '], ['Steam 玩家', 'Steam user'],
    [' · 余额 ', ' · balance '], ['余额 ', 'Balance '], ['已登录', 'Signed in'],
    ['费率与账户详情', 'Fees & account details'],
    ['浏览器已有 Steam 登录态（本页全局变量缺失），<br>点下方按钮可直接打开库存页。',
      'Steam session exists in this browser (page globals missing).<br>Use the button below to open the inventory page.'],
    ['浏览器已有 Steam 登录态（本页全局变量缺失），<br>点此状态卡可打开库存页。',
      'Steam session exists in this browser (page globals missing).<br>Click this status card to open the inventory page.'],
    ['已熔断：连续错误过多，请刷新页面后重试', 'Circuit open: too many errors. Refresh and retry.'],
    ['未登录：请先在当前页面登录 Steam', 'Not signed in: sign in to Steam first.'],
    ['缺少 sessionid：刷新 Steam 页面后重试（禁止空 sessionid 提交）',
      'Missing sessionid: refresh Steam and retry (empty sessionid is never submitted).'],
    // v1.3：引擎过滤原因 / 动态日志碎片补全（英文模式不再露出中文）
    ['不可市场出售', 'Not marketable'], ['不可交易', 'Not tradable'], ['物品信息缺失', 'Missing item info'],
    ['已按库存页地址切换到 ', 'Switched game from inventory URL: '],
    ['已开启隐藏不可售物品', 'Showing only sellable items'],
    ['已关闭隐藏（显示不可售物品）', 'Showing unsellable items too'],
    ['已开启隐藏无底价物品', 'Hiding items without a market price'],
    ['已关闭隐藏（显示无底价物品）', 'Showing items without a market price too'],
    ['分类筛选：仅显示武器箱', 'Category: cases only'],
    ['分类筛选：已排除武器箱', 'Category: cases excluded'],
    ['分类筛选：全部物品', 'Category: all items'],
    // v1.5：定价条与确认上架弹窗
    ['压价', 'Undercut'], ['在最低价基础上批量压价', 'Bulk undercut from lowest'],
    ['少压一个最小单位', 'Less by 1 unit'], ['多压一个最小单位', 'More by 1 unit'],
    ['压价金额', 'Undercut amount'], ['确认上架', 'Confirm listings'],
    ['物品', 'Item'], ['件', 'Qty'], ['买家价', 'Buyer price'], ['到手', 'You get'],
    ['最低 ', 'Low '], ['取消', 'Cancel'], ['上架出售', 'List for sale'],
    ['部分上架可能需在手机端确认', 'Some listings may need mobile confirmation'],
    ['售价无效', 'Invalid price'], ['无市场底价', 'No lowest price'],
    ['价格低于最低可上架额', 'Price below minimum'], ['低于设定的最低到手价', 'Below min received'],
    ['挂牌价低于钱包最低价', 'Below wallet minimum'], ['种', 'kinds'], ['选', 'sel'],
    // v1.7：补全属性/提示与动态文案翻译，消除英文界面残留中文
    ['库存分类', 'Inventory category'],
    ['打开 SIM 批量出售面板', 'Open SIM bulk-sell panel'],
    ['关闭', 'Close'], ['切换语言', 'Switch language'],
    ['重新抓取当前游戏的库存', 'Reload current inventory'],
    ['抓取可售物品的市场底价', 'Fetch market lows for sellable items'],
    ['筛选 / 定价', 'Filters / pricing'],
    ['按当前定价模式预览全部卡片价格', 'Preview all card prices with current pricing'],
    ['应用筛选并收起', 'Apply and collapse'],
    ['发现预发行版 ', 'Pre-release '], ['查看 →', 'View →'],
    ['预发行版本，可能不稳定；建议继续使用 ', 'Pre-release, may be unstable; keep using stable '],
    ['预发行版本，可能不稳定；不建议日常使用', 'Pre-release, may be unstable; not for daily use'],
    ['当前为预发行版，可能不稳定；建议使用 ', 'Pre-release build; may be unstable. Use stable '],
    ['当前为预发行版，可能不稳定', 'Pre-release build; may be unstable'],
    ['当前预发行版 ', 'Current pre-release '], [' 正式版', ' stable'], ['稳定版', 'stable'],
    ['高于已发布版本 ', 'is ahead of published '], ['当前 ', 'Current '],
    ['检查更新：发现预发行版 ', 'Update check: pre-release '],
    ['检查更新：当前为预发行版 ', 'Update check: current pre-release '],
    ['检查更新：当前 ', 'Update check: current '],
    ['检查更新：发现新版本 ', 'Update check: new version '], ['无版本标签', 'No version tags'],
    ['检查更新 / Check updates', 'Check updates'],
    ['点击：打开所选游戏库存页 / 登录 Steam', 'Click: open selected inventory / sign in to Steam'],
    ['勾选后可一键出售选中物品', 'Select to sell all selected items'],
    ['Steam 卡牌', 'Steam Cards'],
    ['仅影响显示', 'Display only'],
    // v1.5 Beta：新增界面文案与提示
    ['定价', 'Pricing'], ['详情', 'Details'], ['收藏', 'Favorite'], ['已收藏', 'Favorited'],
    ['取消收藏', 'Remove favorite'], ['仅收藏', 'Favorites only'], ['仅看收藏', 'Favorites only'],
    ['仅看收藏 / Favorites only', 'Favorites only'], ['查看市场详情', 'View market details'],
    ['账号抽屉：账号 / 交易记录 / 收藏', 'Account drawer: Account / History / Favorites'],
    ['账号中心', 'Account center'], ['交易记录', 'Sales history'], ['我的收藏', 'Favorites'], ['账号', 'Account'],
    ['刷新', 'Refresh'], ['Steam 历史读取失败', 'Failed to load Steam history'],
    ['出售二级面板：定价 / 压价 / 费用明细', 'Sell panel: pricing / undercut / fee breakdown'],
    ['切换浮窗/全屏 / Floating or fullscreen', 'Floating or fullscreen'],
    ['切换浮窗或全屏', 'Toggle floating or fullscreen'], ['切换为全屏 / Fullscreen mode', 'Switch to fullscreen'],
    ['切换回浮窗 / Floating mode', 'Switch to floating'], ['切换为全屏', 'Switch to fullscreen'],
    ['切换回浮窗', 'Switch to floating'], ['已切换为全屏模式', 'Switched to fullscreen mode'],
    ['已切换为浮窗模式', 'Switched to floating mode'],
    ['初始最低价', 'Initial lowest'], ['上架挂牌价', 'Listing price'], ['手续费合计', 'Total fees'],
    ['卖家到手价', 'Seller net'], ['可售件数', 'Sellable items'], ['挂牌总额', 'Total listing'],
    ['预计到手', 'Est. net'], ['初始价', 'Initial'], ['发行商费', 'Publisher fee'],
    ['压价金额', 'Undercut amount'], ['出售与压价', 'Sell & undercut'],
    ['定价对象：有底价物品', 'Pricing target: priced items'], ['定价对象：', 'Pricing target: '],
    ['全部有底价物品', 'All priced items'], ['预览全部', 'Preview all'], ['确认出售选中', 'Confirm selected'],
    ['费用明细 · 初始价 → 手续费 → 到手价', 'Fee breakdown · initial → fees → net'],
    ['本次费用预览（首种示例）', 'Sample fee preview'], ['选择有底价物品或抓取底价后显示逐项费用。', 'Select a priced item or fetch prices to see the breakdown.'],
    ['综合费率约 ', 'Effective fee ~'], ['绿色=到手 / 蓝=Steam 费 / 金=发行商费', 'green=net / blue=Steam / gold=publisher'],
    ['到手 / Steam 手续费 / 发行商费', 'net / Steam fee / publisher fee'],
    ['费用按 Steam 手续费 + 游戏发行商费（含取整规则）自动计算；上架提交的是卖家到手价，Steam 会在此基础上加手续费显示为买家价。', 'Fees follow Steam fee + game publisher fee (including rounding); the submitted price is the seller net and Steam adds fees for the buyer price.'],
    ['跟随市场最低价（压价）', 'Follow market low (undercut)'], ['固定到手价', 'Fixed net price'],
    ['固定到手价（最小单位）', 'Fixed net (minor units)'], ['最低到手（最小单位）', 'Min net (minor units)'],
    ['正在读取市场行情…', 'Loading market data…'], ['加载中', 'Loading'], ['行情读取失败', 'Failed to load market data'],
    ['市场详情', 'Market details'], ['24h 涨跌', '24h change'], ['7日', '7d'], ['30日', '30d'], ['30日涨跌', '30d change'], ['30日区间', '30d range'], ['30日成交量', '30d volume'],
    ['当前最低价', 'Current lowest'], ['最高求购价', 'Highest buy order'], ['求购数量', 'Buy order qty'],
    ['日成交量', 'Daily volume'], ['在售挂单', 'Active listings'], ['最低在售档', 'Best sell level'],
    ['中位价', 'Median price'], ['更新时间', 'Updated'], ['刷新行情', 'Refresh quotes'],
    ['Steam 市场', 'Steam Market'], ['求购', 'Buy'], ['量', 'Vol'], ['区间最低 ', 'Low '], ['最高 ', 'High '],
    ['暂无历史走势 · 当前 ', 'No history yet · current '], ['ID', 'ID'],
    ['Steam 玩家', 'Steam user'], ['已登录 Steam', 'Steam signed in'], ['未读取到登录态', 'Session unavailable'],
    ['钱包余额', 'Wallet balance'], ['已售件数（本地台账）', 'Sold items (local)'], ['交易总额（挂牌）', 'Total sales (listed)'],
    ['到手总额', 'Total net'], ['收藏物品', 'Favorites'],
    ['数据说明：交易额与已售件数来自本机成功上架台账；远程历史可在「交易记录」同步。', 'Totals come from this device\'s successful sale ledger; sync Steam history in Sales history.'],
    ['同步 Steam 历史', 'Sync Steam history'], ['查看交易记录', 'View sales history'],
    ['本地成交笔数', 'Local sales'], ['本地成交总额', 'Local total'], ['远程历史条数', 'Remote entries'],
    ['本地到手总额', 'Local net'], ['全部', 'All'], ['买入', 'Buy'], ['卖出', 'Sell'],
    ['本地成交台账（已售物品）', 'Local sales ledger (sold items)'],
    ['Steam 远程市场历史', 'Steam remote market history'],
    ['暂无本地成交记录；成功上架后会记入台账。', 'No local sales yet; successful listings will be recorded here.'],
    ['正在读取 Steam 历史…', 'Loading Steam history…'], ['尚未同步远程历史，点刷新读取 Steam 市场历史。', 'Remote history not synced; refresh to load Steam market history.'],
    ['没有匹配的外部平台报价（可能该钱包币种或游戏暂不被支持）', 'No matching external quotes (wallet currency or game may be unsupported)'],
    ['当前物品暂无外部平台报价（或钱包币种未被外部平台支持）', 'No external quotes for these items (or wallet currency unsupported)'],
    ['请先抓取库存与底价', 'Load inventory and prices first'], ['全部平台', 'All platforms'], ['平台', 'Platform'],
    ['平台价', 'Platform price'], ['Steam 到手', 'Steam net'], ['比例', 'Ratio'], ['成交量', 'Volume'], ['不限', 'Any'],
    ['外部报价来自已接入的公开批量 API（Skinport / Market.CSGO / Waxpeer）。UU / BUFF 需登录授权接口，如后续接入将复用同一平台适配层。', 'External quotes use connected public bulk APIs (Skinport / Market.CSGO / Waxpeer). UU / BUFF require authorized login APIs and will reuse the same adapter layer.'],
    ['共收藏 ', 'Favorites: '], [' 种；收藏保存在本机，换库存仍保留。', ' kinds saved locally across inventories.'],
    ['还没有收藏物品，点击卡片右上角 ☆ 收藏。', 'No favorites yet. Click ☆ on a card to add one.'],
    ['已收藏：', 'Added to favorites: '], ['已取消收藏：', 'Removed favorite: '], ['已取消收藏', 'Removed favorite'],
    ['仅显示收藏（', 'Favorites only ('], [' 种）', ' kinds)'], ['显示全部物品', 'Showing all items'],
    ['Steam 历史接口未返回可解析记录', 'Steam history returned no parseable rows'],
    ['Steam 历史读取失败：', 'Failed to load Steam history: '], ['未登录 Steam', 'Not signed in to Steam'],
    ['缺少物品信息', 'Missing item info'], ['售价无效', 'Invalid price'],
    ['固定 ', 'Fixed '], ['压价 −', 'Undercut −'], ['压价 ', 'Undercut '],
    ['底价', 'Lowest'], ['未压价', 'No undercut'],
    ['仅显示收藏', 'Favorites only'], ['显示全部物品', 'All items'],
    ['停止当前操作', 'Stop current operation'], ['打开确认上架弹窗', 'Open confirm listings dialog'],
    ['远程卖出笔数', 'Remote sold count'], ['远程卖出入账', 'Remote sold proceeds'],
    ['下载并安装更新包', 'Download & install update'], ['打开扩展管理页 →', 'Open extensions page →'],
    ['更新服务不可用', 'Update service unavailable'], ['更新链接无效', 'Invalid update URL'],
    ['浏览器未开放下载接口', 'Downloads API unavailable'], ['更新包下载启动失败', 'Failed to start update download'],
    ['手动下载', 'Download manually'], ['发布页', 'Release page'],
    ['当前物品暂无外部平台报价（或钱包币种未被外部平台支持）', 'No external quotes for current items (or wallet currency unsupported)'],
    ['保存', 'Save'], ['清除', 'Clear'], ['收起', 'Collapse'],
    ['设置', 'Settings'], ['显示', 'Display'], ['价格显示单位', 'Price display unit'],
    ['单位符号', 'Unit symbol'], ['自定义汇率', 'Custom rate'], ['应用', 'Apply'],
    ['恢复钱包原币', 'Restore wallet currency'], ['窗口模式', 'Window mode'],
    ['界面语言', 'Interface language'], ['界面与更新', 'Interface & updates'],
    ['版本更新', 'Updates'], ['切换全屏', 'Switch to fullscreen'], ['切换回浮窗', 'Switch to floating'],
    ['仅影响显示换算，实际挂牌与结算仍使用钱包币种。',
      'Display conversion only; listings and settlement still use your wallet currency.'],
    ['自定义显示单位…', 'Custom display unit…'], ['费用详情 ›', 'Fee details ›'],
    ['定价与费用详情', 'Pricing and fee details'],
  ];
  let lang = (() => { try { return localStorage.getItem('sim_lang') === 'en' ? 'en' : 'zh'; } catch (e) { return 'zh'; } })();
  let logExpanded = false;  // 日志展开态（提前声明，供初始化 applyLang 使用）
  // v1.3：把字典预编译为「长 key 优先」的单次正则替换，L() 从每次 O(字典) 次
  // split/join 降为一次匹配；并新增 T(zh, en) 供整句动态日志直接二选一，
  // 避免英文语序靠碎片替换拼接。
  const I18N_MAP = new Map(I18N_PAIRS);
  const I18N_RE = new RegExp(
    I18N_PAIRS.map(([zh]) => zh.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .sort((a, b) => b.length - a.length).join('|'), 'g');
  function L(s) {
    const str = String(s == null ? '' : s);
    if (lang === 'zh') return str;
    return str.replace(I18N_RE, (m) => I18N_MAP.get(m));
  }
  function T(zh, en) { return lang === 'zh' ? zh : en; }
  const I18N_DYNAMIC = new Set(['log', 'status', 'selcnt', 'kindcnt', 'itemcnt', 'hidetip',
    'sum', 'ver', 'progresslab', 'updatebar', 'loginbtn', 'sellsel', 'progressfill',
    'progress', 'drawer', 'pickarea', 'grid', 'customrow', 'fixedrow', 'minrow']);
  function recordI18n() {
    shadow.querySelectorAll('*').forEach((el) => {
      if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT' || el.dataset.i18nRecorded) return;
      el.dataset.i18nRecorded = '1';
      const skip = I18N_DYNAMIC.has(el.id);
      if (!skip && el.children.length === 0 && el.textContent.trim()) el.dataset.i18nSrc = el.textContent;
      if (el.hasAttribute('title')) el.dataset.i18nTitle = el.getAttribute('title');
      if (el.hasAttribute('placeholder')) el.dataset.i18nPh = el.getAttribute('placeholder');
      if (el.hasAttribute('aria-label')) el.dataset.i18nAria = el.getAttribute('aria-label');
    });
  }
  function applyLang(skipDynamic) {
    shadow.querySelectorAll('[data-i18n-src]').forEach((el) => { el.textContent = L(el.dataset.i18nSrc); });
    shadow.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = L(el.dataset.i18nTitle); });
    shadow.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.placeholder = L(el.dataset.i18nPh); });
    shadow.querySelectorAll('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', L(el.dataset.i18nAria)); });
    updateSettingsButtons();
    renderCurPop();
    updateCnyButton();
    $('logtoggle').textContent = logExpanded ? T('收起日志 ▴', 'Hide log ▴') : T('日志 ▾', 'Log ▾');
    if (inventoryCatalog) renderGameOptions(inventoryCatalog, catalogFallback);
    if (skipDynamic) {
      if (logEl && !logEl.dataset.initLang) {
        logEl.textContent = L('就绪。');
        logEl.dataset.initLang = '1';
      }
      return;  // 初始化：只翻静态文案，不触发 checkStatus/自动流程
    }
    // 语言切换后重建动态文案（卡片按钮、出售计数、状态卡、续抓按钮、预览汇总）
    renderGrid(); refreshCardButtons(); updateSelUI(); refreshResumeButton(); checkStatus();
    $('price').textContent = L('抓底价');
    if ($('sum') && $('sum').style.display === 'block') renderPreview(false);
    if ($('feeSample')) renderSellPanel();
    if (sideOpen) renderSide();
  }
  recordI18n();
  applyLang(true);  // 页面以 en 首次打开时静态文案也要是英文（v1.1.0）
  initPriceBar();

  // ---- v1.0.8 进度条 ----
  function showProgress(label, pct) {
    const box = $('progress'), fill = $('progressfill'), lab = $('progresslab');
    box.classList.remove('hidden');
    if (pct == null) { fill.className = 'fill indet'; lab.textContent = L(label); }
    else { fill.className = 'fill'; fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
      lab.textContent = L(label) + ' ' + Math.round(pct) + '%'; }
  }
  function hideProgress() { $('progress').classList.add('hidden'); $('progressfill').style.width = '0'; }

  // v1.7：引擎错误消息是中文，英文界面下把常见错误/原因转换为英文
  const ENGINE_ERR_PAIRS = [
    ['未登录 Steam', 'Not signed in to Steam'],
    ['库存接口限流（429），请稍后重试', 'Inventory API rate limited (429), please retry later'],
    ['库存接口返回失败: ', 'Inventory API failed: '],
    ['库存接口连续错误，已熔断（', 'Inventory API too many errors, circuit open ('],
    [' 件，库存不完整），请稍后重试', ' items loaded, inventory incomplete), retry later'],
    ['库存抓取已中止（', 'Inventory fetch aborted ('],
    [' 件，库存不完整）', ' items loaded, inventory incomplete)'],
    ['缺少 sessionid：请刷新 Steam 页面并确认已登录', 'Missing sessionid: refresh the Steam page and confirm you are signed in'],
    ['致命错误(会话/限制): ', 'Fatal error (session/limit): '],
    ['已中止，未继续重试: ', 'Aborted, not retried: '],
    ['已中止，未提交', 'Aborted, not submitted'],
    ['连续错误过多，已熔断；刷新页面或稍后重试', 'Too many errors; circuit open. Refresh or retry later.'],
    ['触发限流（429）', 'Rate limited (429)'],
    ['响应不是 JSON', 'Response is not JSON'],
  ];
  function humanErr(e) {
    const raw = String(e && e.message != null ? e.message : (e == null ? '' : e));
    if (lang === 'zh') return raw;
    let out = raw;
    ENGINE_ERR_PAIRS.forEach(([zh, en]) => { out = out.split(zh).join(en); });
    return L(out);
  }
  function log(msg) {
    logEl.textContent += '\n' + L(msg);
    logEl.scrollTop = logEl.scrollHeight;
  }
  function clearLog() { logEl.textContent = ''; }

  // ===== v1.5 Beta：收藏 / 台账 / 费用明细 / 展示形态 =====
  function itemKey(it) { return String(it && it.appid != null ? it.appid : '') + '|' + String(it && it.name ? it.name : ''); }
  function isFav(it) { return !!favorites[itemKey(it)]; }
  function saveFavorites() { try { localStorage.setItem(FAV_KEY, JSON.stringify(favorites)); } catch (e) {} }
  function toggleFav(it) {
    if (!it || !it.name) return false;
    const k = itemKey(it);
    if (favorites[k]) delete favorites[k];
    else favorites[k] = { appid: it.appid, name: it.name, icon: it.icon_thumb || it.icon_url || '', addedAt: Date.now(), lastPrice: it.lowest || 0, currency: (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1, ts: it.price_ts || Date.now() };
    saveFavorites();
    return !!favorites[k];
  }
  function saveLedger() { try { localStorage.setItem(LEDGER_KEY, JSON.stringify(salesLedger.slice(0, 1500))); } catch (e) {} }
  function recordSales(results, currency) {
    let added = 0;
    (results || []).forEach((r) => {
      if (!r || !r.ok) return;
      salesLedger.unshift({
        id: String(r.assetid || '') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        assetid: r.assetid, name: r.name || '', appid: r.appid || gamePair()[0] || '', contextid: r.contextid || gamePair()[1] || '',
        listing: Number(r.listing) || 0, received: Number(r.received) || 0,
        fee: Math.max(0, (Number(r.listing) || 0) - (Number(r.received) || 0)),
        currency: currency != null ? currency : ((window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1),
        ts: Date.now(), source: 'local',
      });
      added++;
    });
    if (added) saveLedger();
    return added;
  }
  function ledgerStats() {
    let totalListing = 0, totalNet = 0, totalFee = 0, count = salesLedger.length;
    salesLedger.forEach((r) => { totalListing += Number(r.listing) || 0; totalNet += Number(r.received) || 0; totalFee += Number(r.fee) || 0; });
    return { count, totalListing, totalNet, totalFee };
  }

  function applyViewMode() {
    const pnl = $('panel');
    if (!pnl) return;
    const full = viewMode === 'full';
    pnl.classList.toggle('full', full);
    updateSettingsButtons();
    if ($('side')) $('side').classList.toggle('fullscreen-side', full);
    try { localStorage.setItem('sim_view_mode', viewMode); } catch (e) {}
  }
  function toggleViewMode() {
    viewMode = viewMode === 'full' ? 'float' : 'full';
    applyViewMode();
    log(T(viewMode === 'full' ? '已切换为全屏模式' : '已切换为浮窗模式', viewMode === 'full' ? 'Switched to fullscreen mode' : 'Switched to floating mode'));
  }

  // 出售二级面板：费用明细计算与展示（统一调用引擎 plan/quote，避免前后端各算一套）
  function samplePricedItem() {
    const sel = selectedSellableItems();
    if (sel.length) return sel[0];
    const all = sellableItems();
    return all.length ? all[0] : null;
  }
  function renderSellPanel() {
    if (!$('feeSample') || !apiReady()) return;
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const opt = opts();
    const sample = samplePricedItem();
    const chip = $('pricingchip');
    if (chip) {
      if (opt.priceMode === 'fixed') chip.textContent = L('固定 ') + fmtDisp(opt.fixedPrice, cur);
      else chip.textContent = (opt.undercut ? '−' : '') + fmtDisp(opt.undercut, cur);
    }
    if ($('pbcur')) $('pbcur').textContent = `${curSymbol(cur)} ${currencyNameOf(cur)}`.trim();
    const sel = selectedSellableItems();
    const target = sel.length ? T(`已选 ${selectedStacks().length} 种 / ${sel.length} 件`, `${selectedStacks().length} kinds / ${sel.length} items selected`) : T('全部有底价物品', 'All priced items');
    if ($('sp_target')) $('sp_target').textContent = T('对象：', 'Target: ') + target;
    // 汇总
    const all = sellableItems();
    const plans = all.length ? window.SteamSeller.plan(all, opt) : [];
    const ok = plans.filter((p) => p.ok);
    const amt = (p) => Math.max(1, Number(p.amount) || 1);
    const totalListing = ok.reduce((n, p) => n + p.listing * amt(p), 0);
    const totalNet = ok.reduce((n, p) => n + p.received * amt(p), 0);
    const totalSteam = ok.reduce((n, p) => n + (Number(p.steam_fee) || 0) * amt(p), 0);
    const totalPub = ok.reduce((n, p) => n + (Number(p.publisher_fee) || 0) * amt(p), 0);
    if ($('feePreview')) {
      const dispOverride = isDispOverride();
      const netAlt = dispOverride ? fmt(totalNet, cur) : cnyText(totalNet, cur);
      const listAlt = dispOverride ? fmt(totalListing, cur) : cnyText(totalListing, cur);
      const feesAlt = dispOverride ? fmt(totalSteam + totalPub, cur) : cnyText(totalSteam + totalPub, cur);
      const feeAltLine = netAlt
        ? `<div class="cnyref altref feesum" title="${esc(dispOverride
            ? T('钱包原币金额；实际挂牌与结算使用该币种', 'Wallet-currency amount; listing and settlement use this currency')
            : cnyNoteTitle())}">${esc(dispOverride ? T('实际钱包：到手 ', 'Wallet: net ') : T('预计到手 ', 'Est. net '))}${esc(netAlt)}` +
          (listAlt ? ` · ${esc(T('挂牌总额 ', 'Listed '))}${esc(listAlt)}` : '') + `</div>`
        : '';
      $('feePreview').innerHTML = `<div class="fee-grid">
        <div class="fee-tile"><div class="k">${esc(L('可售件数'))}</div><div class="v">${ok.reduce((n,p)=>n+amt(p),0)}</div></div>
        <div class="fee-tile"><div class="k">${esc(L('挂牌总额'))}</div><div class="v">${esc(fmtDisp(totalListing, cur))}</div>${listAlt ? `<div class="cnyref altref">${esc(listAlt)}</div>` : ''}</div>
        <div class="fee-tile cost"><div class="k">${esc(L('手续费合计'))}</div><div class="v">${esc(fmtDisp(totalSteam + totalPub, cur))}</div>${feesAlt ? `<div class="cnyref altref">${esc(feesAlt)}</div>` : ''}</div>
        <div class="fee-tile good"><div class="k">${esc(L('预计到手'))}</div><div class="v">${esc(fmtDisp(totalNet, cur))}</div>${netAlt ? `<div class="cnyref altref">${esc(netAlt)}</div>` : ''}</div>
      </div>
      <div class="fee-bar" title="${esc(T('到手 / Steam 手续费 / 发行商费', 'Net / Steam fee / publisher fee'))}">
        <i class="net" style="width:${totalListing ? Math.max(0, totalNet / totalListing * 100) : 0}%"></i>
        <i class="steam" style="width:${totalListing ? Math.max(0, totalSteam / totalListing * 100) : 0}%"></i>
        <i class="pub" style="width:${totalListing ? Math.max(0, totalPub / totalListing * 100) : 0}%"></i>
      </div>${feeAltLine}`;
    }
    if ($('feeSample')) {
      if (!sample) {
        $('feeSample').innerHTML = `<div class="fee-note">${esc(L('选择有底价物品或抓取底价后显示逐项费用。'))}</div>`;
      } else {
        const p = window.SteamSeller.plan([sample], opt)[0];
        if (!p || !p.ok) {
          $('feeSample').innerHTML = `<div class="fee-note">${esc(sample.name)} · ${esc(L((p && p.error) || '无法计算'))}</div>`;
        } else {
          const low = sample.lowest || 0;
          const diff = low - p.listing;
          $('feeSample').innerHTML = `<div class="fee-itemname">${esc(sample.name)}${diff > 0 ? ` <span>${esc(L('压价'))} ${esc(fmtDisp(diff, cur))}</span>` : ''}</div>
            <div class="fee-grid">
              <div class="fee-tile"><div class="k">${esc(L('初始最低价'))}</div><div class="v">${esc(fmtDisp(low, cur))}</div>${altSubHtml(low, cur)}</div>
              <div class="fee-tile"><div class="k">${esc(L('上架挂牌价'))}</div><div class="v">${esc(fmtDisp(p.listing, cur))}</div>${altSubHtml(p.listing, cur)}</div>
              <div class="fee-tile cost"><div class="k">${esc(L('手续费合计'))}</div><div class="v">−${esc(fmtDisp(p.total_fee != null ? p.total_fee : p.listing - p.received, cur))}</div>${altSubHtml(p.total_fee != null ? p.total_fee : p.listing - p.received, cur)}</div>
              <div class="fee-tile good"><div class="k">${esc(L('卖家到手价'))}</div><div class="v">${esc(fmtDisp(p.received, cur))}</div>${altSubHtml(p.received, cur)}</div>
            </div>
            <div class="fee-bar" title="${esc(T('到手 / Steam / 发行商', 'Net / Steam / Publisher'))}"><i class="net" style="width:${p.listing ? p.received / p.listing * 100 : 0}%"></i><i class="steam" style="width:${p.listing ? (p.steam_fee || 0) / p.listing * 100 : 0}%"></i><i class="pub" style="width:${p.listing ? (p.publisher_fee || 0) / p.listing * 100 : 0}%"></i></div>`;
        }
      }
    }
  }
  function openSellPanel() {
    renderSellPanel();
    $('sellmask').classList.remove('hidden');
  }
  function closeSellPanel() { $('sellmask').classList.add('hidden'); }

  // 物品市场详情：行情卡片 + SVG 几何折线图 + 收藏/跳转
  function svgSparkline(history, cur, fallback) {
    const pts = Array.isArray(history) ? history.filter((x) => x && x.p > 0) : [];
    if (pts.length < 2) {
      return `<svg viewBox="0 0 520 112" preserveAspectRatio="none" class="geo-bg"><g opacity=".45">
        <polygon points="20,86 80,36 140,70 200,24 260,62 320,40 380,76 440,34 500,64" fill="none" stroke="#2a475e" stroke-width="2" stroke-dasharray="5 4"/>
        <circle cx="20" cy="86" r="3" fill="#417a9b"/><circle cx="500" cy="64" r="3" fill="#417a9b"/></g>
        <text x="260" y="102" text-anchor="middle" fill="#7c8b97" font-size="11">暂无历史走势 · 当前 ${esc(fallback || '—')}</text></svg>`;
    }
    const arr = pts.slice(-40);
    const vals = arr.map((x) => x.p);
    const min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
    const span = max - min || Math.max(1, max * 0.05);
    const x = (i) => 10 + i * (500 / Math.max(1, arr.length - 1));
    const y = (v) => 94 - ((v - min) / span) * 78;
    const line = arr.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.p).toFixed(1)}`).join(' ');
    const area = `${line} L${x(arr.length - 1).toFixed(1)},102 L10,102 Z`;
    const up = arr[arr.length - 1].p >= arr[0].p;
    const col = up ? '#a4d007' : '#e05a5a';
    const grid = [22, 44, 66, 88].map((yy) => `<line x1="10" y1="${yy}" x2="510" y2="${yy}" stroke="rgba(102,192,244,.12)" stroke-width="1"/>`).join('');
    return `<svg viewBox="0 0 520 112" preserveAspectRatio="none">${grid}
      <path d="${area}" fill="${up ? 'rgba(164,208,7,.12)' : 'rgba(224,90,90,.12)'}"/>
      <path d="${line}" fill="none" stroke="${col}" stroke-width="2" vector-effect="non-scaling-stroke"/>
      <circle cx="${x(arr.length - 1).toFixed(1)}" cy="${y(arr[arr.length - 1].p).toFixed(1)}" r="3.5" fill="${col}" stroke="#101a25" stroke-width="2"/>
      <polygon points="10,8 22,8 16,16" fill="${col}" opacity=".8"/>
      <text x="510" y="14" text-anchor="end" fill="#8f98a0" font-size="10">${esc(T('区间最低 ', 'Low '))}${esc(fmtDisp(min, cur))} · ${esc(T('最高 ', 'High '))}${esc(fmtDisp(max, cur))}</text>
    </svg>`;
  }
  function chgHtml(units, pct, cur, pctOnly) {
    const hasP = pct != null && isFinite(Number(pct));
    const hasU = units != null && isFinite(Number(units));
    if (pctOnly) {
      if (!hasP) return `<span class="chg">—</span>`;
      const up = Number(pct) >= 0;
      return `<span class="chg ${up ? 'up' : 'down'}">${up ? '+' : ''}${Number(pct).toFixed(2)}%</span>`;
    }
    if (!hasP || !hasU) return '';
    const up = Number(units) >= 0;
    const sign = up ? '+' : '';
    if (!Number(pct) && !Number(units)) return `<span class="chg">0.00%</span>`;
    return `<span class="chg ${up ? 'up' : 'down'}">${sign}${esc(fmtDisp(units, cur))} · ${sign}${Number(pct).toFixed(2)}%</span>`;
  }
  function renderDetailModal() {
    if (!detailCtx) return;
    const { stack, data, loading, error } = detailCtx;
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const rep = stack.items.find((i) => i.lowest) || stack.items[0] || {};
    const thumb = stack.icon_thumb || stack.icon_url || rep.icon_thumb || rep.icon_url || '';
    $('dtitle').textContent = T('市场详情', 'Market details');
    const fav = isFav({ appid: rep.appid, name: stack.name });
    const low = (data && data.lowest) || rep.lowest || 0;
    if (loading && !data) {
      $('dbody').innerHTML = `<div class="dtop"><div class="dimg">${thumb ? `<img src="${esc(thumb)}" alt="">` : '◈'}</div><div><div class="dname">${esc(stack.name)}</div><div class="dsub">${esc(L('正在读取市场行情…'))}</div></div></div>
        <div class="sparkwrap">${svgSparkline([], cur, L('加载中'))}</div>`;
      return;
    }
    if (error && !data) {
      $('dbody').innerHTML = `<div class="dtop"><div class="dimg">${thumb ? `<img src="${esc(thumb)}" alt="">` : '◈'}</div><div><div class="dname">${esc(stack.name)}</div><div class="dsub">${esc(L(error))}</div></div></div>`;
      return;
    }
    const d = data || {};
    const hist = d.history || [];
    const vol = d.volume || rep.volume || 0;
    const buy = d.highest_buy || rep.buy_price || 0;
    const hasHist = hist.length > 0;
    const pctText = (x) => x == null ? '—' : (x >= 0 ? '+' : '') + Number(x).toFixed(2) + '%';
    const marketUrl = 'https://steamcommunity.com/market/listings/' + encodeURIComponent(rep.appid || '730') + '/' + encodeURIComponent(stack.name);
    const chg24Html = hasHist && d.change_pct_24h != null ? chgHtml(d.change_24h, d.change_pct_24h, cur) : '';
    $('dbody').innerHTML = `
      <div class="dtop"><div class="dimg">${thumb ? `<img src="${esc(thumb)}" alt="">` : '◈'}</div>
        <div><div class="dname">${esc(stack.name)}</div>
          <div class="dprice">${low ? esc(fmtDisp(low, cur)) : '—'}${chg24Html}</div>
          ${low ? altSubHtml(low, cur, 'dprice-cny') : ''}
          <div class="dsub">${esc(T('24h 涨跌', '24h change'))}: ${hasHist ? pctText(d.change_pct_24h) : '—'} · ${esc(T('7日', '7d'))}: ${hasHist ? pctText(d.change_pct_7d) : '—'} · ${esc(T('30日', '30d'))}: ${hasHist ? pctText(d.change_pct_30d) : '—'}</div></div></div>
      <div class="sparkwrap geo-bg">${svgSparkline(hist, cur, low ? fmtDisp(low, cur) : '—')}</div>
      <div class="dgrid">
        <div class="dcell"><div class="k">${esc(L('当前最低价'))}</div><div class="v good">${low ? esc(fmtDisp(low, cur)) : '—'}</div></div>
        <div class="dcell"><div class="k">${esc(L('最高求购价'))}</div><div class="v buy">${buy ? esc(fmtDisp(buy, cur)) : '—'}</div></div>
        <div class="dcell"><div class="k">${esc(L('求购数量'))}</div><div class="v">${d.buy_qty != null ? esc(String(d.buy_qty)) : '—'}</div></div>
        <div class="dcell"><div class="k">${esc(L('日成交量'))}</div><div class="v">${vol ? esc(String(vol)) : '—'}</div></div>
        <div class="dcell"><div class="k">${esc(L('在售挂单'))}</div><div class="v">${d.listings_total ? esc(String(d.listings_total)) : '—'}</div></div>
        <div class="dcell"><div class="k">${esc(L('中位价'))}</div><div class="v">${d.median_price ? esc(fmtDisp(d.median_price, cur)) : '—'}</div></div>
        <div class="dcell"><div class="k">${esc(L('30日涨跌'))}</div><div class="v">${hasHist && d.change_pct_30d != null ? chgHtml(d.change_30d, d.change_pct_30d, cur, true) : '—'}</div></div>
        <div class="dcell"><div class="k">${esc(L('30日成交量'))}</div><div class="v">${d.volume_30d ? esc(String(d.volume_30d)) : '—'}</div></div>
      </div>
      <div class="dacts">
        <button type="button" class="act ${fav ? 'stop' : ''}" id="dfav">${fav ? '★ ' + L('已收藏') : '☆ ' + L('收藏')}</button>
        <button type="button" class="act" id="drefresh">↻ ${L('刷新行情')}</button>
        <a class="act" href="${esc(marketUrl)}" target="_blank" rel="noopener">↗ ${L('Steam 市场')}</a>
      </div>
      <div class="dnote">${esc(T('Steam 公开行情 · 仅供参考', 'Steam public market data · for reference only'))}${esc(d.cached ? T(' · 缓存', ' · cached') : '')}${(() => {
        const rate = fxRateFor(cur), name = currencyNameOf(cur);
        return rate > 0 && name && name !== 'CNY' && cnyEnabled()
          ? esc(` · 1 ${name} ≈ ¥${fmtFxRate(1 / rate)}`) : '';
      })()}</div>`;
    const favBtn = $('dfav');
    if (favBtn) favBtn.addEventListener('click', () => {
      toggleFav({ appid: rep.appid, name: stack.name, icon_thumb: thumb, lowest: low, price_ts: Date.now() });
      renderDetailModal(); renderGrid(); if (sideOpen && sideTab === 'fav') renderSide();
    });
    const rb = $('drefresh');
    if (rb) rb.addEventListener('click', () => loadDetailFor(stack, true));
  }
  async function loadDetailFor(stack, force) {
    const rep = stack.items.find((i) => i.lowest) || stack.items[0] || {};
    const key = itemKey({ appid: rep.appid, name: stack.name });
    const cached = DETAIL_CACHE.get(key);
    if (!force && cached && Date.now() - cached.ts < 60000) {
      detailCtx = { stack, data: cached.data, loading: false, error: '' };
      renderDetailModal(); return;
    }
    detailCtx = { stack, data: detailCtx && detailCtx.stack === stack ? detailCtx.data : null, loading: true, error: '' };
    renderDetailModal();
    try {
      const data = await window.SteamSeller.marketDetails({ appid: rep.appid, name: stack.name, lowest: rep.lowest, buy_price: rep.buy_price }, { force: !!force });
      if (!detailCtx || detailCtx.stack !== stack) return;
      if (data && data.ok) {
        DETAIL_CACHE.set(key, { ts: Date.now(), data });
        if (data.volume && rep && !rep.volume) rep.volume = data.volume;
        detailCtx = { stack, data, loading: false, error: '' };
      } else {
        detailCtx = { stack, data: detailCtx.data, loading: false, error: (data && data.error) || '行情读取失败' };
      }
    } catch (e) {
      detailCtx = { stack, data: detailCtx.data, loading: false, error: '行情读取失败：' + humanErr(e) };
    }
    renderDetailModal();
  }
  function openDetail(stack) {
    if (!stack) return;
    $('detailmask').classList.remove('hidden');
    loadDetailFor(stack, false);
  }
  function closeDetail() { $('detailmask').classList.add('hidden'); detailCtx = null; }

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

  // v1.5.2：筛选条按「当前游戏/库存分类」动态生成，不再对非 CS2 游戏硬塞武器箱。
  // invFilterMeta 存下当前动态选项（type:/rarity: 用下标映射，避免标签字符进 option value）。
  let invFilterMeta = { appKey: '', types: [], rarities: [], isCS2: false, isCards: false, sig: '' };
  function currentInvPair() {
    const gv = $('game') ? String($('game').value || '') : '';
    const m = /^(\d+)_(\d+)$/.exec(gv);
    if (m) return [m[1], m[2]];
    const it = items[0] || {};
    return [String(it.appid || ''), String(it.contextid || '')];
  }
  function buildInvFilterMeta() {
    const pair = currentInvPair();
    const appid = pair[0], ctx = pair[1];
    const isCS2 = appid === '730' && ctx !== '6';
    const isCards = appid === '753' || (appid === '730' && ctx === '6');
    const typeMap = new Map(), rarityMap = new Map();
    const bump = (map, key, name) => {
      if (!key) return;
      let o = map.get(key);
      if (!o) { o = { key: key, label: name || key, count: 0 }; map.set(key, o); }
      if ((!o.label || o.label === key) && name) o.label = name;
      o.count++;
    };
    items.forEach((it) => {
      if (!it) return;
      // 武器箱/容器在 CS2 用固定「仅武器箱/排除武器箱」项，后面会从物品类型里剔除
      bump(typeMap, it.type_key, it.type_name);
      bump(rarityMap, it.rarity_key, it.rarity_name);
    });
    let types = Array.from(typeMap.values());
    if (isCS2) types = types.filter((t) => t.key !== 'container' && t.key !== 'case');
    // 单一类型/稀有度没有筛选价值，避免无意义的下拉项
    if (types.length < 2) types = [];
    let rarities = Array.from(rarityMap.values());
    if (rarities.length < 2) rarities = [];
    const byCount = (a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label));
    types.sort(byCount); rarities.sort(byCount);
    return { appKey: appid + '_' + ctx, types: types, rarities: rarities, isCS2: isCS2, isCards: isCards };
  }
  function rebuildCatFilter() {
    const sel = $('catfilter');
    if (!sel) return invFilterMeta;
    const meta = buildInvFilterMeta();
    const prevVal = sel.value || 'all';
    const langKey = lang;
    const sig = [meta.appKey, meta.isCS2 ? '1' : '0', meta.isCards ? '1' : '0', langKey,
      meta.types.map((t) => t.key + ':' + t.label + ':' + t.count).join(','),
      meta.rarities.map((t) => t.key + ':' + t.label + ':' + t.count).join(',')].join('|');
    if (sel.dataset.filterSig !== sig) {
      let html = `<option value="all">${esc(L('全部物品'))}</option>` +
        `<option value="fav">${esc(L('仅收藏'))}</option>`;
      if (meta.isCS2) {
        html += `<optgroup label="${esc(L('武器箱'))}">` +
          `<option value="case">${esc(L('仅武器箱'))}</option>` +
          `<option value="notcase">${esc(L('排除武器箱'))}</option></optgroup>`;
      }
      if (meta.isCards) {
        html += `<optgroup label="${esc(L('卡牌'))}">` +
          `<option value="normal">${esc(L('普通卡'))}</option>` +
          `<option value="foil">${esc(L('闪卡'))}</option></optgroup>`;
      }
      if (meta.types.length) {
        html += `<optgroup label="${esc(L('物品类型'))}">` + meta.types.map((t, i) =>
          `<option value="type:${i}">${esc(t.label)} (${t.count})</option>`).join('') + `</optgroup>`;
      }
      if (meta.rarities.length) {
        html += `<optgroup label="${esc(L('稀有度'))}">` + meta.rarities.map((t, i) =>
          `<option value="rarity:${i}">${esc(t.label)} (${t.count})</option>`).join('') + `</optgroup>`;
      }
      sel.innerHTML = html;
      sel.dataset.filterSig = sig;
    }
    // 切换游戏/库存分类后回到「全部物品」；同游戏内重绘保留用户当前选择
    let next = prevVal;
    if (meta.appKey !== invFilterMeta.appKey) next = 'all';
    if (!Array.from(sel.options).some((o) => o.value === next)) next = 'all';
    sel.value = next;
    invFilterMeta = Object.assign({}, meta, { sig: sig });
    return invFilterMeta;
  }
  function catFilterLabel(v) {
    v = String(v || 'all');
    if (v === 'case') return L('仅武器箱');
    if (v === 'notcase') return L('排除武器箱');
    if (v === 'fav') return L('仅收藏');
    if (v === 'foil') return L('闪卡');
    if (v === 'normal') return L('普通卡');
    if (v.indexOf('type:') === 0) {
      const t = invFilterMeta.types[Number(v.slice(5))];
      return t ? t.label : L('全部物品');
    }
    if (v.indexOf('rarity:') === 0) {
      const t = invFilterMeta.rarities[Number(v.slice(7))];
      return t ? t.label : L('全部物品');
    }
    return L('全部物品');
  }

  // 有底价的、可出售的原始物品（展开所有堆叠）。
  // 隐藏开关只管「看」，不管「卖」：不可售物品即使被显示也绝不进入出售集合。
  function sellableItems() { return items.filter((i) => i.sellable !== false && i.lowest); }

  // 面板展示用物品：分类筛选 + 两个独立开关分别控制「不可售」「无底价」的隐藏。
  // 老数据可能没有 category 字段，按 other 处理。
  function shownItems() {
    let out = items;
    const cat = $('catfilter') ? String($('catfilter').value || 'all') : 'all';
    if (cat === 'case') out = out.filter((i) => i.category === 'case');
    else if (cat === 'notcase') out = out.filter((i) => (i.category || 'other') !== 'case');
    else if (cat === 'fav') out = out.filter((i) => isFav(i));
    else if (cat === 'foil') out = out.filter((i) => !!i.foil);
    else if (cat === 'normal') out = out.filter((i) => !i.foil);
    else if (cat.indexOf('type:') === 0) {
      const t = invFilterMeta.types[Number(cat.slice(5))];
      out = t ? out.filter((i) => i.type_key === t.key) : [];
    } else if (cat.indexOf('rarity:') === 0) {
      const t = invFilterMeta.rarities[Number(cat.slice(7))];
      out = t ? out.filter((i) => i.rarity_key === t.key) : [];
    }
    if ($('hideunsellable') && $('hideunsellable').checked) {
      out = out.filter((i) => i.sellable !== false);
    }
    if (pricesLoaded && $('hidepriceless') && $('hidepriceless').checked) {
      // 只隐藏「市场明确无挂单」的物品；抓取失败/未抓到的保持可见（可再点抓底价重试）
      out = out.filter((i) => !!i.lowest || !i.no_market);
    }
    return out;
  }

  // 图片抓取策略：主 CDN 失败时切备用 CDN 重试一次，再失败才用占位符。
  // Steam 图标在 cloudflare / akamai 两套 host 上都有镜像，单点 404/超时
  // 不至于让卡片变破图，提升大库存下的图片加载成功率。
  // 修复（v1.0.4）：旧实现回退时只写 im.dataset.src 却没写 im.src，而该图已被
  // observer 取消观察，回退 URL 永远不会发起请求 —— 破图依旧。改为直接写 im.src。
  function attachImgFallback(im) {
    im.addEventListener('error', () => {
      const orig = im.getAttribute('src') || '';
      const m = /^(https?:)\/\/community\.cloudflare\.steamstatic\.com\/(.*)$/.exec(orig);
      if (m && !im.dataset.cdnRetry) {
        im.dataset.cdnRetry = '1';
        // 第二次失败才落占位符；注意用 once + 新的监听器，避免与本次回退互相触发
        im.addEventListener('error', () => {
          const ph = document.createElement('span');
          ph.className = 'ph'; ph.textContent = '▦'; im.replaceWith(ph);
        }, { once: true });
        im.src = 'https://community.akamai.steamstatic.com/' + m[2];
        return;
      }
      const ph = document.createElement('span');
      ph.className = 'ph'; ph.textContent = '▦'; im.replaceWith(ph);
    }, { once: true });
  }

  // 图片懒加载：只在卡片滚入可视区域（含 200px 预取）时才设置真实 src。
  // 首屏 EAGER_IMAGES 张直接设 src，省掉 IntersectionObserver 首帧回调延迟，
  // 打开面板即有图（v1.0.4 图片速度优化）；其余仍懒加载，避免一次性几十张请求卡顿。
  const EAGER_IMAGES = 8;
  let imgObserver = null;
  function observeImages() {
    const gridEl = $('grid');
    // 首屏卡片：真实 src 已在渲染时写入 data-eager-src，这里立即兑现并绑定回退
    gridEl.querySelectorAll('img.lazyimg[data-eager-src]').forEach((im) => {
      const src = im.dataset.eagerSrc;
      delete im.dataset.eagerSrc;
      attachImgFallback(im);
      im.src = src;
    });
    const lazy = gridEl.querySelectorAll('img.lazyimg[data-src]');
    if (typeof IntersectionObserver === 'undefined') {
      lazy.forEach((im) => {
        const src = im.dataset.src; delete im.dataset.src;
        attachImgFallback(im); im.src = src;
      });
      return;
    }
    if (!imgObserver) {
      imgObserver = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (!en.isIntersecting) return;
          const im = en.target;
          if (im.dataset.src) {
            const src = im.dataset.src;
            delete im.dataset.src;
            attachImgFallback(im);
            im.src = src;
          }
          imgObserver.unobserve(im);
        });
      }, { root: gridEl, rootMargin: '200px 0px' });
    }
    lazy.forEach((im) => imgObserver.observe(im));
  }

  // 渲染堆叠网格（卡片带多选勾选框）
  function renderGrid() {
    const area = $('pickarea');
    const grid = $('grid');
    // 旧卡片节点会被 innerHTML 整体替换；先断开观察器，避免旧 img 被 observer 永久持有导致内存泄漏
    if (imgObserver) imgObserver.disconnect();
    allStacks = items.length ? buildStacks(items) : [];
    rebuildCatFilter();
    const shown = shownItems();
    const hiddenTotal = items.length - shown.length;
    $('hidetip').textContent = hiddenTotal
      ? T(`已自动隐藏 ${hiddenTotal} 件`, `Auto-hidden ${hiddenTotal} item(s)`) : '';
    // 只清理「物品本身已不存在（售出/换库存）」的勾选；筛选/隐藏只影响展示，
    // 不应把已勾选的出售集合悄悄删掉。
    const allKeys = new Set(allStacks.map((s) => s.key));
    Array.from(selected).forEach((k) => { if (!allKeys.has(k)) selected.delete(k); });
    Array.from(qtyMap.keys()).forEach((k) => { if (!allKeys.has(k)) qtyMap.delete(k); });
    // 即使无物品也要清空旧卡片 DOM，避免售出后残留
    if (!shown.length) {
      grid.innerHTML = '';
      stacks = [];
      $('kindcnt').textContent = '0';
      $('itemcnt').textContent = '0';
      area.classList.toggle('hidden', !items.length);
      updateSelUI();
      return;
    }
    area.classList.remove('hidden');
    stacks = buildStacks(shown);
    if (sortMode !== 'default') {
      const priceOf = (s) => {
        const p = s.items.find((i) => i.sellable !== false && i.lowest);
        return p ? p.lowest : null;
      };
      stacks.sort((a, c) => {
        const pa = priceOf(a), pc = priceOf(c);
        if (pa == null && pc == null) return 0;
        if (pa == null) return 1;
        if (pc == null) return -1;
        return sortMode === 'price_desc' ? pc - pa : pa - pc;
      });
    }
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const total = shown.length;
    $('kindcnt').textContent = String(stacks.length);
    $('itemcnt').textContent = String(total);
    grid.innerHTML = stacks.map((s, idx) => {
      const priced = s.items.filter((i) => i.sellable !== false && i.lowest);
      const noPrice = priced.length === 0;
      // 区分「市场明确无挂单」与「底价未取到（失败/未抓）」：后者可重试，不该误导
      const noMarket = noPrice && s.items.every((i) => i.no_market);
      // 真实 src 放到 data-src，由 IntersectionObserver 在进入视口时才加载；
      // 先塞 1x1 透明占位，避免一次性发起几十张图片请求把页面拖卡。
      // 首屏前 8 张改用 data-eager-src + loading=eager：observeImages 立即兑现，
      // 不等 observer 首帧回调，打开面板时首屏图片零延迟呈现（v1.0.4 提速）。
      const thumb = s.icon_thumb || s.icon_url;
      const eager = idx < EAGER_IMAGES;
      const img = thumb
        ? `<img class="lazyimg" data-${eager ? 'eager-' : ''}src="${esc(thumb)}" ` +
          `src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" ` +
          `alt="" loading="${eager ? 'eager' : 'lazy'}" decoding="async" width="96" height="96">`
        : `<span class="ph">▦</span>`;
      const wear = s.wear ? `<span class="wear">${esc(s.wear)}</span>` : '';
      const price = noPrice
        ? `<small>${esc(L(noMarket ? '无市场价' : '未取到价（重试抓底价）'))}</small>`
        : `${esc(fmtDisp(priced[0].lowest, cur))} <small>${esc(L('/ 件'))}</small>`;
      const stackCount = priced.length || s.items.length;
      const stackTag = stackCount > 1 ? `<span class="stack">×${stackCount}</span>` : '';
      // 自定义出售数量：堆叠 >1 件时显示，缺省=全部；同时作用于单种出售与一键出售
      const qty = Math.min(Math.max(1, Number(qtyMap.get(s.key)) || stackCount), stackCount);
      qtyMap.set(s.key, qty);
      // 尚未抓过价（pricesLoaded=false）沿用「无底价」；抓过价仍缺价才是「未取到价（可重试）」
      const missingAfterFetch = noPrice && pricesLoaded && !noMarket;
      const oneLabel = noPrice ? L(missingAfterFetch ? '本种未取到价' : '本种无底价')
        : (qty > 1 ? L('出售本种 ×') + qty : L('出售本种'));
      const qtyRow = (!noPrice && stackCount > 1)
        ? `<div class="qtyrow"><input type="number" class="qty" data-i="${idx}" ` +
          `min="1" max="${stackCount}" value="${qty}"${busy || selling ? ' disabled' : ''}>` +
          `<span class="qtymax">${esc(T(`/ ${stackCount} 件`, `/ ${stackCount} total`))}</span></div>`
        : '';
      const isSel = selected.has(s.key);
      const lock = busy || selling ? ' disabled' : '';
      const rep = priced[0] || s.items[0] || {};
      const fav = isFav(rep);
      const buy = priced.slice().sort((a, b) => (b.buy_price || 0) - (a.buy_price || 0))[0];
      const cnyPrice = priced.length ? altSubHtml(priced[0].lowest, cur, 'cardcny') : '<div class="cnyref altref cardcny"></div>';
      const metrics = [];
      if (buy && buy.buy_price) {
        const buyCny = altPriceText(buy.buy_price, cur);
        metrics.push(`<span title="${esc(T('最高求购价', 'Highest buy order'))}${buyCny ? ' · ' + esc(isDispOverride() ? T('钱包原币 ', 'Wallet ') + buyCny : buyCny) : ''}">${esc(L('求购'))} ${esc(fmtDisp(buy.buy_price, cur))}</span>`);
      }
      if (rep.volume) metrics.push(`<span title="${esc(T('日成交量', 'Daily volume'))}">${esc(L('量'))} ${esc(String(rep.volume))}</span>`);
      const metricsHtml = metrics.length ? `<div class="mini-metrics">${metrics.join('')}</div>` : '';
      return `<div class="card${noPrice ? ' no-price' : ''}${isSel ? ' sel' : ''}" data-key="${esc(s.key)}">
        <div class="wearbar"></div>
        <label class="chkwrap" title="${esc(T('勾选后可一键出售选中物品', 'Select to sell all selected items'))}">
          <input type="checkbox" class="chk" data-i="${idx}"${isSel ? ' checked' : ''}${lock}>
        </label>
        ${stackTag}
        <div class="img">${img}${wear}</div>
        <div class="meta">
          <div class="nm" title="${esc(s.name)}">${esc(s.name)}</div>
          <div class="priceline">
            <div class="pr">${price}</div>
            ${qtyRow}
          </div>
          ${cnyPrice}
          ${metricsHtml}
          <div class="cardacts">
            <button class="sellone" data-i="${idx}"${noPrice || busy || selling ? ' disabled' : ''}>${oneLabel}</button>
            <button class="detailbtn" data-i="${idx}" type="button" title="${esc(T('查看市场详情', 'Market details'))}" aria-label="${esc(T('查看市场详情', 'Market details'))}">↗</button>
            <button class="favbtn${fav ? ' on' : ''}" data-i="${idx}" type="button" title="${esc(T(fav ? '取消收藏' : '收藏', fav ? 'Remove favorite' : 'Add favorite'))}" aria-label="${esc(T(fav ? '取消收藏' : '收藏', fav ? 'Remove favorite' : 'Add favorite'))}">${fav ? '★' : '☆'}</button>
          </div>
        </div>
      </div>`;
    }).join('');
    observeImages();
    updateSelUI();
    if ($('feeSample')) renderSellPanel();
  }

  // 选中堆叠中「可售且有底价」的物品，按每种自定义数量展开
  function stackChosen(s) {
    const priced = s.items.filter((i) => i.sellable !== false && i.lowest);
    const max = priced.length || s.items.length;
    const qty = Math.min(Math.max(1, Number(qtyMap.get(s.key)) || max), max);
    return priced.slice(0, qty);
  }
  function selectedStacks() {
    return allStacks.filter((s) => selected.has(s.key));
  }
  function selectedSellableItems() {
    return selectedStacks().reduce((acc, s) => acc.concat(stackChosen(s)), []);
  }

  // 同步勾选计数与「一键出售选中」按钮文案/可用态
  function updateSelUI() {
    const n = selectedSellableItems().length;
    const cnt = $('selcnt');
    if (cnt) cnt.textContent = String(n);
    const btn = $('sellsel');
    if (btn) {
      $('sellcnt').textContent = String(n);
      btn.disabled = !n || busy || selling || !statusOk;
    }
    if ($('sellmask') && !$('sellmask').classList.contains('hidden')) renderSellPanel();
  }

  function refreshSell() {
    // pricing 只锁「再次抓价/停止」，不锁游戏切换、筛选与已取到价物品的选择/出售。
    const stopBtn = $('stop');
    if (stopBtn) { stopBtn.disabled = !selling; stopBtn.classList.toggle('hidden', !selling); }
    $('inv').disabled = busy || selling;
    $('price').disabled = pricing || busy || selling;
    const resumeBtn = $('resumeprice');
    if (resumeBtn) resumeBtn.disabled = pricing || busy || selling;
    const gs = $('game');
    if (gs) gs.disabled = busy || selling || !gs.value;
    if ($('appid')) $('appid').disabled = busy || selling;
    if ($('ctx')) $('ctx').disabled = busy || selling;
    refreshCardButtons();
    // 多选勾选框与一键出售按钮同步锁定态（抓价中不锁，已有底价即可选可卖）
    $('grid').querySelectorAll('.chk').forEach((c) => { c.disabled = busy || selling; });
    updateSelUI();
    if (confirmCtx) updateConfirmUI(false);
  }

  // 只更新卡片按钮状态与数量文案，避免重建整张网格导致图片重新加载。
  function refreshCardButtons() {
    $('grid').querySelectorAll('.sellone').forEach((b) => {
      const s = stacks[Number(b.dataset.i)];
      if (!s) return;
      const pricedCount = s.items.filter((i) => i.sellable !== false && i.lowest).length;
      const ok = pricedCount > 0;
      b.disabled = !ok || busy || selling;
      // 数量上限与 stackChosen 一致：按可售且有底价的件数收敛，而非全部件数
      const qty = Math.min(Math.max(1, Number(qtyMap.get(s.key)) || pricedCount), pricedCount || s.items.length);
      if (!ok) {
        // 保留「尚未抓价 / 真无挂单」与「抓取失败可重试」的区别，别一律写成无底价或未取到价
        const missingAfterFetch = pricesLoaded && !s.items.every((i) => i.no_market);
        b.textContent = L(missingAfterFetch ? '本种未取到价' : '本种无底价');
      } else {
        b.textContent = qty > 1 ? L('出售本种 ×') + qty : L('出售本种');
      }
    });
    $('grid').querySelectorAll('.qty').forEach((q) => { q.disabled = busy || selling; });
  }

  // 折叠/展开
  $('fab').addEventListener('click', () => {
    const willOpen = !$('panel').classList.contains('open');
    $('panel').classList.toggle('open', willOpen);
    if (!willOpen) { if (setOpen) closeSettings(); if (sideOpen) closeSide(); }
  });
  $('x').addEventListener('click', () => {
    $('panel').classList.remove('open');
    if (setOpen) closeSettings();
    if (sideOpen) closeSide();
  });
  $('logtoggle').addEventListener('click', () => {
    logExpanded = !logExpanded;
    logEl.classList.toggle('open', logExpanded);
    logEl.style.maxHeight = logExpanded ? '180px' : '';
    $('logtoggle').textContent = logExpanded ? T('收起日志 ▴', 'Hide log ▴') : T('日志 ▾', 'Log ▾');
  });
  logEl.classList.remove('open');
  logEl.style.maxHeight = '';
  $('lang').addEventListener('click', () => {
    lang = lang === 'zh' ? 'en' : 'zh';
    try { localStorage.setItem('sim_lang', lang); } catch (e) { /* 忽略 */ }
    applyLang();
    if (sideOpen) renderSide(); // 账号抽屉/倒余额等动态内容随语言立即重绘
    const ub = $('updatebar');
    if (ub) { ub.classList.add('hidden'); ub.textContent = ''; }
    clearLog();
    log(lang === 'zh' ? '已切换为中文' : 'Switched to English');
  });
  $('filterbtn').addEventListener('click', () => {
    $('drawer').classList.toggle('hidden');
    $('filterbtn').querySelector('.lbl').textContent = L('筛选');
  });
  $('drawerclose').addEventListener('click', () => {
    $('drawer').classList.add('hidden');
    $('filterbtn').querySelector('.lbl').textContent = L('筛选');
  });
  $('filterapply').addEventListener('click', () => {
    $('drawer').classList.add('hidden');
    $('filterbtn').querySelector('.lbl').textContent = L('筛选');
    renderGrid();
    log(T('筛选已应用：', 'Filters applied: ') + catFilterLabel($('catfilter').value));
    // v1.0.8：筛选确认后自动抓底价。
    // v1.1.0 修复：按钮隐藏后，续抓用尽轮次仍有失败件时，用户再点「应用筛选」
    // 必须能补抓（引擎命中缓存只请求未取到的），否则失败件永久无入口重试。
    // 依据物品实际状态判断是否有未取到价的件（不依赖 lastRun，换库存后也准确）
    const hasPending = items.some((i) => i.sellable !== false && !i.lowest && !i.no_market);
    const neverFetched = !pricesLoaded && !autoPriceDone;
    if (items.length && (neverFetched || hasPending) && !busy && !selling && apiReady()) {
      autoPriceDone = true;
      abortAutoResume = false;
      autoResumeTries = 0;
      log(L(!neverFetched && hasPending ? '筛选已确认，补抓未取到的底价…' : '筛选已确认，自动抓取底价…'));
      fetchPrices(true);
    }
  });
  $('game').addEventListener('change', onGameChange);
  if ($('sortby')) $('sortby').addEventListener('change', () => {
    sortMode = $('sortby').value || 'default';
    renderGrid();
  });
  $('catfilter').addEventListener('change', () => {
    const v = $('catfilter').value;
    renderGrid();
    log(T('分类筛选：', 'Category filter: ') + catFilterLabel(v));
  });
  $('hideunsellable').addEventListener('change', () => {
    renderGrid();
    log(L($('hideunsellable').checked ? '已开启隐藏不可售物品' : '已关闭隐藏（显示不可售物品）'));
  });
  $('hidepriceless').addEventListener('change', () => {
    renderGrid();
    log(L($('hidepriceless').checked ? '已开启隐藏无底价物品' : '已关闭隐藏（显示无底价物品）'));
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
  let loginWatchBusy = false;
  async function probeLogin() {
    try {
      const r = await fetch('https://steamcommunity.com/profiles/me/?xml=true', { credentials: 'same-origin', cache: 'no-store' });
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
      if (loginWatchBusy) return; // 上一次探测未返回时不要并发探测，避免重复开标签
      if (Date.now() - started > 180000) {
        stopLoginWatch();
        log(T('等待登录超时（3 分钟）。登录完成后点顶部状态卡即可打开库存页。', 'Sign-in wait timed out (3 min). After signing in, click the status card to open the inventory page.'));
        return;
      }
      loginWatchBusy = true;
      let logged = false;
      try { logged = await probeLogin(); } finally { loginWatchBusy = false; }
      if (logged) {
        stopLoginWatch();
        browserLoggedIn = true;
        log(T('检测到 Steam 会话已就绪，自动打开库存页…', 'Steam session detected, opening the inventory page…'));
        if (!openUrlDetect(invUrlFor(appid, ctx))) {
          log(T('浏览器拦截了自动开标签：点顶部状态卡即可打开库存页', 'Browser blocked the auto tab: click the status card to open the inventory page'));
          $('loginbtn').textContent = T('✓ 已登录：打开库存页', '✓ Signed in: Open inventory');
        }
      }
    }, 2500);
  }

  $('loginbtn').addEventListener('click', async () => {
    stopLoginWatch(); // 用户手动点击后旧轮询作废，避免稍后重复弹库存页
    // 始终优先新标签打开绝对 URL —— 与用户自己打开 Steam 的路径完全一致。
    // 之前在当前标签用 location.assign 整页导航，会让沉重的 Steam 应用在同一
    // 页面上下文里重新初始化（登录页/库存页本身很重），表现就是「很卡」。
    const [appid, ctx] = gamePair();
    const invUrl = invUrlFor(appid, ctx);
    let st = null;
    try { st = await window.SteamSeller.status(); } catch (e) { /* 未就绪按未登录处理 */ }
    // 本页全局变量齐备（含熔断恢复）→ 直接开库存
    if (st && st.logged_in && st.sessionid && !st.circuit_open) {
      log(T(`新标签打开库存 ${appid}/${ctx}…`, `Opening inventory ${appid}/${ctx} in a new tab…`));
      openUrl(invUrl);
      return;
    }
    stopLoginWatch();
    log(T('本页登录态读取不全，正在探测浏览器登录态…', 'Page globals incomplete, probing browser sign-in…'));
    $('loginbtn').textContent = T('探测登录态…', 'Detecting session…');
    if (await probeLogin()) {
      // 浏览器早已登录（此前多被误判成未登录）：一次点击直达库存，不再绕登录页
      browserLoggedIn = true;
      log(T('浏览器已有 Steam 登录态，直接打开库存页（无需再登录）', 'Steam session already active in this browser, opening inventory directly (no need to sign in again)'));
      $('loginbtn').textContent = T('打开所选游戏的库存页', 'Open inventory page');
      openUrl(invUrl);
      return;
    }
    const loginUrl = 'https://steamcommunity.com/login/home/?goto=' + encodeURIComponent(invUrl);
    log(T('新标签打开 Steam 登录页（登录后自动回库存并自动开库存页，无需再点第二次）…', 'Opening the Steam sign-in page in a new tab (it returns to the inventory and auto-loads it after sign-in)…'));
    openUrl(loginUrl);
    $('loginbtn').textContent = T('等待登录中…', 'Waiting for sign-in…');
    startLoginWatch(appid, ctx);
  });
  // 状态卡点击 = 原登录按钮动作（v1.0.8：按钮隐藏，界面更简洁）
  $('status').addEventListener('click', () => { $('loginbtn').click(); });
  // v1.5：主界面压价条与引擎隐藏字段 #under（最小单位）双向同步。
  // 输入框按「主货币单位」展示（如美元 0.05），引擎仍接收最小单位（5）。
  function priceUnit() {
    return Number((window.SteamSeller && window.SteamSeller.meta || {}).price_unit) || 100;
  }
  function priceDecimals() { return priceUnit() === 1 ? 0 : 2; }
  function listingToInput(listing) { return (Number(listing) / priceUnit()).toFixed(priceDecimals()); }
  function inputToUnits(v) {
    const raw = String(v == null ? '' : v).trim();
    if (!raw) return null;
    const n = Number(raw.replace(',', '.'));
    if (!isFinite(n)) return null;
    return Math.round(n * priceUnit());
  }
  function curSymbol(cur) {
    try { return fmt(0, cur).replace(/[0-9.,\s]/g, ''); } catch (e) { return ''; }
  }
  function setUndercutUnits(units) {
    const u = Math.max(0, Math.round(Number(units) || 0));
    $('under').value = String(u);
    if ($('underamt')) $('underamt').value = listingToInput(u);
    if (typeof renderSellPanel === 'function') renderSellPanel();
    return u;
  }
  function syncUndercutFromInput() {
    const u = inputToUnits($('underamt').value);
    if (u == null) return null;
    const clean = Math.max(0, u);
    $('under').value = String(clean);
    return clean;
  }
  function initPriceBar() {
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    $('pbcur').textContent = `${curSymbol(cur)} ${currencyNameOf(cur)}`.trim();
    const step = 1 / priceUnit();
    $('underamt').step = String(step);
    setUndercutUnits(Number($('under').value) || 0);
  }
  $('underamt').addEventListener('input', () => {
    const u = syncUndercutFromInput();
    if (u != null) { $('underamt').style.borderColor = ''; renderSellPanel(); }
  });
  $('underamt').addEventListener('change', () => {
    const u = syncUndercutFromInput();
    setUndercutUnits(u == null ? 0 : u);
  });
  $('underdec').addEventListener('click', () => {
    const u = syncUndercutFromInput();
    setUndercutUnits((u == null ? 0 : u) - 1);
  });
  $('underinc').addEventListener('click', () => {
    const u = syncUndercutFromInput();
    setUndercutUnits((u == null ? 0 : u) + 1);
  });
  $('mode').addEventListener('change', () => {
    const fixed = $('mode').value === 'fixed';
    $('fixedrow').classList.toggle('hidden', !fixed);
    $('minrow').classList.toggle('hidden', fixed);
    $('under').disabled = fixed;
    $('pricebar').classList.toggle('hidden', fixed); // 固定到手价模式下压价不适用
    $('underamt').disabled = fixed;
    $('underdec').disabled = fixed;
    $('underinc').disabled = fixed;
    renderSellPanel();
  });
  ['fixedp', 'minr', 'minr2'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('input', () => renderSellPanel());
  });

  function apiReady() {
    if (!window.SteamSeller) { log(T('引擎未就绪：请刷新 steamcommunity.com 页面', 'Engine not ready: refresh the steamcommunity.com page')); return false; }
    return true;
  }


  // ---- 检查更新（background 统一请求，避免页面 CSP / 跨域导致按钮失效） ----
  // "v1.3-beta" -> { nums:[1,3,0], pre:'beta' }；稳定版 pre 为空
  function parseVer(v) {
    const m = String(v == null ? '' : v).trim()
      .match(/^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-_ ]?(alpha|beta|rc)(?:[.\-_ ]?(\d+))?)?$/i);
    if (!m) return null;
    return {
      nums: [Number(m[1]), Number(m[2]), Number(m[3] || 0)],
      pre: m[4] ? (m[4].toLowerCase() + (m[5] || '')) : ''
    };
  }
  function verText(v) {
    const p = (v && v.nums) ? v : (parseVer(v) || { nums: [0, 0, 0], pre: '' });
    const base = p.nums[2] === 0 ? `${p.nums[0]}.${p.nums[1]}` : p.nums.join('.');
    if (!p.pre) return base;
    const m = p.pre.match(/^(alpha|beta|rc)(\d+)?$/);
    return base + '-' + (m ? m[1] + (m[2] ? '.' + m[2] : '') : p.pre);
  }
  function cmpVer(a, b) {
    const aa = (a && a.nums) ? a : { nums: a || [0, 0, 0], pre: '' };
    const bb = (b && b.nums) ? b : { nums: b || [0, 0, 0], pre: '' };
    for (let i = 0; i < 3; i++) {
      if (aa.nums[i] !== bb.nums[i]) return aa.nums[i] > bb.nums[i] ? 1 : -1;
    }
    const ap = aa.pre || '', bp = bb.pre || '';
    if (ap === bp) return 0;
    if (!ap) return 1;
    if (!bp) return -1;
    function preParts(s) {
      const m = s.match(/^(alpha|beta|rc)(\d+)?$/);
      return m ? [m[1], Number(m[2] || 0)] : [s, 0];
    }
    const a2 = preParts(ap), b2 = preParts(bp);
    const rank = { alpha: 0, beta: 1, rc: 2 };
    const ar = rank[a2[0]] == null ? 99 : rank[a2[0]];
    const br = rank[b2[0]] == null ? 99 : rank[b2[0]];
    if (ar !== br) return ar > br ? 1 : -1;
    if (a2[0] !== b2[0]) return a2[0] > b2[0] ? 1 : -1;
    if (a2[1] !== b2[1]) return a2[1] > b2[1] ? 1 : -1;
    return 0;
  }
  function releaseEntry(tag, url, prerelease, assetUrl) {
    const p = parseVer(tag);
    if (!p) return null;
    const tagText = String(tag || '').trim();
    return {
      tag: tagText,
      parsed: p,
      isPrerelease: !!prerelease || !!p.pre,
      url: url || RELEASES_URL,
      assetUrl: assetUrl || ''
    };
  }
  function pickLatest(list) {
    const arr = Array.isArray(list) ? list : (list && list.tag_name ? [list] : []);
    let best = null;
    arr.forEach((r) => {
      if (!r || r.draft) return;
      const tag = r.tag_name || r.name || '';
      const info = releaseEntry(tag, r.html_url, r.prerelease);
      if (info && (!best || cmpVer(info.parsed, best.parsed) > 0)) best = info;
    });
    return best;
  }
  function attachStable(best, list) {
    const arr = Array.isArray(list) ? list : (list && list.tag_name ? [list] : []);
    let stable = null;
    arr.forEach((r) => {
      if (!r || r.draft || r.prerelease) return;
      const info = releaseEntry(r.tag_name || '', r.html_url, false);
      if (info && !info.isPrerelease && (!stable || cmpVer(info.parsed, stable.parsed) > 0)) stable = info;
    });
    if (stable) { best.stableTag = stable.tag; best.stableUrl = stable.url; }
    return best;
  }
  function releaseAssetUrl(rel, releases, tag) {
    if (Array.isArray(releases)) {
      const hit = releases.find((r) => r && !r.draft && String(r.tag_name || '') === String(tag || ''));
      if (hit && Array.isArray(hit.assets)) {
        const zips = hit.assets.filter((a) => a && typeof a.browser_download_url === 'string' && /\.zip(\?|$)/i.test(a.browser_download_url));
        const pref = zips.find((a) => /^SIM[_-]/i.test(String(a.name || ''))) || zips[0];
        if (pref) return pref.browser_download_url;
      }
    }
    if (rel && rel.assetUrl) return rel.assetUrl;
    return tag ? `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}/SIM_${encodeURIComponent(tag)}.zip` : '';
  }
  async function fetchLatestRelease() {
    // 关键修复：扩展 MAIN world 直接 fetch GitHub 会被 Steam CSP 拦截；改走 background SW。
    const data = await bgSend('sim:check-update', { force: true }, 15000);
    if (!data || !data.ok) throw new Error(T('更新服务不可用', 'Update service unavailable'));
    let best = null;
    if (Array.isArray(data.releases) && data.releases.length) {
      best = pickLatest(data.releases);
      if (best) attachStable(best, data.releases);
    }
    if (!best && Array.isArray(data.tags) && data.tags.length) {
      const mapped = data.tags.map((t) => ({
        tag_name: t && t.name ? t.name : '',
        html_url: (t && t.name) ? (`https://github.com/${REPO}/releases/tag/${encodeURIComponent(t.name)}`) : ''
      }));
      best = pickLatest(mapped);
    }
    const meta = data.meta;
    if (meta && typeof meta === 'object') {
      const tag = meta.tag || meta.tag_name || meta.version;
      const mi = releaseEntry(tag, meta.url || meta.html_url, meta.prerelease);
      if (mi && (!best || cmpVer(mi.parsed, best.parsed) > 0)) best = mi;
      const st = meta.stable || {};
      const stTag = st.tag || st.tag_name || '';
      if (best && (stTag || st.url) && !best.stableUrl) {
        best.stableTag = stTag;
        best.stableUrl = st.url || (stTag ? `https://github.com/${REPO}/releases/tag/${encodeURIComponent(stTag)}` : '');
      }
    }
    if (!best) throw new Error(T('无版本标签', 'No version tags'));
    best.assetUrl = releaseAssetUrl(best, data.releases, best.tag);
    if (!best.stableTag && best.stableUrl) best.stableTag = String(best.stableUrl).split('/').pop();
    return best;
  }

  let updateBusy = false;
  let downloadingUpdate = false;
  async function promptDownloadUpdate(rel) {
    if (!rel || !rel.assetUrl || downloadingUpdate) return;
    const _m = (window.SteamSeller && window.SteamSeller.meta) || {};
    const curText = verText(parseVer(String(_m.version || '1.5') + (_m.channel ? '-' + _m.channel : '')) || { nums: [1, 5, 0], pre: '' });
    const ok = window.confirm(T(
      `发现新版本 ${rel.tag}（当前 v${curText}）。\n\n现在下载更新包到本机下载目录吗？下载完成后会打开所在文件夹并提示替换步骤。`,
      `New version ${rel.tag} found (current v${curText}).\n\nDownload the update package to your Downloads folder now? The folder will open after download with replacement steps.`));
    if (!ok) return;
    downloadingUpdate = true;
    const bar = $('updatebar');
    bar.className = 'updatebar new';
    bar.innerHTML = esc(T(`正在下载 ${rel.tag} 更新包…`, `Downloading ${rel.tag} update package…`));
    const filename = `SIM_${rel.tag}.zip`;
    const r = await bgSend('sim:download-update', { url: rel.assetUrl, filename: filename }, 10000);
    if (!r || !r.ok) {
      downloadingUpdate = false;
      bar.className = 'updatebar bad';
      const errText = r && r.error === 'invalid_url' ? T('更新链接无效', 'Invalid update URL')
        : r && r.error === 'downloads_unavailable' ? T('浏览器未开放下载接口', 'Downloads API unavailable')
        : T('更新包下载启动失败', 'Failed to start update download');
      bar.innerHTML = esc(errText + (r && r.error ? '：' + r.error : '')) +
        ` · <a href="${esc(rel.url)}" target="_blank" rel="noopener noreferrer">${esc(T('手动下载', 'Download manually'))}</a>`;
      log(T('检查更新：', 'Update check: ') + errText);
      return;
    }
    log(T(`开始下载更新包 ${filename}…`, `Downloading update package ${filename}…`));
    const dlId = r.downloadId;
    let shownDone = false;
    for (let i = 0; i < 120 && downloadingUpdate; i++) {
      await new Promise((res) => setTimeout(res, 1000));
      const st = await bgSend('sim:update-download-status', { downloadId: dlId }, 2500);
      if (!st || !st.ok) continue;
      if (st.state === 'in_progress') {
        bar.innerHTML = esc(T(`正在下载 ${rel.tag} 更新包…`, `Downloading ${rel.tag} update package…`)) +
          ` (${i + 1}s)`;
      } else if (st.state === 'complete') {
        shownDone = true;
        downloadingUpdate = false;
        bar.className = 'updatebar new';
        bar.innerHTML = esc(T(
          `更新包 ${filename} 已下载到：${st.filename || filename}。请解压覆盖原扩展文件夹，然后在扩展管理页点击“重新加载”。`,
          `Update package ${filename} saved to: ${st.filename || filename}. Extract it over your extension folder, then click "Reload" on the extensions page.`)) +
          ` · <a href="#" id="updOpenExt">${esc(T('打开扩展管理页 →', 'Open extensions page →'))}</a>` +
          ` · <a href="${esc(rel.url)}" target="_blank" rel="noopener noreferrer">${esc(T('发布页', 'Release page'))}</a>`;
        const oe = $('updOpenExt');
        if (oe) oe.addEventListener('click', (ev) => { ev.preventDefault(); bgSend('sim:open-extensions', {}, 1500); });
        log(T(`更新包已下载：${st.filename || filename}（解压覆盖原扩展目录后重新加载）`,
          `Update package downloaded: ${st.filename || filename} (extract over the extension folder and reload)`));
        break;
      } else if (st.state === 'interrupted') {
        shownDone = true;
        downloadingUpdate = false;
        bar.className = 'updatebar bad';
        bar.innerHTML = esc(T('更新包下载中断：', 'Update download interrupted: ') + (st.error || '')) +
          ` · <a href="${esc(rel.url)}" target="_blank" rel="noopener noreferrer">${esc(T('手动下载', 'Download manually'))}</a>`;
        log(T('检查更新：更新包下载中断 ', 'Update check: download interrupted ') + (st.error || ''));
        break;
      }
    }
    if (!shownDone && downloadingUpdate) {
      downloadingUpdate = false;
      bar.className = 'updatebar new';
      bar.innerHTML = esc(T('更新包仍在下后台下载；完成后会通知并打开所在文件夹。',
        'Update package is still downloading in the background; you will be notified and the folder will open when done.'));
    }
  }

  async function checkUpdate(autoPrompt) {
    const bar = $('updatebar');
    const meta = (window.SteamSeller && window.SteamSeller.meta) || {};
    const curRaw = String(meta.version || '1.0.0') + (meta.channel ? '-' + meta.channel : '');
    const cur = parseVer(curRaw) || { nums: [0, 0, 0], pre: '' };
    const curText = verText(cur);
    if (updateBusy) return null;
    updateBusy = true;
    try {
      const rel = await fetchLatestRelease(Date.now());
      const cmp = cmpVer(rel.parsed, cur);
      const stableTag = rel.stableTag ? String(rel.stableTag) : (rel.stableUrl ? 'v1.2' : '');
      const stableLink = rel.stableUrl || RELEASES_URL;
      if (cmp > 0) {
        const canDownload = !!rel.assetUrl;
        const dlBtn = canDownload ? ` · <button type="button" class="smini" id="updDownload">${esc(T('下载并安装更新包', 'Download & install update'))}</button>` : '';
        if (rel.isPrerelease) {
          bar.className = 'updatebar new warn';
          const hint = stableTag
            ? T(`预发行版本，可能不稳定；建议继续使用 ${esc(stableTag)} 正式版`,
                `Pre-release, may be unstable; keep using stable ${esc(stableTag)}`)
            : T('预发行版本，可能不稳定；不建议日常使用', 'Pre-release, may be unstable; not for daily use');
          bar.innerHTML = T(
            `发现预发行版 <b>${esc(rel.tag)}</b> · ${hint}${dlBtn} · ` +
              `<a href="${esc(rel.url)}" target="_blank" rel="noopener noreferrer">查看 →</a>`,
            `Pre-release <b>${esc(rel.tag)}</b> · ${hint}${dlBtn} · ` +
              `<a href="${esc(rel.url)}" target="_blank" rel="noopener noreferrer">View →</a>`);
          log(T(`检查更新：发现预发行版 ${rel.tag}（可能不稳定）`,
            `Update check: pre-release ${rel.tag} (may be unstable)`));
        } else {
          bar.className = 'updatebar new';
          bar.innerHTML = T(
            `发现新版本 <b>${esc(rel.tag)}</b>（当前 v${esc(curText)}）${dlBtn} · ` +
              `<a href="${esc(rel.url)}" target="_blank" rel="noopener noreferrer">查看更新 →</a>`,
            `New version <b>${esc(rel.tag)}</b> (current v${esc(curText)})${dlBtn} · ` +
              `<a href="${esc(rel.url)}" target="_blank" rel="noopener noreferrer">View update →</a>`);
          log(T(`检查更新：发现新版本 ${rel.tag}`, `Update check: new version ${rel.tag}`));
        }
        const dl = $('updDownload');
        if (dl) dl.addEventListener('click', () => promptDownloadUpdate(rel));
        if (autoPrompt) promptDownloadUpdate(rel);
      } else if (cur.pre) {
        bar.className = 'updatebar warn';
        const hint = rel.stableUrl
          ? T('可能不稳定', 'may be unstable')
          : (stableTag
              ? T(`可能不稳定，建议使用 ${esc(stableTag)} 正式版`,
                  `may be unstable; use stable ${esc(stableTag)}`)
              : T('可能不稳定，不建议日常使用', 'may be unstable; not for daily use'));
        const link = rel.stableUrl
          ? ` · <a href="${esc(stableLink)}" target="_blank" rel="noopener noreferrer">${esc(T(`下载 ${stableTag || 'v1.2'} 正式版 →`, `Get stable ${stableTag || 'v1.2'} →`))}</a>`
          : '';
        bar.innerHTML = T(`当前预发行版 <b>v${esc(curText)}</b> · ${hint}${link}`,
          `Current pre-release <b>v${esc(curText)}</b> · ${hint}${link}`);
        log(T(`检查更新：当前为预发行版 v${curText}（可能不稳定）`,
          `Update check: current pre-release v${curText} (may be unstable)`));
      } else if (cmp < 0) {
        bar.className = 'updatebar';
        bar.innerHTML = T(`当前 v${esc(curText)} 高于已发布版本 <b>${esc(rel.tag)}</b>`,
          `Current v${esc(curText)} is ahead of published <b>${esc(rel.tag)}</b>`);
        log(T(`检查更新：当前 v${curText} 高于已发布版本 ${rel.tag}`,
          `Update check: current v${curText} is ahead of published ${rel.tag}`));
      } else {
        bar.className = 'updatebar';
        bar.innerHTML = T(`已是最新版本 <b>v${esc(curText)}</b>`,
          `Up to date: <b>v${esc(curText)}</b>`);
        log(T('检查更新：已是最新版本', 'Update check: already up to date'));
      }
      return rel;
    } catch (e) {
      const rawMsg = String((e && e.message) || e);
      const errMsg = rawMsg === 'update_fetch_failed' ? T('更新服务不可用', 'Update service unavailable') : rawMsg;
      bar.className = 'updatebar bad';
      bar.innerHTML = T(`检查失败：${esc(errMsg)} · `,
        `Check failed: ${esc(errMsg)} · `) +
        `<a href="${RELEASES_URL}" target="_blank" rel="noopener noreferrer">${esc(T('手动查看', 'View manually'))}</a>`;
      log(T('检查更新失败：', 'Update check failed: ') + errMsg);
      return null;
    } finally {
      updateBusy = false;
      $('upd').disabled = false;
    }
  }

  $('upd').addEventListener('click', async () => {
    $('updatebar').classList.remove('hidden');
    $('updatebar').className = 'updatebar';
    $('updatebar').textContent = T('正在检查更新…', 'Checking for updates…');
    $('upd').disabled = true;
    await checkUpdate(true);
  });

  // 登录态
  async function checkStatus() {
    if (!apiReady()) return;
    const seq = ++statusSeq;
    const st = $('status');
    try {
      const d = await window.SteamSeller.status();
      if (seq !== statusSeq) return;
      const m = window.SteamSeller.meta;
      statusOk = !!(d.logged_in && d.sessionid && !d.circuit_open);
      if (statusOk) {
        st.className = 'status ok';
        const acct = d.account || {};
        const nm = acct.name || L('Steam 玩家');
        const initial = esc(String(nm).charAt(0).toUpperCase() || 'S');
        const avatar = acct.avatar;
        // 钱包余额（engine.status().balance，最小单位）。null=读不到，不显示。
        // v1.1.0 UI 大改：steamid / 会话正常 / 手续费规则等冗余文字全部移入 title 悬浮，
        // 主视觉只保留头像 + 昵称 + 币种 + 钱包胶囊 + 几何状态点 + 费率几何标记。
        // v1.5.2：始终显式显示钱包币种代码（如 UAH），并追加人民币参考价，方便转区用户理解数值。
        const curName = currencyNameOf(m.currency_code) || String(d.currency || m.currency_name || '').toUpperCase();
        const bal = d.balance != null ? fmt(d.balance, m.currency_code) : null;
        const cnyBal = bal != null && !isCnyWallet() ? cnyTextRaw(d.balance, m.currency_code) : '';
        const balHtml = bal != null
          ? `<span class="wallet">${esc(L('余额 '))}${esc(bal)}${cnyBal
              ? `<span class="cnyref inline" title="${esc(cnyNoteTitle())}">${esc(cnyBal)}</span>` : ''}</span>`
          : '';
        const rate = fxRateFor(m.currency_code);
        const rateTip = rate > 0 && curName && curName !== 'CNY'
          ? ` · 1 ${curName} ≈ ¥${fmtFxRate(1 / rate)}` : '';
        const feeTip = `${esc(L('手续费 '))}${(m.fee_percent * 100).toFixed(0)}% + ` +
          `${(m.publisher_fee * 100).toFixed(0)}% · ${m.use_round ? 'round' : 'floor'} · ` +
          `steamid ${esc(d.steamid)}`;
        st.innerHTML =
          `<div class="acct">` +
            (avatar
              ? `<img class="ava" id="ava" src="${esc(avatar)}" alt="">` +
                `<span class="ava-fb" id="avafb">${initial}</span>`
              : `<span class="ava-fb" style="display:flex">${initial}</span>`) +
            `<div class="who"><div class="nm" title="${esc(nm)}">${esc(nm)}</div>` +
              `<div class="sub"><span class="dot" title="${esc(L('会话正常'))}"></span>` +
                `<span>${esc(L('已登录'))}</span>` +
                `<span class="curcode" title="${esc(T('Steam 钱包币种', 'Steam wallet currency'))}">${esc(curName)}</span>` +
                `${balHtml}</div></div>` +
            `<span class="fee" title="${esc(L('费率与账户详情'))}${T('：', ': ')}${feeTip}">%</span>` +
          `</div>`;
        st.title = `${L('已登录')} · ${curName}${rateTip}${bal != null ? ' · ' + L('余额 ') + bal + (cnyBal ? ' (' + cnyBal + ')' : '') : ''}`;
        updateCnyButton();
        loadFxInfo();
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
        st.textContent = L(d.circuit_open ? '已熔断：连续错误过多，请刷新页面后重试'
          : (!d.logged_in ? '未登录：请先在当前页面登录 Steam'
            : '缺少 sessionid：刷新 Steam 页面后重试（禁止空 sessionid 提交）'));
        // 本页状态不全时探测一次浏览器登录态：浏览器早已登录就直接引导开库存，
        // 不再让用户去走一遍登录页
        probeLogin().then((ok) => {
          if (seq !== statusSeq) return;
          if (!ok || selling || busy || statusOk) return;
          browserLoggedIn = true;
          st.className = 'status';
          st.innerHTML = L('浏览器已有 Steam 登录态（本页全局变量缺失），<br>点此状态卡可打开库存页。');
          $('loginbtn').textContent = L('打开所选游戏的库存页');
          refreshSell();
          // 不重走 checkStatus：本页全局变量缺失时引擎仍无法抓库存，重走只会循环探测；
          // 用户点状态卡打开库存页（新页面有全局变量）后自动流程会正常触发。
        });
      }
    } catch (e) {
      if (seq !== statusSeq) return;
      statusOk = false; st.className = 'status bad';
      st.textContent = T('状态读取失败：', 'Status read failed: ') + humanErr(e);
    }
    $('loginbtn').textContent = L(statusOk ? '打开所选游戏的库存页'
      : (browserLoggedIn ? '打开所选游戏的库存页' : '去 Steam 登录'));
    if (statusOk) { try { await ensureCatalog(); } catch (e) { /* 回退预设 */ } }
    refreshSell();
    if (statusOk) tryAutoFetch();
  }

  function gamePair() {
    const v = $('game').value;
    if (v === 'custom') {
      const a = Math.floor(Number($('appid').value));
      const c = Math.floor(Number($('ctx').value));
      return [String(a > 0 ? a : 730), String(c > 0 ? c : 2)];
    }
    const m = /^(\d+)_(\d+)$/.exec(v);
    if (m) return [m[1], m[2]];
    if (inventoryCatalog && inventoryCatalog.length) {
      return [inventoryCatalog[0].appid, inventoryCatalog[0].ctx];
    }
    const first = Object.keys(GAMES)[0];
    return [GAMES[first][0], GAMES[first][1]];
  }

  // v1.6：主界面切换库存分类时立即重抓库存并自动抓底价（不再只切显隐）。
  async function onGameChange() {
    syncCustomRow();
    const v = $('game').value;
    if (v === 'custom' || !/^\d+_\d+$/.test(v)) return;
    if (!statusOk || busy || selling || !apiReady()) return;
    if (/\/inventory\/?$/.test(location.pathname || '')) {
      try { history.replaceState(null, '', location.pathname + location.search + '#' + v); } catch (e) { /* 忽略 */ }
    }
    autoGuardKey = location.href;
    // 抓价中切换游戏：立即中断当前抓价，再载入新游戏并抓新库存底价
    if (pricing || activePricePromise) {
      log(T('已中断当前底价抓取，切换库存分类…', 'Current price fetch interrupted; switching inventory…'));
      await abortPricingAndWait();
    }
    log(T(`切换库存：${gameLabelByKey(v)}…`, `Switching inventory: ${gameLabelByKey(v)}…`));
    const ok = await loadInventory(true);
    if (ok && items.length) await fetchPrices(true);
  }

  // ---- v1.0.8 打开所选游戏库存页自动抓库存 + 底价 ----
  // 仅 steamcommunity.com 的 /my/inventory 或 /profiles/<id>/inventory，
  // 且 URL hash 的 appid_ctx 与当前选择一致时触发；市场页/其他游戏页不动。
  let autoGuardKey = '';
  function inventoryHashPair() {
    if (!/\/inventory\/?$/.test(location.pathname || '')) return null;
    const m = /^#(\d+)_(\d+)/.exec(location.hash || '');
    if (m) return [m[1], m[2]];
    // v1.1.2：手动打开的库存页通常没有 #appid_ctx（用户从 Steam 自己点进库存、
    // 或以前的旧链接），此前直接 return null 导致自动抓库存不触发、网格空白。
    // 无 hash 时回退到当前下拉选择，保证任何库存页都能自动抓。
    return gamePair();
  }
  async function tryAutoFetch() {
    if (document.hidden) return; // 后台标签页不抢抓价；切回可见时由 visibilitychange 触发
    if (!statusOk || busy || selling || !window.SteamSeller || confirmCtx) return;
    const pair = inventoryHashPair();
    if (!pair) return;
    try { await ensureCatalog(); } catch (e) { /* 回退预设 */ }
    // await 期间用户可能已发起抓库存/出售或打开确认弹窗；重新校验，避免抢跑/浪费 autoGuardKey
    if (!statusOk || busy || selling || confirmCtx || !window.SteamSeller) return;
    // v1.1.1：以 URL hash 的 appid_ctx 为准（popup 选择游戏后打开的库存页即带此 hash）。
    // v1.6：实际库存分类里没有该 hash 时，自动切到用户真实拥有的第一个分类并同步地址，
    // 避免下拉停留在不存在的游戏（例如没有 Dota 库存却选中 Dota）。
    const [appid, ctx] = pair;
    const hashKey = appid + '_' + ctx;
    const sel = $('game');
    sel.disabled = false;
    if (inventoryCatalog) renderGameOptions(inventoryCatalog, catalogFallback);
    const hasOption = Array.from(sel.options).some((o) => o.value === hashKey);
    if (hasOption) {
      if (sel.value !== hashKey) {
        sel.value = hashKey;
        syncCustomRow();
        log(L('已按库存页地址切换到 ') + gameLabelByKey(hashKey));
      }
    } else if (!catalogFallback && inventoryCatalog && inventoryCatalog.length) {
      const chosenKey = inventoryCatalog[0].key;
      if (sel.value !== chosenKey) { sel.value = chosenKey; syncCustomRow(); }
      log(T(`未发现 ${appid}/${ctx} 库存，已切换到 ${gameLabelByKey(chosenKey)}`,
        `No ${appid}/${ctx} inventory found; switched to ${gameLabelByKey(chosenKey)}`));
      if (/\/inventory\/?$/.test(location.pathname || '')) {
        try { history.replaceState(null, '', location.pathname + location.search + '#' + chosenKey); } catch (e) { /* 忽略 */ }
      }
    } else if (sel.value !== 'custom') {
      // 回退预设清单里也没有该 hash：走自定义 appid/contextid
      $('appid').value = appid; $('ctx').value = ctx;
      sel.value = 'custom';
      syncCustomRow();
    } else {
      $('appid').value = appid; $('ctx').value = ctx;
    }
    const key = location.href;
    if (autoGuardKey === key) return;
    autoGuardKey = key;
    // v1.1.2：库存与底价一起抓，不必等筛选确认。
    log(T('检测到所选游戏库存页，自动抓取库存并随后抓取底价…', 'Selected game inventory detected. Loading inventory, then prices…'));
    const ok = await loadInventory(true);
    // 库存为空（未登录/接口失败）时不进入抓价，避免误报「请先抓库存」
    if (ok && items.length) {
      log(T('库存就绪，紧接着自动抓取底价…', 'Inventory ready, fetching prices next…'));
      await fetchPrices(true);
    }
  }
  // v1.3：Steam 库存页内点游戏标签只改 URL hash、不刷新页面（旧版只在页面加载时
  // 自动抓一次，切游戏后面板一直停在旧库存）。监听 hashchange 重新走自动流程；
  // 若当时正忙，loadInventory / fetchPrices 收尾时会再次调用 tryAutoFetch 补触发。
  window.addEventListener('hashchange', () => { tryAutoFetch(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    const key = location.href;
    if (autoGuardKey !== key) { tryAutoFetch(); return; }
    if (pricesLoaded && !pricing && !busy && !selling && !abortAutoResume &&
        pendingPriceItems().length > 0 && autoResumeTries < AUTO_RESUME_MAX) {
      scheduleAutoResume();
    }
  });
  // 其他可见标签页抢占抓价租约时，后台会转发 stop-fetch 事件让本标签立即让出
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.__sim !== 'evt' || d.event !== 'stop-fetch') return;
    leasePreempted = true;
    if (window.SteamSeller && (pricing || activePricePromise)) {
      if (window.SteamSeller.stop) window.SteamSeller.stop();
      log(T('其他标签页开始抓取底价，本标签页已暂停让出…', 'Another tab started pricing; this tab paused to yield…'));
    }
  });

  // 抓库存（按钮与库存页自动流程共用）
  async function loadInventory(auto) {
    if (!apiReady() || busy || selling) return false;
    // 抓价中重新抓库存（如切换游戏/点重抓）：先中断旧抓价，避免两轮网络请求互相干扰
    if (pricing || activePricePromise) await abortPricingAndWait();
    if (!apiReady() || busy || selling) return false;
    if (confirmCtx) closeConfirm(); // 换库存/重抓时关闭旧确认弹窗，避免误卖旧快照
    const [appid, ctx] = gamePair();
    busy = true; refreshSell();
    // v1.1.5：新一轮库存 = 新的抓价会话，取消上一轮遗留的自动补抓、重置计数与中止标志。
    if (autoResumeTimer) { clearTimeout(autoResumeTimer); autoResumeTimer = null; }
    autoResumeTries = 0; abortAutoResume = false; leasePreempted = false;
    window.SteamSeller.reset();
    // 库存翻页期间并行预取后台静默缓存，收益隐藏在库存加载时间里（不再在抓价前阻塞等 600ms）
    startBgPricePrefetch();
    items = [];
    clearPreview();
    hiddenInfo = { total: 0, hidden: 0, reasons: {} };
    pricesLoaded = false;
    autoPriceDone = false;
    showProgress(L('读取中'), null);
    const invLabel = gameLabelByKey(appid + '_' + ctx);
    log(T(`${auto ? '自动' : ''}抓取库存 ${invLabel}…（自动翻页，自动隐藏不可售物品）`,
      `${auto ? 'Auto ' : ''}loading inventory ${invLabel}… (auto-paging, unsellable items hidden)`));
    let ok = true;
    try {
      items = await window.SteamSeller.loadInventory(appid, ctx, (n) => {
        if (n % 100 === 0) log(T(`已读取 ${n} 件…`, `Loaded ${n} items…`));
        showProgress(L('读取中') + ' ' + n, null);
      }, { includeUnsellable: true });
      hiddenInfo = items.hidden || hiddenInfo;
      const sellableCount = items.filter((i) => i.sellable !== false).length;
      log(T(`抓到 ${sellableCount} 件可售物品（库存共 ${items.length} 件）`,
        `Loaded ${sellableCount} sellable items (inventory total ${items.length})`));
      if (hiddenInfo.hidden) {
        const reasons = Object.keys(hiddenInfo.reasons || {})
          .map((k) => `${L(k)} ${hiddenInfo.reasons[k]}`).join(lang === 'zh' ? '、' : ', ');
        log(T(`已自动隐藏 ${hiddenInfo.hidden} 件不可售物品（${reasons}）`,
          `Auto-hidden ${hiddenInfo.hidden} unsellable items (${reasons})`));
      }
      if (hiddenInfo.coolDownDays > 0) {
        log(T(`提示：物品带有令牌重置后的历史冷却标记（${hiddenInfo.coolDownDays} 天），已按 SEE 规则视为可上架，不阻挡出售`,
          `Note: items carry a legacy trade-hold marker from a token reset (${hiddenInfo.coolDownDays} days); following SEE rules they are treated as listable and not blocked.`));
      }
    } catch (e) { ok = false; log(T('库存失败：', 'Inventory failed: ') + humanErr(e)); }
    if (ok) {
      reportWalletToBg(); reportInventoryToBg();
      // 库存一就绪就开始拉第三方批量表：与渲染/筛选/用户操作重叠，抓价时直接复用
      prefetchThirdPartyPrices();
      // 若随后没有进入页面内抓价（如只点“抓库存”），短延迟后唤醒后台静默补齐底价
      setTimeout(() => {
        if (!pricing && !busy && !selling && items.length) bgSend('sim:kick', {}, 1000);
      }, 1600);
    }
    hideProgress();
    busy = false; renderGrid(); refreshSell(); refreshResumeButton();
    // v1.3：忙碌期间若有 hashchange，收尾时补触发自动流程（同 URL 由 autoGuardKey 拦截）。
    tryAutoFetch();
    return ok;
  }
  $('inv').addEventListener('click', () => loadInventory(false));

  // 抓底价
  // 实时点亮卡片（v1.0.5）：价格逐件到手就补到对应卡片上，不等整批抓完 ——
  // 首屏几秒内就能看到价格，视觉上不再「点了没动静」。
  function patchCardPrice(it) {
    if (!it || !it.lowest) return;
    const key = (it.name || '') + '\u0001' + (it.wear || '');
    const idx = stacks.findIndex((s) => s.key === key);
    if (idx < 0) return;
    const card = $('grid').children[idx];
    if (!card || !card.classList || !card.classList.contains('card')) return;
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const pk = String(it.lowest) + '|' + String(cur);
    const pr = card.querySelector('.pr');
    if (pr && card.dataset.priceKey !== pk) {
      pr.innerHTML = `${esc(fmtDisp(it.lowest, cur))} <small>${esc(L('/ 件'))}</small>`;
      card.dataset.priceKey = pk;
    }
    const cnyEl = card.querySelector('.cardcny');
    if (cnyEl) {
      const cnyTxt = altPriceText(it.lowest, cur);
      cnyEl.textContent = cnyTxt;
      cnyEl.title = cnyTxt
        ? (isDispOverride() ? T('钱包原币金额；实际挂牌与结算使用该币种', 'Wallet-currency amount; listing and settlement use this currency') : cnyNoteTitle())
        : '';
    }
    card.classList.remove('no-price');
    const s = stacks[idx];
    const pricedCount = s ? s.items.filter((i) => i.sellable !== false && i.lowest).length : 1;
    const btn = card.querySelector('.sellone');
    if (btn && pricedCount > 0) {
      const qty = Math.min(Math.max(1, Number(qtyMap.get(s.key)) || pricedCount), pricedCount);
      // 抓价中即可选中/提交已取到底价的物品，不再等 100% 完成才解锁
      btn.disabled = selling || busy;
      btn.textContent = qty > 1 ? L('出售本种 ×') + qty : L('出售本种');
    }
    updateSelUI();
  }
  // 缓存命中的价格没有逐件 ref 回调：一次性把已有序的卡片价格补齐显示。
  function patchAllPricedCards() {
    stacks.forEach((s) => {
      const it = s.items.find((i) => i.sellable !== false && i.lowest);
      if (it) patchCardPrice(it);
    });
  }

  // v1.1.5：统计"仍未取到价"的可售件（既无 lowest、又未被判定为市场明确无数据）。
  // 这些是中断/限流用尽后续抓的目标；引擎缓存命中会跳过已取到的，只请求这些件。
  function pendingPriceItems() {
    return items.filter((i) => i.sellable !== false && !i.lowest && !i.no_market);
  }
  // 中断抓价并等待旧抓价 Promise 收口：切换游戏/库存或开始出售前调用，防止旧回调写坏新状态。
  async function abortPricingAndWait() {
    if (!pricing && !activePricePromise) return;
    abortAutoResume = true;
    if (autoResumeTimer) { clearTimeout(autoResumeTimer); autoResumeTimer = null; }
    priceRunToken++;
    pricing = false;
    if (window.SteamSeller && window.SteamSeller.stop) window.SteamSeller.stop();
    const p = activePricePromise;
    if (p) {
      try { await p; } catch (e) { /* 忽略收口异常 */ }
    }
    if (activePricePromise === p) activePricePromise = null;
    hideProgress();
    $('price').textContent = L('抓底价');
    refreshSell();
    refreshResumeButton();
  }
  // 根据是否仍有未取到的可售件，显示或隐藏可见的「续抓剩余」按钮。
  function refreshResumeButton() {
    const btn = $('resumeprice');
    if (!btn) return;
    const pending = pendingPriceItems().length;
    if (pending > 0 && !pricing && !busy && !selling && pricesLoaded) {
      btn.textContent = L('续抓剩余') + ' ' + pending;
      btn.disabled = false;
      btn.classList.remove('hidden');
    } else {
      btn.classList.add('hidden');
      btn.disabled = pricing || busy || selling;
    }
  }

  // ---- 后台静默抓价桥接（panel MAIN world → bridge ISOLATED → background SW） ----
  function bgSend(type, payload, timeoutMs) {
    return new Promise((resolve) => {
      const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      let done = false;
      const finish = (v) => { if (done) return; done = true; clearTimeout(timer); window.removeEventListener('message', onMsg); resolve(v); };
      const onMsg = (e) => {
        if (e.source !== window) return;
        const d = e.data;
        if (!d || d.__sim !== 'res' || d.id !== id) return;
        finish(d.ok ? d.data : null);
      };
      const timer = setTimeout(() => finish(null), timeoutMs || 800);
      window.addEventListener('message', onMsg);
      try { window.postMessage({ __sim: 'req', id, type, payload: payload || {} }, '*'); } catch (err) { finish(null); }
    });
  }
  function reportWalletToBg() {
    const m = window.SteamSeller && window.SteamSeller.meta;
    if (!m) return;
    bgSend('sim:wallet', { currency: m.currency_code, currencyName: m.currency_name, priceUnit: m.price_unit });
  }
  function reportInventoryToBg() {
    const map = new Map();
    items.forEach((it) => {
      if (!it || it.sellable === false || !it.name) return;
      const k = String(it.appid) + '|' + it.name;
      if (!map.has(k)) map.set(k, { appid: String(it.appid), name: String(it.name) });
    });
    const pair = gamePair();
    const scope = String(pair[0]) + '_' + String(pair[1]);
    if (map.size) bgSend('sim:inventory', { items: Array.from(map.values()), scope }, 1500);
  }

  // 预取后台价格表并灌入引擎缓存。面板 reset 后立即调用，通常与库存翻页耗时重叠完成。
  function startBgPricePrefetch() {
    const gen = ++bgSeedGeneration;
    bgSeedPromise = bgSend('sim:getPrices', {}, 1500).then((resp) => {
      if (gen !== bgSeedGeneration) return 0;
      bgSeedAt = Date.now();
      if (!resp || !resp.prices || !window.SteamSeller || !window.SteamSeller.seedPrices) return 0;
      // 丢弃币种不一致的缓存价格（钱包切换后后台会清空价格表）
      const cur = (window.SteamSeller.meta || {}).currency_code;
      const rw = resp.wallet && resp.wallet.currency;
      if (cur != null && rw != null && Number(cur) !== Number(rw)) return 0;
      return window.SteamSeller.seedPrices(resp.prices);
    }).catch(() => { bgSeedAt = Date.now(); return 0; });
    return bgSeedPromise;
  }
  async function waitForBgSeed(maxMs) {
    let p = bgSeedPromise;
    if (!p || Date.now() - bgSeedAt > 30000) p = startBgPricePrefetch();
    if (!p) return 0;
    const timeout = new Promise((resolve) => setTimeout(() => resolve(-1), maxMs || 280));
    const n = await Promise.race([p, timeout]);
    return (typeof n === 'number' && n > 0) ? n : 0;
  }
  function reportPricesToBg(targets) {
    const m = window.SteamSeller && window.SteamSeller.meta;
    const now = Date.now();
    const prices = {};
    (targets || []).forEach((it) => {
      if (!it || !it.name) return;
      const k = String(it.appid) + '|' + it.name;
      const ts = Math.min(now, Number(it.price_ts) > 0 ? Number(it.price_ts) : now);
      if (it.lowest > 0) prices[k] = { p: it.lowest, ts: ts, ttl: 5 * 60 * 1000 };
      else if (it.no_market) prices[k] = { p: 0, ts: ts, ttl: 30 * 60 * 1000 };
    });
    if (!Object.keys(prices).length) return Promise.resolve();
    return bgSend('sim:prices', { prices: prices, currency: m ? m.currency_code : null }, 1500);
  }
  // 多平台第三方批量底价（Skinport / Market.CSGO / Waxpeer，后台 SW 跨域拉取并缓存 5 分钟）
  function tpTargetsKey(targets) {
    const m = window.SteamSeller && window.SteamSeller.meta || {};
    const names = [];
    (targets || []).forEach((it) => {
      if (it && it.name && it.sellable !== false) names.push(String(it.appid) + '|' + it.name);
    });
    names.sort();
    return String(m.currency_name || 'USD').toUpperCase() + '|' + (Number(m.price_unit) || 100) + '|' + names.join('\u0001');
  }
  function requestThirdPartyPrices(targets) {
    const m = window.SteamSeller && window.SteamSeller.meta;
    const byApp = new Map();
    targets.forEach((it) => {
      if (!it || !it.name) return;
      const app = String(it.appid);
      if (!byApp.has(app)) byApp.set(app, new Set());
      byApp.get(app).add(it.name);
    });
    const groups = Array.from(byApp.entries()).filter(([, set]) => set.size);
    if (!groups.length) return Promise.resolve(null);
    const curName = String(m.currency_name || 'USD').toUpperCase();
    const unit = Number(m.price_unit) || 100;
    return Promise.all(groups.map(([app, set]) => bgSend('sim:tp-prices', {
      appid: app, currencyName: curName, priceUnit: unit, names: Array.from(set),
    }, 9500))).then((list) => {
      const prices = {};
      let matched = 0, ok = false;
      const providers = {};
      list.forEach((resp) => {
        if (!resp || !resp.ok) return;
        ok = true;
        matched += Number(resp.matched) || 0;
        Object.assign(prices, resp.prices || {});
        (resp.providers || []).forEach((p) => {
          if (p && p.id) providers[p.id] = !!(providers[p.id] || p.ok);
        });
      });
      return ok && matched ? { prices, matched, providers } : null;
    }).catch(() => null);
  }
  // 同一库存相同币种的第三方请求只发一次：库存加载完就预取，后续点抓底价/自动抓价直接复用结果
  function fetchThirdPartyPrices(targets) {
    const m = window.SteamSeller && window.SteamSeller.meta;
    // 小库存直接用 Steam orderbook 更快（几件几十毫秒）；>=8 件才值得先拉一次第三方批量表
    if (!m || !targets || targets.length < 8) return Promise.resolve(null);
    const key = tpTargetsKey(targets);
    if (tpPrefetchState && tpPrefetchState.key === key && Date.now() - tpPrefetchState.at < 60000) {
      return tpPrefetchState.promise;
    }
    const promise = requestThirdPartyPrices(targets);
    const state = { key, at: Date.now(), promise };
    tpPrefetchState = state;
    promise.then((tp) => {
      if (tpPrefetchState !== state) return;
      if (!tp) { tpPrefetchState = null; return; }
      state.at = Date.now(); // 成功结果 60 秒内直接复用，不重复请求后台
    });
    return promise;
  }
  // 库存加载完成即提前触发第三方批量表（与用户浏览库存/筛选的时间重叠），
  // 之后无论自动抓价还是手动点抓底价，都能直接命中已到位的价格。
  function prefetchThirdPartyPrices() {
    const sellable = (items || []).filter((it) => it && it.sellable !== false && it.name);
    if (sellable.length < 8) return;
    fetchThirdPartyPrices(sellable);
  }

  // 多标签前台抓价租约：返回 {held, aborted}；后台不可用（null）时降级为本地直接抓
  async function acquirePageLease(myToken) {
    let announced = false;
    for (;;) {
      if (myToken !== priceRunToken || userStopRequested || leasePreempted) return { held: false, aborted: true };
      const r = await bgSend('sim:busy', { on: true, owner: PAGE_ID, visible: !document.hidden }, 1600);
      if (r == null) return { held: false, aborted: false }; // 后台未响应/无权限：本地直接抓
      if (r.granted) return { held: true, aborted: false };
      if (!announced) {
        announced = true;
        log(T('另一标签页正在抓取底价，等待其完成…', 'Another tab is fetching prices; waiting for it to finish…'));
      }
      showProgress(T('等待其他标签页完成抓价…', 'Waiting for another tab to finish pricing…'), null);
      for (let i = 0; i < 10; i++) {
        await new Promise((res) => setTimeout(res, 50));
        if (myToken !== priceRunToken || userStopRequested || leasePreempted) return { held: false, aborted: true };
      }
    }
  }

  // v1.1.5：自动化抓不全时的有限自愈。引擎内部已续抓 4 轮（累计 60s），仍失败多为
  // 持续限流；这里再退避一段时间后自动补抓，最多 AUTO_RESUME_MAX 次，命中缓存只请求
  // 未取到的件。用户点「停止」会置 abortAutoResume 取消定时器；换库存会重置计数。
  function scheduleAutoResume() {
    if (abortAutoResume || autoResumeTries >= AUTO_RESUME_MAX) return;
    autoResumeTries++;
    const delay = 3000 * autoResumeTries; // 第1次 3s，第2次 6s，给 Steam 恢复窗口
    if (autoResumeTimer) clearTimeout(autoResumeTimer);
    autoResumeTimer = setTimeout(() => {
      autoResumeTimer = null;
      if (abortAutoResume) return;
      // 隐藏标签页不自动抓价：等切回可见后再继续（不消耗次数）
      if (document.hidden) {
        autoResumeTries = Math.max(0, autoResumeTries - 1);
        resumeOnVisible = true;
        return;
      }
      // 弹窗检查/出售/其他操作进行中：不抢跑、不消耗补抓次数，稍后重排
      if (confirmCtx || pricing || busy || selling || !apiReady()) {
        autoResumeTries = Math.max(0, autoResumeTries - 1);
        scheduleAutoResume();
        return;
      }
      if (pendingPriceItems().length === 0) return; // 期间可能已被手动补齐
      log(T('自动补抓剩余底价…', 'Auto-resuming remaining prices…') + T(`（${autoResumeTries}/${AUTO_RESUME_MAX}）`, ` (${autoResumeTries}/${AUTO_RESUME_MAX})`));
      fetchPrices(true);
    }, delay);
  }

  async function fetchPrices(auto) {
    if (!apiReady() || busy || selling || pricing || confirmCtx) return false;
    if (auto && document.hidden) return false; // 隐藏标签页不启动自动抓价
    if (!items.length) { log(L('请先抓库存')); return false; }
    // v1.4：手动/筛选补抓开始时取消尚未触发的自动补抓定时器，避免重复触发。
    if (autoResumeTimer) { clearTimeout(autoResumeTimer); autoResumeTimer = null; }
    const myToken = ++priceRunToken;
    userStopRequested = false;
    leasePreempted = false;
    pricing = true; refreshSell();
    const targets = items.filter((i) => i.sellable !== false);
    // 优先级：当前展示（可视筛选后）的种先抓 —— 首屏卡片几秒内出价
    const prioKeys = Array.from(new Set(shownItems().map((i) => String(i.appid) + '|' + i.name)));
    let leaseHeld = false;
    let leaseTimer = null;
    const myPromise = (async () => {
      try {
        // 1) 多标签互斥：先拿前台抓价租约；拿不到就等待（隐藏自动流程会被取消）
        const lease = await acquirePageLease(myToken);
        if (lease.aborted || myToken !== priceRunToken) {
          if (auto && document.hidden) autoGuardKey = ''; // 切回可见时重新走自动流程
          return false;
        }
        leaseHeld = !!lease.held;
        if (leaseHeld) {
          leaseTimer = setInterval(() => {
            bgSend('sim:busy', { on: true, owner: PAGE_ID, visible: !document.hidden, heartbeat: true }, 1200)
              .then((r) => {
                if (r && r.granted === false) {
                  leasePreempted = true;
                  if (window.SteamSeller && window.SteamSeller.stop) window.SteamSeller.stop();
                }
              });
          }, 8000);
        }
        // 2) 钱包/缓存：库存加载阶段已预取后台价格；同时并行请求多平台第三方批量价，
        //    第三方结果一到就 seedPrices 进引擎，尚未处理的组直接命中缓存不再请求 Steam。
        reportWalletToBg();
        const tpPromise = fetchThirdPartyPrices(targets);
        const seeded = await waitForBgSeed(280);
        if (seeded) log(T(`已载入后台缓存 ${seeded} 条底价（命中项 0 请求直接出价）`,
          `Loaded ${seeded} background-cached prices (cache hits cost 0 requests)`));
        let tpApplied = false;
        const applyTp = (tp) => {
          if (tpApplied || !tp || !tp.prices || !tp.matched) return;
          if (myToken !== priceRunToken || !window.SteamSeller || !window.SteamSeller.seedPrices) return;
          const n = window.SteamSeller.seedPrices(tp.prices);
          if (n > 0) {
            tpApplied = true;
            const names = Object.keys(tp.providers || {}).filter((k) => tp.providers[k])
              .map((k) => (k === 'skinport' ? 'Skinport' : (k === 'marketcsgo' ? 'Market.CSGO' : (k === 'waxpeer' ? 'Waxpeer' : k))));
            const src = names.length ? '（' + names.join(' / ') + '）' : '';
            log(T(`第三方价格源${src}已载入 ${n} 条底价，未处理物品将直接复用（不再逐件请求 Steam）`,
              `Third-party feed${names.length ? ' (' + names.join(' / ') + ')' : ''} loaded ${n} bottom prices; remaining items reuse them without per-item Steam requests`));
            patchAllPricedCards();
          }
        };
        // 大库存先等第三方批量表一小会儿：命中后整批 0 次 Steam 请求；
        // 超时或接口不可用就立刻逐件精准抓价（小众卡牌/未收录物品走 orderbook → priceoverview）。
        if (targets.length >= 30) {
          const tpFast = await Promise.race([
            tpPromise.catch(() => null),
            new Promise((r) => setTimeout(() => r(null), 1500)),
          ]);
          if (myToken !== priceRunToken || userStopRequested || leasePreempted) return false;
          applyTp(tpFast);
        }
        tpPromise.then(applyTp).catch(() => {});
        if (myToken !== priceRunToken || userStopRequested || leasePreempted) return false;
        log(T(`抓取 ${targets.length} 件底价…（orderbook 并发直查 / 可视卡片优先，可随时停止或切换分类）`,
          `Fetching prices for ${targets.length} items… (parallel orderbook / visible cards first, Stop or switch category anytime)`));
        let last = 0;
        $('price').textContent = T('抓底价 ', 'Fetching ') + '0/' + targets.length;
        showProgress(L('抓取 ') + L('件底价…'), null);
        // 3) 并发 6、orderbook 150→70ms：首件即时发出，连续成功快速阶梯提速
        await window.SteamSeller.fetchPrices(targets, 6, (done, total, ref, meta) => {
          if (myToken !== priceRunToken) return;
          if (ref) patchCardPrice(ref);
          else patchAllPricedCards();
          const now = Date.now();
          if (meta && meta.waitingMs) {
            const sec = Math.max(1, Math.ceil(Number(meta.waitingMs) / 1000));
            $('price').textContent = T('抓底价 ', 'Fetching ') + done + '/' + total;
            showProgress(T('底价进度 ', 'Price progress ') + done + '/' + total +
              T(` · 限流冷却，${sec} 秒后自动重试…`, ` · rate-limited, retrying in ${sec}s…`), null);
            if (now - last > 1200) {
              last = now;
              log(T(`Steam 限流冷却中，${sec} 秒后自动重试（已取 ${done}/${total}）`,
                `Steam rate-limited; retrying in ${sec}s (${done}/${total} priced)`));
            }
            return;
          }
          if (done === total || now - last > 1200) {
            last = now;
            $('price').textContent = T('抓底价 ', 'Fetching ') + done + '/' + total;
            showProgress(L('底价进度 ') + done + '/' + total, total ? done / total * 100 : 0);
            log(T(`底价进度 ${done}/${total}`, `Price progress ${done}/${total}`));
          }
        }, { priority: prioKeys });
        if (myToken !== priceRunToken) return false;
        pricesLoaded = true;
        const run = window.SteamSeller.lastPriceRun || {};
        const priced = (typeof run.priced === 'number') ? run.priced : targets.filter((i) => i.lowest).length;
        const failed = run.failed || 0;
        const roundsTag = run.rounds > 1 ? T(`（自动续抓 ${run.rounds - 1} 轮）`, ` (${run.rounds - 1} auto-retry rounds)`) : '';
        if (run.aborted) {
          log(T(`底价已中止：${priced}/${targets.length} 件完成（价格已保存），`, `Prices aborted: ${priced}/${targets.length} done (saved). `) +
            L('点「续抓剩余」只补抓未取到的物品。'));
        } else if (failed) {
          log(T(`底价结束${roundsTag}：有市场价 ${run.priced || priced} 件 / 无市场数据 ${run.no_market || 0} 件 / ` +
              `仍未取到 ${failed} 件${run.circuit_open ? '（持续限流熔断）' : ''}。` +
              `已取到的价格已保存；`,
              `Prices finished${roundsTag}: priced ${run.priced || priced} / no market data ${run.no_market || 0} / ` +
              `still missing ${failed}${run.circuit_open ? ' (rate-limited, circuit open)' : ''}. ` +
              `Fetched prices are saved; `) + L('点「续抓剩余」只补抓未取到的物品。'));
        } else {
          log(T(`底价完成${roundsTag}：${priced}/${targets.length} 件有市场价` +
              (run.no_market ? `（其中 ${run.no_market} 件市场明确无挂单）` : '') +
              `。价格缓存 5 分钟有效，过期后重抓即为最新价。`,
              `Prices done${roundsTag}: ${priced}/${targets.length} priced` +
              (run.no_market ? ` (${run.no_market} confirmed no listings)` : '') +
              `. Cache valid for 5 minutes; refetch after expiry for fresh prices.`));
        }
        const hiddenNoMarket = targets.filter((i) => !i.lowest && i.no_market).length;
        if ($('hidepriceless').checked && hiddenNoMarket > 0) {
          log(T(`已自动隐藏 ${hiddenNoMarket} 件无市场价物品（关闭「隐藏无底价」可查看）`,
            `Auto-hidden ${hiddenNoMarket} items without a market price (turn off "Hide no-price" to show them)`));
        }
        if (auto && !run.aborted && failed > 0 && !abortAutoResume) {
          scheduleAutoResume();
        }
        return true;
      } catch (e) {
        if (myToken === priceRunToken) log(T('底价失败：', 'Price fetch failed: ') + humanErr(e));
        return false;
      } finally {
        if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
        // 先回传本轮抓到的价格（保留原始 ts），再释放租约唤醒后台，避免后台重复抓同一批
        try { await reportPricesToBg(targets); } catch (e) { /* 忽略 */ }
        if (leaseHeld) {
          try { await bgSend('sim:busy', { on: false, owner: PAGE_ID, visible: !document.hidden }, 1600); } catch (e) { /* 忽略 */ }
        }
      }
    })();
    activePricePromise = myPromise;
    try {
      return await myPromise;
    } finally {
      if (activePricePromise === myPromise) activePricePromise = null;
      if (myToken === priceRunToken) {
        hideProgress();
        $('price').textContent = L('抓底价');
        pricing = false; renderGrid(); refreshSell();
        refreshResumeButton();
        tryAutoFetch();
      }
    }
  }
  $('price').addEventListener('click', () => { abortAutoResume = false; fetchPrices(false); });
  // 续抓按钮是用户明确要求继续抓：解除"停止"抑制、给本轮库存新的补抓预算。
  $('resumeprice').addEventListener('click', () => {
    abortAutoResume = false;
    autoResumeTries = 0;
    fetchPrices(true);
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

  // 预览（动态内容统一 HTML 转义，避免物品名注入）。抽成函数供切换语言时重绘。
  function clearPreview() {
    const sum = $('sum');
    if (sum) { sum.style.display = 'none'; sum.innerHTML = ''; }
  }
  function renderPreview(doLog) {
    if (!apiReady()) return;
    if (!items.length) { if (doLog) log(L('请先抓库存和底价')); return; }
    const chosen = sellableItems();
    if (!chosen.length) { if (doLog) log(L('暂无有市场价的物品，请先抓底价')); return; }
    const plans = window.SteamSeller.plan(chosen, opts());
    const cur = (window.SteamSeller.meta || {}).currency_code ?? 1;
    const ok = plans.filter((p) => p.ok);
    const bad = plans.filter((p) => !p.ok);
    const amtOf = (p) => Math.max(1, Number(p.amount) || 1);
    const okUnits = ok.reduce((s, p) => s + amtOf(p), 0);
    const badUnits = bad.reduce((s, p) => s + amtOf(p), 0);
    const recv = ok.reduce((s, p) => s + p.received * amtOf(p), 0);
    const sum = $('sum');
    sum.style.display = 'block';
    sum.innerHTML = `<b>${esc(L('预览：'))}${okUnits}${esc(L(' 件可上架 / '))}${badUnits}${esc(L(' 件跳过'))}</b><br>` +
      `${esc(L('预计到手 '))}${esc(fmtDisp(recv, cur))} · ${esc(L('买家挂牌 '))}${esc(fmtDisp(ok.reduce((s,p)=>s+p.listing*amtOf(p),0), cur))}` +
      ok.slice(0, 6).map((p) => `<br>· ${esc(p.name)} ×${esc(p.amount)} ${esc(T('到手 ', 'net '))}${esc(fmtDisp(p.received, cur))}`).join('') +
      (ok.length > 6 ? `<br>${esc(T(`… 另 ${ok.length - 6} 种`, `… +${ok.length - 6} more`))}` : '');
    if (doLog) log(T(`预览完成：${okUnits} 件可上架 / ${badUnits} 件跳过（未提交）`,
      `Preview done: ${okUnits} listable / ${badUnits} skipped (nothing submitted)`));
  }
  $('preview').addEventListener('click', () => renderPreview(true));

  // ---- v1.5 确认上架弹窗（自家紧凑布局，支持逐项微调买家价） ----
  // 流程：点出售 → 弹窗检查（可改单行买家价）→ 确认 → 引擎按同一份价格快照串行上架。
  function groupChosenByStack(chosen) {
    const map = new Map();
    chosen.forEach((it) => {
      const key = (it.name || '') + '\u0001' + (it.wear || '');
      let r = map.get(key);
      if (!r) {
        r = { key, name: it.name, wear: it.wear || '', rep: it, items: [] };
        map.set(key, r);
      }
      r.items.push(it);
    });
    return Array.from(map.values());
  }

  function closeConfirm() {
    if ($('cmask')) $('cmask').classList.add('hidden');
    confirmCtx = null;
  }

  // 行是否真的偏离默认价：手续费取整可能让输入值归一化回默认挂牌价，此时不应算「已改」。
  function rowIsEdited(r) {
    if (!r || !r.overridden) return false;
    if (!r.defaultListing) return !!(r.plan && r.plan.ok);
    if (r.plan && r.plan.ok) return r.plan.listing !== r.defaultListing;
    return true;
  }

  // 计算单行定价：未单独改价的行走全局规则；改价行走引擎 override（买家价 → 到手价）
  function computeRowPlan(row) {
    if (!confirmCtx) return { ok: false, error: '售价无效', received: 0, listing: 0 };
    const base = Object.assign({}, confirmCtx.baseOpts);
    if (row.overridden && row.overrideListing != null) {
      const ov = {};
      row.items.forEach((it) => { if (it.assetid != null) ov[String(it.assetid)] = row.overrideListing; });
      base.overrides = ov;
    }
    return window.SteamSeller.plan([row.rep], base)[0];
  }

  function renderConfirmList() {
    if (!confirmCtx) return;
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const step = 1 / priceUnit();
    $('cfmtitle') && ($('cfmtitle').textContent = T('确认上架', 'Confirm listings'));
    $('cfmlist').innerHTML = confirmCtx.rows.map((r, i) => {
      const val = r.plan.ok ? listingToInput(r.plan.listing)
        : (r.lastGoodListing ? listingToInput(r.lastGoodListing) : '');
      return `<div class="crow${r.plan.ok ? '' : ' bad'}" data-i="${i}">
        <div class="cinfo">
          <div class="cnm" title="${esc(r.name)}">${esc(r.name)}${r.wear ? `<span class="cwear">${esc(r.wear)}</span>` : ''}</div>
          <div class="csub"></div>
        </div>
        <div class="cqty">×${r.items.length}</div>
        <div class="cpricewrap">
          <button type="button" class="cstep cdec" data-i="${i}" aria-label="−">−</button>
          <input class="cprice" data-i="${i}" type="number" inputmode="decimal" step="${step}" value="${esc(val)}">
          <button type="button" class="cstep cinc" data-i="${i}" aria-label="+">+</button>
        </div>
        <div class="cnet"></div>
      </div>`;
    }).join('');
    updateConfirmUI(false);
  }

  // 刷新弹窗行状态与汇总；syncInputs=true 时把输入框规范化为引擎实际挂牌价
  function updateConfirmUI(syncInputs) {
    if (!confirmCtx) return;
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const rows = confirmCtx.rows;
    let allOk = true;
    let buyer = 0, net = 0, totalItems = 0;
    rows.forEach((r, i) => {
      const n = r.items.length;
      totalItems += n;
      const p = r.plan;
      if (!p || !p.ok) allOk = false;
      else { buyer += p.listing * n; net += p.received * n; }
      const el = $('cfmlist').querySelector('.crow[data-i="' + i + '"]');
      if (!el) return;
      el.classList.toggle('bad', !p || !p.ok);
      const inp = el.querySelector('.cprice');
      if (inp) {
        if (syncInputs) inp.value = (p && p.ok) ? listingToInput(p.listing)
          : (r.lastGoodListing ? listingToInput(r.lastGoodListing) : '');
        inp.classList.toggle('edited', rowIsEdited(r));
      }
      const sub = el.querySelector('.csub');
      if (sub) {
        if (p && p.ok) {
          sub.textContent = T(`最低 ${fmtDisp(r.rep.lowest, cur)}`, `Low ${fmtDisp(r.rep.lowest, cur)}`) +
            T(` · 费 ${fmtDisp(p.total_fee || 0, cur)}（Steam ${fmtDisp(p.steam_fee || 0, cur)}+发行 ${fmtDisp(p.publisher_fee || 0, cur)}）`,
              ` · fee ${fmtDisp(p.total_fee || 0, cur)} (Steam ${fmtDisp(p.steam_fee || 0, cur)}+pub ${fmtDisp(p.publisher_fee || 0, cur)})`) +
            (rowIsEdited(r) ? T(' · 已改', ' · edited') : '');
        } else {
          sub.textContent = L((p && p.error) || '售价无效');
        }
      }
      const netEl = el.querySelector('.cnet');
      if (netEl) {
        netEl.textContent = (p && p.ok) ? fmtDisp(p.received, cur) : '—';
        netEl.className = 'cnet' + (p && p.ok ? '' : ' err');
        if (p && p.ok) {
          const nativeTip = isDispOverride() ? T(' · 实际钱包 ', ' · wallet ') + fmt(p.received, cur) : '';
          netEl.title = T(`单件到手 ${fmtDisp(p.received, cur)}`, `Per item net ${fmtDisp(p.received, cur)}`) + nativeTip;
        }
      }
    });
    const kinds = rows.length;
    const buyerAlt = altPriceText(buyer, cur);
    const netAlt = altPriceText(net, cur);
    const altLine = buyerAlt && netAlt
      ? (isDispOverride()
        ? `<div class="cnyref altref ctotsub">${esc(T('实际钱包：买家共付 ', 'Wallet: buyers pay '))}${esc(buyerAlt)} · ${esc(T('到手约 ', 'net '))}${esc(netAlt)}</div>`
        : `<div class="cnyref ctotsub">${esc(T('参考：买家共付 ', 'Ref: buyers pay '))}${esc(buyerAlt)} · ${esc(T('到手约 ', 'net '))}${esc(netAlt)}</div>`)
      : '';
    $('cfmsum').innerHTML =
      `<div class="cmain">${esc(T(`共 ${kinds} 种 · ${totalItems} 件`, `${kinds} kinds · ${totalItems} items`))}</div>` +
      `<div class="ctot">${esc(T('买家共付 ', 'Buyers pay '))}<b>${esc(fmtDisp(buyer, cur))}</b> · ` +
        `${esc(T('手续费 ', 'fees '))}<b>${esc(fmtDisp(Math.max(0, buyer - net), cur))}</b> · ` +
        `${esc(T('到手约 ', 'net '))}<b>${esc(fmtDisp(net, cur))}</b></div>${altLine}`;
    let baseText;
    if (confirmCtx.baseOpts.priceMode === 'fixed') {
      baseText = T(`固定到手 ${fmtDisp(confirmCtx.baseOpts.fixedPrice, cur)}`,
        `Fixed net ${fmtDisp(confirmCtx.baseOpts.fixedPrice, cur)}`);
    } else {
      const u = Number(confirmCtx.baseOpts.undercut) || 0;
      baseText = T('基准 最低价', 'Base lowest') +
        (u ? T(' · 压价 −', ' · undercut −') + fmtDisp(u, cur) : T(' · 未压价', ' · no undercut'));
    }
    if (isDispOverride()) baseText += T(` · 实际挂牌币种 ${currencyNameOf(cur)}`, ` · actual listing currency ${currencyNameOf(cur)}`);
    const editedCount = rows.filter(rowIsEdited).length;
    if (editedCount) baseText += T(` · 已改 ${editedCount} 项`, ` · ${editedCount} edited`);
    $('cfmbase').textContent = baseText;
    $('cfmok').disabled = !allOk || selling || busy;
  }

  function openConfirm(chosen, label) {
    if (!apiReady() || selling || busy || !statusOk || !chosen || !chosen.length) return;
    const baseOpts = opts();
    const rows = groupChosenByStack(chosen).map((r) => Object.assign(r, {
      overridden: false, overrideListing: null, plan: null,
      defaultListing: 0, lastGoodListing: 0, hadValidEdit: false,
    }));
    confirmCtx = { rows, baseOpts, chosen: chosen.slice(), label };
    rows.forEach((r) => {
      r.plan = computeRowPlan(r);
      r.defaultListing = r.plan.ok ? r.plan.listing : 0;
      r.lastGoodListing = r.defaultListing;
    });
    renderConfirmList();
    $('cmask').classList.remove('hidden');
  }

  // 某行价格输入：非法值标记错误并禁用确认；有效值按 override 实时重算
  function onRowPriceInput(inp) {
    if (!confirmCtx || !inp) return;
    const row = confirmCtx.rows[Number(inp.dataset.i)];
    if (!row) return;
    const units = inputToUnits(inp.value);
    if (units == null || units < 1) {
      row.plan = { ok: false, error: '售价无效', received: 0, listing: 0 };
      updateConfirmUI(false);
      return;
    }
    row.overridden = true;
    row.overrideListing = units;
    row.plan = computeRowPlan(row);
    if (row.plan.ok) { row.lastGoodListing = row.plan.listing; row.hadValidEdit = true; }
    updateConfirmUI(false);
  }
  // 失焦/回车提交时恢复非法输入到上一次有效价，避免留下 0/空值
  function onRowPriceCommit(inp) {
    if (!confirmCtx || !inp) return;
    const row = confirmCtx.rows[Number(inp.dataset.i)];
    if (!row) return;
    const units = inputToUnits(inp.value);
    if (units == null || units < 1 || !row.plan || !row.plan.ok) {
      if (row.hadValidEdit && row.lastGoodListing) {
        row.overridden = true;
        row.overrideListing = row.lastGoodListing;
        row.plan = computeRowPlan(row);
        if (row.plan.ok) row.lastGoodListing = row.plan.listing;
      } else {
        // 从未成功改价过（未编辑行输入了非法值）：回到默认规则，
        // 不能因为 lastGoodListing=defaultListing 就偷偷记成 override。
        row.overridden = false;
        row.overrideListing = null;
        row.plan = computeRowPlan(row);
      }
    }
    updateConfirmUI(true);
  }

  $('cfmlist').addEventListener('input', (e) => {
    const t = e.target;
    if (!t || !t.classList || !t.classList.contains('cprice')) return;
    onRowPriceInput(t);
  });
  $('cfmlist').addEventListener('change', (e) => {
    const t = e.target;
    if (!t || !t.classList || !t.classList.contains('cprice')) return;
    onRowPriceCommit(t);
  });
  $('cfmlist').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const t = e.target;
    if (t && t.classList && t.classList.contains('cprice')) { e.preventDefault(); t.blur(); }
  });
  // 步进一个最小单位：手续费取整会让部分挂牌价无法对应新到手价（如 0.32 后 0.33
  // 归一化仍是 0.32）。必须继续朝同方向寻找下一个真正可成交的挂牌价，否则会卡死。
  function stepRowPrice(row, delta) {
    const base = (row.plan && row.plan.ok) ? row.plan.listing : row.lastGoodListing;
    if (!base) return false;
    const prev = { overridden: row.overridden, overrideListing: row.overrideListing,
                   plan: row.plan, lastGoodListing: row.lastGoodListing, hadValidEdit: row.hadValidEdit };
    for (let i = 1; i <= 500; i++) {
      const target = base + delta * i;
      if (target < 1) break;
      row.overridden = true;
      row.overrideListing = target;
      const p = computeRowPlan(row);
      if (!p.ok) {
        if (delta < 0) break; // 往下只会更低价，失败就不必再试
        continue;
      }
      if ((delta > 0 && p.listing > base) || (delta < 0 && p.listing < base)) {
        row.plan = p;
        row.lastGoodListing = p.listing;
        row.hadValidEdit = true;
        return true;
      }
    }
    row.overridden = prev.overridden; row.overrideListing = prev.overrideListing;
    row.plan = prev.plan; row.lastGoodListing = prev.lastGoodListing; row.hadValidEdit = prev.hadValidEdit;
    return false;
  }
  $('cfmlist').addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('.cstep') : null;
    if (!btn || !confirmCtx) return;
    const row = confirmCtx.rows[Number(btn.dataset.i)];
    if (!row) return;
    stepRowPrice(row, btn.classList.contains('cinc') ? 1 : -1);
    updateConfirmUI(true);
  });
  $('cfmcancel').addEventListener('click', closeConfirm);
  $('cfmx').addEventListener('click', closeConfirm);
  $('cmask').addEventListener('click', (e) => { if (e.target === $('cmask')) closeConfirm(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && confirmCtx) closeConfirm(); });

  // 出售执行体：确认后由弹窗调用，共用引擎调用与进度/移除逻辑。
  async function executeSell(chosen, label, sellOpts) {
    if (!apiReady() || selling || busy || !statusOk || !chosen.length) return;
    if (autoResumeTimer) { clearTimeout(autoResumeTimer); autoResumeTimer = null; }
    // 用户确认出售时若仍在抓价：先中断并收口抓价，避免与上架请求抢带宽/触发限流
    if (pricing || activePricePromise) await abortPricingAndWait();
    if (!apiReady() || selling || busy || !statusOk) return;
    window.SteamSeller.reset();
    selling = true; refreshSell(); refreshCardButtons();
    clearLog();
    log(T(`开始批量出售${label} ${chosen.length} 件（串行，非并发）…`, `Starting batch sale${label}: ${chosen.length} item(s), serial (not concurrent)…`));
    let removed = false;
    try {
      const o = Object.assign({}, sellOpts);
      o.onProgress = (d, t, rec) => log(`${d}/${t} ${rec.name || ''} ` +
        (rec.ok ? T('成功', 'ok')
          : (rec.skipped ? T('跳过：', 'skipped: ') : T('失败：', 'failed: ')) + humanErr(rec.error || '')));
      const rep = await window.SteamSeller.sell(chosen, o);
      log(T(`完成：成功 ${rep.success} / 失败 ${rep.failed} / 跳过 ${rep.skipped}` + (rep.aborted ? '（已中止）' : ''),
        `Done: ${rep.success} succeeded / ${rep.failed} failed / ${rep.skipped} skipped` + (rep.aborted ? ' (aborted)' : '')));
      // v1.5：成功上架写入本地成交台账（账号抽屉 / 交易记录数据源）
      try {
        const byId = {};
        chosen.forEach((it) => { if (it && it.assetid != null) byId[String(it.assetid)] = it; });
        const enriched = (rep.results || []).map((r) => {
          const src = byId[String(r.assetid)] || {};
          return Object.assign({}, r, { appid: src.appid, contextid: src.contextid });
        });
        const added = recordSales(enriched, (window.SteamSeller.meta || {}).currency_code);
        if (added && sideOpen && sideTab === 'account') renderSide();
      } catch (e) { /* 台账失败不影响出售结果 */ }
      // 出售成功的物品从列表移除，避免重复上架
      const okIds = new Set(rep.results.filter((r) => r.ok).map((r) => String(r.assetid)));
      if (okIds.size) { items = items.filter((it) => !okIds.has(String(it.assetid))); removed = true; clearPreview(); }
    } catch (e) { log(T('出售异常：', 'Sell error: ') + humanErr(e)); }
    selling = false; refreshSell();
    if (removed) renderGrid(); else refreshCardButtons();
    refreshResumeButton();
    if (pricesLoaded && pendingPriceItems().length > 0 && !abortAutoResume) scheduleAutoResume();
    // v1.4：出售期间若有 hashchange（切换了库存游戏），收尾后补触发自动流程。
    tryAutoFetch();
  }

  // 所有出售入口统一先打开确认弹窗（替代浏览器原生 confirm）
  function runSell(chosen, label) {
    openConfirm(chosen, label);
  }

  $('cfmok').addEventListener('click', () => {
    if (!confirmCtx || selling) return;
    const rows = confirmCtx.rows;
    if (rows.some((r) => !r.plan || !r.plan.ok)) return;
    const overrides = {};
    rows.forEach((r) => {
      if (rowIsEdited(r) && r.overrideListing != null) {
        r.items.forEach((it) => { if (it.assetid != null) overrides[String(it.assetid)] = r.overrideListing; });
      }
    });
    const sellOpts = Object.assign({}, confirmCtx.baseOpts, { overrides });
    const chosen = confirmCtx.chosen, label = confirmCtx.label;
    closeConfirm();
    executeSell(chosen, label, sellOpts);
  });

  // 详情 / 收藏按钮（v1.5 Beta）
  $('grid').addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    const db = t.closest('.detailbtn');
    if (db) {
      const stack = stacks[Number(db.dataset.i)];
      if (stack) openDetail(stack);
      return;
    }
    const fb = t.closest('.favbtn');
    if (fb) {
      const stack = stacks[Number(fb.dataset.i)];
      if (!stack) return;
      const rep = stack.items.find((i) => i.sellable !== false && i.lowest) || stack.items[0] || {};
      const nowFav = toggleFav(Object.assign({}, rep, { name: stack.name, icon_thumb: stack.icon_thumb, icon_url: stack.icon_url }));
      fb.classList.toggle('on', nowFav);
      fb.textContent = nowFav ? '★' : '☆';
      fb.title = nowFav ? T('取消收藏', 'Remove favorite') : T('收藏', 'Add favorite');
      if (sideOpen && sideTab === 'fav') renderSide();
      log(nowFav ? T(`已收藏：${stack.name}`, `Added to favorites: ${stack.name}`) : T(`已取消收藏：${stack.name}`, `Removed favorite: ${stack.name}`));
    }
  });
  $('favonly').addEventListener('click', () => {
    const cf = $('catfilter');
    const toFav = cf.value !== 'fav';
    cf.value = toFav ? 'fav' : 'all';
    $('favonly').classList.toggle('active', toFav);
    renderGrid();
    log(toFav ? T(`仅显示收藏（${Object.keys(favorites).length} 种）`, `Showing favorites only (${Object.keys(favorites).length})`) : T('显示全部物品', 'Showing all items'));
  });

  // 单种出售：按卡片上的自定义数量上架该种物品，其余种类不动。
  $('grid').addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('.sellone') : null;
    if (!btn || btn.disabled) return;
    if (!apiReady() || selling || busy || !statusOk) return;
    const stack = stacks[Number(btn.dataset.i)];
    if (!stack) return;
    const chosen = stackChosen(stack);
    if (!chosen.length) { log(L('本种暂无有底价的可售物品')); return; }
    runSell(chosen, T(`「${stack.name}」`, ` "${stack.name}"`));
  });

  // 数量输入：实时联动按钮文案 / 选中计数；非法值收敛到 [1, 库存数]
  $('grid').addEventListener('input', (e) => {
    const q = e.target;
    if (!q || !q.classList || !q.classList.contains('qty')) return;
    const stack = stacks[Number(q.dataset.i)];
    if (!stack) return;
    const max = stack.items.filter((i) => i.sellable !== false && i.lowest).length || stack.items.length;
    let v = Math.floor(Number(q.value));
    if (!isFinite(v) || v < 1) v = 1;
    if (v > max) v = max;
    qtyMap.set(stack.key, v);
    refreshCardButtons();
    updateSelUI();
  });

  // 多选：勾选/取消勾选卡片（change 事件在 checkbox 上触发）
  $('grid').addEventListener('change', (e) => {
    const t = e.target;
    // v1.3：数量框失焦/确认时把被钳制后的真实值写回输入框，避免界面显示 999 实际按上限卖。
    if (t && t.classList && t.classList.contains('qty')) {
      const stack = stacks[Number(t.dataset.i)];
      if (stack) {
        const max = stack.items.filter((i) => i.sellable !== false && i.lowest).length || stack.items.length;
        t.value = String(Math.min(Math.max(1, Number(qtyMap.get(stack.key)) || 1), max));
      }
      return;
    }
    const chk = e.target;
    if (!chk || !chk.classList || !chk.classList.contains('chk') || chk.disabled) return;
    const stack = stacks[Number(chk.dataset.i)];
    if (!stack) return;
    if (chk.checked) selected.add(stack.key); else selected.delete(stack.key);
    const card = chk.closest('.card');
    if (card) card.classList.toggle('sel', chk.checked);
    updateSelUI();
  });

  // 全选 / 清空（只影响当前展示的堆叠；筛选变化后勾选仍按 key 保留）
  $('selall').addEventListener('click', () => {
    if (busy || selling) return;
    stacks.forEach((s) => selected.add(s.key));
    $('grid').querySelectorAll('.card').forEach((card, idx) => {
      const s = stacks[idx];
      if (!s) return;
      card.classList.add('sel');
      const chk = card.querySelector('.chk');
      if (chk) chk.checked = true;
    });
    updateSelUI();
    log(T(`已全选 ${stacks.length} 种（${selectedSellableItems().length} 件可售）`, `Selected all ${stacks.length} kinds (${selectedSellableItems().length} sellable items)`));
  });
  $('selnone').addEventListener('click', () => {
    if (busy || selling) return;
    selected.clear();
    $('grid').querySelectorAll('.card').forEach((card) => {
      card.classList.remove('sel');
      const chk = card.querySelector('.chk');
      if (chk) chk.checked = false;
    });
    updateSelUI();
  });

  // 一键出售选中：所有勾选堆叠中「可售且有底价」的物品，逐件串行上架
  $('sellsel').addEventListener('click', () => {
    if (!apiReady() || selling || busy || !statusOk) return;
    const chosen = selectedSellableItems();
    if (!chosen.length) { log(L('请先勾选有底价的可售物品')); return; }
    const kinds = selectedStacks().length;
    runSell(chosen, T(`选中的 ${kinds} 种`, ` (${kinds} selected kinds)`));
  });

  // ===== v1.5 Beta：头像旁账号抽屉（账号 / 交易记录 / 收藏） =====

  // ===== 倒余额（挂刀）参考模块：面板侧 ================================
  // 需求与接入说明见 docs/BALANCE_FLIP_MODULE.md。
  // 密钥只由后台保存；面板只拿得到 configured/synced 布尔状态；仅“备份”按钮会取回明文。
  const ARB_STATE = {
    cfg: null,        // { configured:{csqaq,steamdt}, synced:{...} }
    rows: [], ts: 0, loading: false, started: false,
    warnings: [], msg: '', msgBad: false,
    filter: 'all', minVol: 0, maxRatio: 0, maxPrice: 0, query: '', sort: 'ratio',
    // CSQAQ 全量分页进度：baseRows 为非 CSQAQ 行，cqRows 为当前已抓到的 CSQAQ 行
    baseRows: [], baseWarnings: [], cqRows: [], cqPages: 0, cqCount: 0, cqPartial: false,
    ioOpen: false, ioMode: '', ioText: '',
  };
  const BF_LABELS = { buff: 'BUFF163', uu: '悠悠有品(UU)', c5: 'C5Game', skinport: 'Skinport', marketcsgo: 'Market.CSGO', waxpeer: 'Waxpeer' };
  function arbPlatformLabel(id) { return id === 'uu' ? T('悠悠有品(UU)', 'YouPin (UU)') : (BF_LABELS[id] || id); }
  let arbMetaPromise = null;
  let arbLoadSeq = 0;

  function arbStatusText(key) {
    const c = ARB_STATE.cfg || { configured: {}, synced: {} };
    if (!(c.configured && c.configured[key])) return T('未配置', 'Not configured');
    return (c.synced && c.synced[key]) ? T('已配置 · 本地 + 云同步', 'Configured · local + sync')
      : T('已配置 · 仅本地', 'Configured · local only');
  }
  function arbErrText(code) {
    const c = String(code == null ? '' : code);
    if (c === 'missing_key') return T('未配置 Token', 'Token not configured');
    if (c === 'auth') return T('Token 无效，或当前 IP 未在 CSQAQ 绑定白名单', 'Invalid token, or current IP is not whitelisted in CSQAQ');
    if (c === 'rate_limited') return T('请求过快（CSQAQ 限 1 次/秒），稍后再试', 'Rate limited (CSQAQ: 1 req/s), retry later');
    if (c === 'fx_missing') return T('汇率服务不可用', 'Exchange-rate service unavailable');
    if (c === 'storage_write_failed') return T('保存失败：浏览器存储不可写', 'Save failed: browser storage is not writable');
    if (c === 'storage_timeout') return T('保存失败：浏览器存储无响应', 'Save failed: browser storage timed out');
    if (c === 'invalid_json') return T('备份内容不是合法 JSON', 'Backup is not valid JSON');
    if (c === 'no_valid_fields') return T('备份里没有可导入的字段', 'Backup contains no importable fields');
    if (c === 'csqaq_partial') return T('CSQAQ 行情达到分页上限，可能仍有部分物品未收录，可稍后刷新重试', 'CSQAQ data reached the page cap; some items may still be missing — refresh later');
    if (c.indexOf('steamdt_failed') === 0) return T('SteamDT 查询失败', 'SteamDT query failed');
    if (c.indexOf('HTTP ') === 0) return T('网络或服务异常（', 'Network/service error (') + c + ')';
    if (/abort/i.test(c)) return T('请求超时', 'Request timed out');
    return c || T('未知错误', 'Unknown error');
  }

  // 读取后台配置状态；首次顺便把旧版 localStorage 的 SteamDT Key 迁移进后台安全存储
  function ensureArbMeta(force) {
    if (!force && ARB_STATE.cfg) return Promise.resolve(ARB_STATE.cfg);
    if (!force && arbMetaPromise) return arbMetaPromise;
    arbMetaPromise = bgSend('sim:arb-config', {}, 5000).then((r) => {
      let cfg = (r && r.ok) ? r : { ok: false, configured: {}, synced: {} };
      let legacy = '';
      try { legacy = localStorage.getItem('sim_steamdt_key') || ''; } catch (e) {}
      if (legacy && !(cfg.configured && cfg.configured.steamdt)) {
        return bgSend('sim:arb-config', { set: { steamdtKey: legacy } }, 6000).then((r2) => {
          if (r2 && r2.ok && r2.configured && r2.configured.steamdt) {
            try { localStorage.removeItem('sim_steamdt_key'); } catch (e) {}
            return r2;
          }
          return cfg;
        });
      }
      return cfg;
    }).catch(() => ({ ok: false, configured: {}, synced: {} })).then((cfg) => {
      ARB_STATE.cfg = cfg;
      arbMetaPromise = null;
      return cfg;
    });
    return arbMetaPromise;
  }

  function arbItemLabel(r) {
    if (!r) return '';
    // 英文界面优先显示 market_hash_name，避免 CSQAQ 的中文 name 在英文界面残留中文
    return lang === 'en' ? (r.name || r.displayName || '') : (r.displayName || r.name || '');
  }

  // 比例口径对齐 CSQAQ：平台售价 ÷ 到手 Steam 余额（成本/余额，越低越划算）
  function arbCost(r) {
    if (!r) return 0;
    const c = Number(r.costRatio);
    if (isFinite(c) && c > 0) return c;
    const e = Number(r.extPrice), rec = Number(r.received);
    return (isFinite(e) && isFinite(rec) && e > 0 && rec > 0) ? e / rec : 0;
  }

  function mergeArbRows(cqRows, baseRows) {
    const rows = (Array.isArray(cqRows) ? cqRows : []).concat(Array.isArray(baseRows) ? baseRows : []);
    const seen = new Map();
    rows.forEach((r) => { if (r && r.name && r.src && !seen.has(r.name + '|' + r.src)) seen.set(r.name + '|' + r.src, r); });
    return Array.from(seen.values()).sort((a, b) => {
      const d = arbCost(a) - arbCost(b);
      return d || (Number(b.volume) || 0) - (Number(a.volume) || 0);
    });
  }

  function arbRowsFiltered() {
    const f = ARB_STATE.filter;
    const mv = Number(ARB_STATE.minVol) || 0;
    const mr = Number(ARB_STATE.maxRatio) || 0;
    const mp = Number(ARB_STATE.maxPrice) || 0;
    const priceUnit = Number((window.SteamSeller && window.SteamSeller.meta || {}).price_unit) || 100;
    const mpRaw = mp * priceUnit;
    const q = String(ARB_STATE.query || '').trim().toLowerCase();
    const sort = ARB_STATE.sort || 'ratio';
    return (ARB_STATE.rows || []).filter((r) => {
      if (!r || !r.name) return false;
      const cost = arbCost(r);
      if (!(cost > 0)) return false;
      if (f !== 'all' && r.src !== f) return false;
      if (mv > 0 && !(Number(r.volume) >= mv)) return false;
      if (mr > 0 && !(cost <= mr)) return false;
      if (mp > 0 && !(Number(r.extPrice) > 0 && Number(r.extPrice) <= mpRaw)) return false;
      if (q) {
        const hay = `${r.name || ''} ${r.displayName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => {
      const ca = arbCost(a), cb = arbCost(b);
      const dRatio = (ca - cb) || ((Number(b.volume) || 0) - (Number(a.volume) || 0));
      if (sort === 'volume') return ((Number(b.volume) || 0) - (Number(a.volume) || 0)) || dRatio;
      if (sort === 'priceAsc') return ((Number(a.extPrice) || Infinity) - (Number(b.extPrice) || Infinity)) || dRatio;
      if (sort === 'net') return ((Number(b.received) || 0) - (Number(a.received) || 0)) || dRatio;
      return dRatio;
    });
  }

  function renderArbRowsHtml() {
    const progress = ARB_STATE.loading
      ? `<div class="arbnote">${esc(T(`正在抓取 CSQAQ 行情（${ARB_STATE.cqPages} 页 / ${ARB_STATE.cqCount} 条，1 次/秒）…`, `Fetching CSQAQ quotes (${ARB_STATE.cqPages} pages / ${ARB_STATE.cqCount} rows, 1 req/s)…`))}</div>`
      : '';
    if (ARB_STATE.loading && !ARB_STATE.rows.length) {
      return progress || `<div class="arbnote">${esc(T('正在查询倒余额行情…', 'Loading balance-flip quotes…'))}</div>`;
    }
    const list = arbRowsFiltered();
    if (!list.length) {
      return progress + `<div class="arbempty">${esc(ARB_STATE.rows.length
        ? T('当前筛选条件下没有结果。', 'No results under current filters.')
        : T('暂无数据。配置 CSQAQ Token 查看第三方平台行情。',
            'No data yet. Configure a CSQAQ token for cross-market quotes.'))}</div>`;
    }
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const top = list.slice(0, 120);
    let html = progress + `<div class="arbcaption">${esc(T('到手Steam余额 = Steam求购价 × 0.87 · 比例越低越划算', 'Steam net = Steam bid × 0.87 · lower ratio is better'))}</div>
      <div class="arbhead"><span>${esc(T('饰品', 'Item'))}</span><span class="num">${esc(T('平台价', 'Buy'))}</span><span class="num">${esc(T('到手余额', 'Net'))}</span><span class="num">${esc(T('比例', 'Ratio'))}</span></div>`;
    top.forEach((r) => {
      const cost = arbCost(r);
      const bid = Number(r.steamBuyPrice) || 0;
      const label = arbItemLabel(r);
      const ico = r.img
        ? `<span class="arbico"><img class="arbico-img" src="${esc(r.img)}" alt="" loading="lazy" referrerpolicy="no-referrer"></span>`
        : `<span class="arbico" aria-hidden="true"></span>`;
      const plat = arbPlatformLabel(r.src) || r.srcName || '';
      html += `<div class="arbrow">
        <div class="an" title="${esc(label)} · ${esc(r.name)}">${ico}<span class="antxt"><span class="anm">${esc(label)}</span><small>${esc(plat)}</small></span></div>
        <div class="num acell"><span class="av">${esc(fmtDisp(r.extPrice, cur))}</span><small>${esc(T('求购 ', 'Bid '))}${bid ? esc(fmtDisp(bid, cur)) : '—'}</small></div>
        <div class="num acell"><span class="av">${esc(fmtDisp(r.received || 0, cur))}</span><small>${esc(T('量 ', 'Vol '))}${esc(String(Number(r.volume) || 0))}</small></div>
        <div class="rat ${cost <= 0.8 ? 'good' : ''}" title="${esc(T('比例 = 平台售价 ÷ 到手Steam余额，越低越划算', 'Ratio = buy price ÷ Steam net balance; lower is better'))}">${cost.toFixed(3)}</div>
      </div>`;
    });
    if (list.length > top.length) {
      html += `<div class="arbnote">${esc(T(`仅显示前 ${top.length} 条，共 ${list.length} 条（可用搜索或筛选缩小范围）`, `Showing top ${top.length} of ${list.length} — use search or filters to narrow down`))}</div>`;
    }
    return html;
  }

  function drawArbRows() {
    const box = $('arbrows');
    if (box) {
      box.innerHTML = renderArbRowsHtml();
      box.querySelectorAll('img.arbico-img').forEach((img) => {
        img.addEventListener('error', () => { img.style.display = 'none'; }, { once: true });
      });
    }
    const msg = $('arbmsg');
    if (msg) {
      const war = (ARB_STATE.warnings || []).map(arbErrText).filter(Boolean);
      const text = [ARB_STATE.msg].concat(war).filter(Boolean).join(' · ');
      msg.textContent = text;
      msg.className = 'arbmsg' + ((ARB_STATE.msgBad || war.length) ? ' bad' : '');
    }
  }

  function renderArbSide() {
    if (!sideOpen || !$('sidebody')) return;
    const body = $('sidebody');
    const cfg = ARB_STATE.cfg || { configured: {}, synced: {} };
    const cqOn = !!(cfg.configured && cfg.configured.csqaq);
    const dtOn = !!(cfg.configured && cfg.configured.steamdt);
    const cqPh = cqOn ? T('已配置（留空保持不变）', 'Configured (leave blank to keep)') : T('粘贴 CSQAQ ApiToken', 'Paste CSQAQ ApiToken');
    const dtPh = dtOn ? T('已配置（留空保持不变）', 'Configured (leave blank to keep)') : T('粘贴 SteamDT Key（可选）', 'Paste SteamDT Key (optional)');
    const showKeyTip = !cqOn && !dtOn;
    body.innerHTML = `
      <div class="arbcfg">
        ${showKeyTip ? `<div class="arbtip">${esc(T('CSQAQ Token 只需填写一次并点击“保存”，即可长期使用。', 'Enter your CSQAQ token once and click Save; it persists across restarts and updates.'))}</div>` : ''}
        <div class="arbfield">
          <div class="arbline"><b>CSQAQ</b><span class="arbstate ${cqOn ? 'ok' : 'bad'}">${esc(arbStatusText('csqaq'))}</span>
            <span class="arblinks"><a href="https://docs.csqaq.com/doc-4588854" target="_blank" rel="noopener noreferrer">${esc(T('获取 ApiToken ↗', 'Get ApiToken ↗'))}</a><a href="https://csqaq.com/home" target="_blank" rel="noopener noreferrer">${esc(T('登录 ↗', 'Sign in ↗'))}</a></span></div>
          <div class="arbinputrow">
            <input type="password" id="arb_csqaq" autocomplete="off" spellcheck="false" placeholder="${esc(cqPh)}">
            <button type="button" class="smini" id="arb_csqaq_save">${esc(L('保存'))}</button>
            ${cqOn ? `<button type="button" class="smini" id="arb_csqaq_clear">${esc(L('清除'))}</button>` : ''}
          </div>
        </div>
        <div class="arbfield">
          <div class="arbline"><b>SteamDT</b><span class="arbstate ${dtOn ? 'ok' : 'bad'}">${esc(arbStatusText('steamdt'))}</span>
            <span class="arblinks"><a href="https://www.steamdt.com/my/setting?type=api" target="_blank" rel="noopener noreferrer">${esc(T('获取 Key ↗', 'Get Key ↗'))}</a></span></div>
          <div class="arbinputrow">
            <input type="password" id="arb_steamdt" autocomplete="off" spellcheck="false" placeholder="${esc(dtPh)}">
            <button type="button" class="smini" id="arb_steamdt_save">${esc(L('保存'))}</button>
            ${dtOn ? `<button type="button" class="smini" id="arb_steamdt_clear">${esc(L('清除'))}</button>` : ''}
          </div>
        </div>
        <div class="arbfoot">
          <button type="button" class="smini" id="arb_backup">${esc(T('备份 Token', 'Back up tokens'))}</button>
          <button type="button" class="smini" id="arb_restore">${esc(T('恢复备份', 'Restore backup'))}</button>
          <span class="arbmsg" id="arbmsg"></span>
        </div>
        <div class="row ${ARB_STATE.ioOpen ? '' : 'hidden'}" id="arb_io">
          <textarea id="arb_iotext" spellcheck="false" placeholder="${esc(T('备份 JSON 会显示在这里；粘贴备份 JSON 后点“导入”', 'Backup JSON appears here; paste one and click Import'))}"></textarea>
          <button type="button" class="smini" id="arb_iocopy">${esc(T('复制', 'Copy'))}</button>
          <button type="button" class="smini" id="arb_ioapply">${esc(T('导入', 'Import'))}</button>
          <button type="button" class="smini" id="arb_ioclose">${esc(L('收起'))}</button>
        </div>
      </div>
      <div class="arbbar">
        <div class="arbbar-l1">
          <input type="search" id="arb_q" class="arbf" autocomplete="off" spellcheck="false" placeholder="${esc(T('搜索物品…', 'Search item…'))}">
          <select id="arb_filter" title="${esc(T('平台', 'Platform'))}">
            <option value="all">${esc(T('全部平台', 'All platforms'))}</option>
            <option value="buff">BUFF163</option>
            <option value="uu">${esc(T('悠悠有品(UU)', 'YouPin (UU)'))}</option>
            <option value="c5">C5Game</option>
            <option value="skinport">Skinport</option>
            <option value="marketcsgo">Market.CSGO</option>
            <option value="waxpeer">Waxpeer</option>
          </select>
          <button type="button" class="smini arbicobtn" id="arb_refresh" title="${esc(T('刷新', 'Refresh'))}" aria-label="${esc(T('刷新', 'Refresh'))}">↻</button>
          <button type="button" class="smini arbicobtn" id="arb_reset" title="${esc(T('重置', 'Reset'))}" aria-label="${esc(T('重置', 'Reset'))}">↺</button>
        </div>
        <div class="arbbar-l2">
          <select id="arb_sort" title="${esc(T('排序', 'Sort'))}">
            <option value="ratio">${esc(T('比例 ↑', 'Ratio ↑'))}</option>
            <option value="volume">${esc(T('成交量 ↓', 'Volume ↓'))}</option>
            <option value="priceAsc">${esc(T('平台价 ↑', 'Buy price ↑'))}</option>
            <option value="net">${esc(T('到手余额 ↓', 'Net ↓'))}</option>
          </select>
          <label class="arbnum"><span>${esc(T('成交量 ≥', 'Volume ≥'))}</span><input type="number" id="arb_minvol" min="0" step="1" inputmode="numeric" placeholder="${esc(T('不限', 'Any'))}"></label>
          <label class="arbnum"><span>${esc(T('比例 ≤', 'Ratio ≤'))}</span><input type="number" id="arb_maxratio" min="0" step="0.01" inputmode="decimal" placeholder="${esc(T('如 0.8', 'e.g. 0.8'))}"></label>
          <label class="arbnum"><span>${esc(T('价 ≤', 'Buy ≤'))}</span><input type="number" id="arb_maxprice" min="0" step="0.01" inputmode="decimal" placeholder="${esc(T('不限', 'Any'))}"></label>
          <span class="arbmsg" id="arbts">${ARB_STATE.ts ? esc(fmtShortTime(ARB_STATE.ts)) : ''}</span>
        </div>
      </div>
      <div id="arbrows">${renderArbRowsHtml()}</div>    `;
    const sel = $('arb_filter'); if (sel) sel.value = ARB_STATE.filter;
    const ss = $('arb_sort'); if (ss) ss.value = ARB_STATE.sort || 'ratio';
    const q = $('arb_q'); if (q) q.value = ARB_STATE.query || '';
    const mv = $('arb_minvol'); if (mv) mv.value = ARB_STATE.minVol ? String(ARB_STATE.minVol) : '';
    const mr = $('arb_maxratio'); if (mr) mr.value = ARB_STATE.maxRatio ? String(ARB_STATE.maxRatio) : '';
    const mp = $('arb_maxprice'); if (mp) mp.value = ARB_STATE.maxPrice ? String(ARB_STATE.maxPrice) : '';
    if (ARB_STATE.ioOpen) {
      const ta = $('arb_iotext');
      if (ta) ta.value = ARB_STATE.ioText || '';
    }
    const bindSave = (id, field) => {
      const btn = $(id);
      if (!btn) return;
      btn.addEventListener('click', () => {
        const input = $(field === 'csqaqToken' ? 'arb_csqaq' : 'arb_steamdt');
        const val = String((input && input.value) || '').trim();
        const already = !!(ARB_STATE.cfg && ARB_STATE.cfg.configured && ARB_STATE.cfg.configured[field === 'csqaqToken' ? 'csqaq' : 'steamdt']);
        if (!val) {
          ARB_STATE.msg = already ? T('留空保持不变，未修改。', 'Left blank; unchanged.') : T('请输入 Token。', 'Please enter a token.');
          ARB_STATE.msgBad = !already;
          drawArbRows();
          return;
        }
        btn.disabled = true;
        bgSend('sim:arb-config', { set: { [field]: val } }, 7000).then((r) => {
          btn.disabled = false;
          if (!r) {
            ARB_STATE.msg = T('保存超时，请重试。', 'Save timed out; please retry.'); ARB_STATE.msgBad = true; drawArbRows(); return;
          }
          if (!r.ok) {
            if (r.configured) ARB_STATE.cfg = r;
            ARB_STATE.msg = arbErrText(r.error || 'storage_write_failed'); ARB_STATE.msgBad = true; drawArbRows(); return;
          }
          ARB_STATE.cfg = r; ARB_STATE.msg = T('已保存。', 'Saved.'); ARB_STATE.msgBad = false;
          ARB_STATE.rows = []; ARB_STATE.ts = 0;
          renderArbSide();
          loadArbData(true);
        });
      });
    };
    bindSave('arb_csqaq_save', 'csqaqToken');
    bindSave('arb_steamdt_save', 'steamdtKey');
    const bindClear = (btnId, field) => {
      const btn = $(btnId);
      if (!btn) return;
      btn.addEventListener('click', () => {
        btn.disabled = true;
        bgSend('sim:arb-config', { clear: field }, 6000).then((r) => {
          btn.disabled = false;
          ARB_STATE.cfg = (r && r.ok) ? r : ARB_STATE.cfg;
          ARB_STATE.rows = []; ARB_STATE.ts = 0;
          ARB_STATE.msg = T('已清除。', 'Cleared.'); ARB_STATE.msgBad = false;
          renderArbSide();
          loadArbData(true);
        });
      });
    };
    bindClear('arb_csqaq_clear', 'csqaqToken');
    bindClear('arb_steamdt_clear', 'steamdtKey');

    const bbtn = $('arb_backup');
    if (bbtn) bbtn.addEventListener('click', () => {
      bgSend('sim:arb-config', { action: 'export' }, 6000).then((r) => {
        if (!r || !r.ok || !r.backup) { ARB_STATE.msg = arbErrText((r && r.error) || 'unknown'); ARB_STATE.msgBad = true; drawArbRows(); return; }
        ARB_STATE.ioOpen = true; ARB_STATE.ioMode = 'export';
        ARB_STATE.ioText = JSON.stringify(r.backup, null, 2);
        ARB_STATE.msg = T('备份已生成，复制保存后请妥善保管（明文）。', 'Backup generated; copy and store it safely (plaintext).');
        ARB_STATE.msgBad = false;
        renderArbSide();
      });
    });
    const rbtn = $('arb_restore');
    if (rbtn) rbtn.addEventListener('click', () => {
      ARB_STATE.ioOpen = true; ARB_STATE.ioMode = 'import'; ARB_STATE.ioText = '';
      ARB_STATE.msg = T('粘贴备份 JSON 后点“导入”。', 'Paste backup JSON, then click Import.');
      ARB_STATE.msgBad = false;
      renderArbSide();
    });
    const closbtn = $('arb_ioclose');
    if (closbtn) closbtn.addEventListener('click', () => {
      ARB_STATE.ioOpen = false; ARB_STATE.ioText = ''; renderArbSide();
    });
    const cbtn = $('arb_iocopy');
    if (cbtn) cbtn.addEventListener('click', () => {
      const ta = $('arb_iotext');
      if (!ta || !ta.value) return;
      let ok = false;
      try { ta.focus(); ta.select(); ok = document.execCommand('copy'); } catch (e) {}
      if (!ok && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(ta.value).then(() => {
          ARB_STATE.msg = T('已复制。', 'Copied.'); ARB_STATE.msgBad = false; drawArbRows();
        }, () => {});
      } else {
        ARB_STATE.msg = ok ? T('已复制。', 'Copied.') : T('复制失败，请手动全选复制。', 'Copy failed; select and copy manually.');
        ARB_STATE.msgBad = !ok; drawArbRows();
      }
    });
    const abtn = $('arb_ioapply');
    if (abtn) abtn.addEventListener('click', () => {
      const ta = $('arb_iotext');
      const text = String((ta && ta.value) || '').trim();
      if (!text) { ARB_STATE.msg = T('备份内容为空。', 'Backup text is empty.'); ARB_STATE.msgBad = true; drawArbRows(); return; }
      abtn.disabled = true;
      bgSend('sim:arb-config', { action: 'import', backup: text }, 7000).then((r) => {
        abtn.disabled = false;
        if (!r || !r.ok) { ARB_STATE.msg = arbErrText((r && r.error) || 'invalid_json'); ARB_STATE.msgBad = true; drawArbRows(); return; }
        ARB_STATE.cfg = r; ARB_STATE.ioOpen = false; ARB_STATE.ioText = '';
        ARB_STATE.rows = []; ARB_STATE.ts = 0;
        ARB_STATE.msg = T('备份已导入。', 'Backup imported.'); ARB_STATE.msgBad = false;
        renderArbSide();
        loadArbData(true);
      });
    });
    const fsel = $('arb_filter');
    if (fsel) fsel.addEventListener('change', () => { ARB_STATE.filter = fsel.value || 'all'; drawArbRows(); });
    const qin = $('arb_q');
    if (qin) qin.addEventListener('input', () => { ARB_STATE.query = qin.value || ''; drawArbRows(); });
    const sortSel = $('arb_sort');
    if (sortSel) sortSel.addEventListener('change', () => { ARB_STATE.sort = sortSel.value || 'ratio'; drawArbRows(); });
    const bindNum = (id, key) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', () => {
        const n = Number(el.value);
        ARB_STATE[key] = (isFinite(n) && n > 0) ? n : 0;
        drawArbRows();
      });
    };
    bindNum('arb_minvol', 'minVol');
    bindNum('arb_maxratio', 'maxRatio');
    bindNum('arb_maxprice', 'maxPrice');
    const reset = $('arb_reset');
    if (reset) reset.addEventListener('click', () => {
      ARB_STATE.filter = 'all'; ARB_STATE.sort = 'ratio';
      ARB_STATE.minVol = 0; ARB_STATE.maxRatio = 0; ARB_STATE.maxPrice = 0; ARB_STATE.query = '';
      renderArbSide();
    });
    const ref = $('arb_refresh');
    if (ref) ref.addEventListener('click', () => loadArbData(true));

    drawArbRows();
    if (!ARB_STATE.cfg && !arbMetaPromise) {
      // 兜底：即使不是从标签点击进入，也确保从后台读到配置状态
      ensureArbMeta().then(() => { if (sideOpen && sideTab === 'arb') renderArbSide(); });
    } else if (ARB_STATE.cfg && !ARB_STATE.started && !ARB_STATE.loading) {
      ARB_STATE.started = true;
      loadArbData(false);
    }
  }

  // 拉取三类行情：CSQAQ（需 Token，全市场）→ SteamDT（需 Key，库存物品）→ 公共平台（免 Key，库存物品）
  async function pollArbCs(seq, curName, unit) {
    let failCount = 0;
    while (seq === arbLoadSeq) {
      await new Promise((r) => setTimeout(r, 1200));
      if (seq !== arbLoadSeq) return;
      const snap = await bgSend('sim:arb-prices', { source: 'csqaq', currencyName: curName, priceUnit: unit, peek: true }, 6000).catch(() => null);
      if (seq !== arbLoadSeq) return;
      if (!snap || !snap.ok) {
        if (snap && snap.error) {
          ARB_STATE.loading = false;
          ARB_STATE.warnings = (ARB_STATE.baseWarnings || []).concat([snap.error]);
          if (sideOpen && sideTab === 'arb') drawArbRows();
          return;
        }
        if (++failCount >= 2) {
          ARB_STATE.loading = false;
          if (sideOpen && sideTab === 'arb') drawArbRows();
          return;
        }
        continue;
      }
      failCount = 0;
      const cqRows = Array.isArray(snap.rows) ? snap.rows : [];
      ARB_STATE.cqRows = cqRows;
      ARB_STATE.cqPages = Number(snap.pages) || 0;
      ARB_STATE.cqCount = cqRows.length;
      ARB_STATE.cqPartial = !!snap.partial;
      ARB_STATE.rows = mergeArbRows(cqRows, ARB_STATE.baseRows || []);
      ARB_STATE.ts = Date.now();
      ARB_STATE.loading = !!snap.loading;
      ARB_STATE.warnings = (ARB_STATE.baseWarnings || []).concat(snap.warning ? [snap.warning] : []);
      if (sideOpen && sideTab === 'arb') {
        drawArbRows();
        const tsEl = $('arbts');
        if (tsEl) tsEl.textContent = ARB_STATE.ts ? fmtShortTime(ARB_STATE.ts) : '';
      }
      if (!snap.loading) return;
    }
  }

  // 拉取三类行情：CSQAQ（需 Token，全市场，首屏先出、后台继续分页）→ SteamDT（需 Key，库存物品）→ 公共平台（免 Key，库存物品）
  async function loadArbData(force) {
    if (!apiReady()) return;
    const seq = ++arbLoadSeq;
    const meta = window.SteamSeller.meta || {};
    const curName = String(meta.currency_name || 'CNY').toUpperCase();
    const unit = Number(meta.price_unit) || 100;
    const cfg = ARB_STATE.cfg || await ensureArbMeta();
    if (seq !== arbLoadSeq) return;
    ARB_STATE.loading = true; ARB_STATE.started = true;
    ARB_STATE.msg = ''; ARB_STATE.msgBad = false; ARB_STATE.warnings = [];
    if (!force) {
      ARB_STATE.rows = []; ARB_STATE.cqRows = []; ARB_STATE.baseRows = [];
      ARB_STATE.cqPages = 0; ARB_STATE.cqCount = 0; ARB_STATE.cqPartial = false;
    } else {
      ARB_STATE.cqPages = 0; ARB_STATE.cqCount = 0;
    }
    drawArbRows();

    const baseRows = [];
    const baseWarnings = [];

    // 1) CSQAQ 全市场挂刀行情：与库存/公共平台查询并行发起；首屏返回后继续后台轮询全量分页
    const cqPromise = (cfg.configured && cfg.configured.csqaq)
      ? bgSend('sim:arb-prices', { source: 'csqaq', currencyName: curName, priceUnit: unit, force: !!force }, 12000).catch(() => null)
      : Promise.resolve(null);

    // 2) 库存物品：Steam 到手价（引擎 quote：买家挂牌价 → 卖家到手），供 SteamDT 与公共平台共用
    const allSellable = items.filter((it) => it && it.sellable !== false && it.lowest && it.name);
    const receivedByNameCs2 = {};
    const imageByNameCs2 = {};
    try {
      allSellable.forEach((it) => {
        if (String(it.appid) !== '730') return;
        if (it.image && !imageByNameCs2[it.name]) imageByNameCs2[it.name] = it.image;
        const q = window.SteamSeller.quote(it.lowest, it.market_fee);
        if (q && q.ok && q.received > 0) receivedByNameCs2[it.name] = q.received;
      });
    } catch (e) {}
    const cs2Names = Object.keys(receivedByNameCs2);

    // 3) SteamDT（可选）：按库存 CS2 名称批量查 BUFF/UU/C5
    if (cfg.configured && cfg.configured.steamdt && cs2Names.length) {
      const dt = await bgSend('sim:arb-prices', { source: 'steamdt', names: cs2Names, currencyName: curName, priceUnit: unit, force: !!force }, 18000);
      if (seq !== arbLoadSeq) return;
      if (dt && dt.ok && dt.prices) {
        Object.keys(dt.prices).forEach((nm) => {
          const rec = receivedByNameCs2[nm];
          if (!(rec > 0)) return;
          const per = dt.prices[nm] || {};
          Object.keys(per).forEach((pid) => {
            const e = per[pid];
            if (!e || !(Number(e.p) > 0)) return;
            baseRows.push({
              name: nm, displayName: nm, appid: '730', img: imageByNameCs2[nm] || '',
              src: pid, srcName: arbPlatformLabel(pid), extPrice: Number(e.p),
              nativePrice: Number(e.native) || 0, nativeCurrency: 'CNY',
              received: rec, receivedBuy: 0, volume: Number(e.v) || 0,
              ratio: rec / Number(e.p) * 100, ratioBuy: 0, costRatio: Number(e.p) / rec,
              mode: 'inventory', ts: Date.now(),
            });
          });
        });
        if (dt.error) baseWarnings.push(dt.error);
      } else if (dt) baseWarnings.push(dt.error || 'steamdt_failed');
    }

    // 4) 公共免 Key 平台（Skinport / Market.CSGO / Waxpeer）：按库存 appid 分组查询
    try {
      const groups = new Map();
      allSellable.forEach((it) => {
        const app = String(it.appid == null ? '' : it.appid);
        if (!groups.has(app)) groups.set(app, new Set());
        groups.get(app).add(it.name);
      });
      const parts = Array.from(groups.entries());
      const resps = await Promise.all(parts.map(([app, set]) => bgSend('sim:tp-prices', {
        appid: app, currencyName: curName, priceUnit: unit, names: Array.from(set),
      }, 9500).catch(() => null)));
      if (seq !== arbLoadSeq) return;
      allSellable.forEach((it) => {
        const app = String(it.appid == null ? '' : it.appid);
        const idx = parts.findIndex(([a]) => a === app);
        const resp = idx >= 0 ? resps[idx] : null;
        const e = resp && resp.ok && resp.prices ? resp.prices[app + '|' + it.name] : null;
        if (!e || !(Number(e.p) > 0)) return;
        let rec = 0;
        try { const q = window.SteamSeller.quote(it.lowest, it.market_fee); if (q && q.ok) rec = q.received; } catch (err) {}
        if (!(rec > 0)) return;
        const srcList = String(e.src || '').split('+').filter(Boolean);
        const label = srcList.map((x) => arbPlatformLabel(x)).join('+') || (e.src || '');
        baseRows.push({
          name: it.name, displayName: it.name, appid: app, img: it.image || '',
          src: srcList[0] || e.src || 'tp', srcName: label, extPrice: Number(e.p),
          nativePrice: 0, nativeCurrency: '', received: rec, receivedBuy: 0,
          volume: Number(e.v) || 0, ratio: rec / Number(e.p) * 100, ratioBuy: 0,
          costRatio: Number(e.p) / rec, mode: 'inventory', ts: Date.now(),
        });
      });
    } catch (e) {}

    // 5) 等 CSQAQ 首屏返回，再与库存/公共平台行合并；CSQAQ 行优先
    const cq = await cqPromise;
    if (seq !== arbLoadSeq) return;
    ARB_STATE.baseRows = baseRows;
    ARB_STATE.baseWarnings = baseWarnings;
    const warnings = baseWarnings.slice();
    let cqRows = [];
    if (cq && cq.ok && Array.isArray(cq.rows)) {
      cqRows = cq.rows;
      if (cq.warning) warnings.push(cq.warning);
      ARB_STATE.cqPages = Number(cq.pages) || 0;
      ARB_STATE.cqCount = cqRows.length;
      ARB_STATE.cqPartial = !!cq.partial;
      ARB_STATE.loading = !!cq.loading;
    } else {
      if (cq) warnings.push(cq.error || 'csqaq_failed');
      ARB_STATE.cqPages = 0; ARB_STATE.cqCount = 0; ARB_STATE.cqPartial = false;
      ARB_STATE.loading = false;
    }
    ARB_STATE.cqRows = cqRows;
    ARB_STATE.rows = mergeArbRows(cqRows, baseRows);
    ARB_STATE.ts = Date.now();
    ARB_STATE.warnings = warnings;
    if (sideOpen && sideTab === 'arb') {
      drawArbRows();
      const tsEl = $('arbts');
      if (tsEl) tsEl.textContent = ARB_STATE.ts ? fmtShortTime(ARB_STATE.ts) : '';
    }
    if (cq && cq.ok && cq.loading) pollArbCs(seq, curName, unit);
  }

  function fmtTime(ts) {
    if (!ts) return '—';
    try { return new Date(ts).toLocaleString(); } catch (e) { return '—'; }
  }
  function fmtShortTime(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      const p = (n) => String(n).padStart(2, '0');
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    } catch (e) { return ''; }
  }
  function openSide(tab) {
    if (setOpen) closeSettings();
    sideOpen = true;
    if (tab) sideTab = tab;
    $('side').classList.add('open');
    renderSide();
    if (sideTab === 'account') refreshAccountSnap();
  }
  function closeSide() {
    sideOpen = false; $('side').classList.remove('open');
    // 备份明文只在用户显式操作期间停留在面板内存，关闭抽屉即清空
    if (ARB_STATE.ioText || ARB_STATE.ioOpen) { ARB_STATE.ioText = ''; ARB_STATE.ioOpen = false; ARB_STATE.ioMode = ''; }
  }
  function refreshAccountSnap() {
    if (!apiReady()) return;
    window.SteamSeller.status().then((d) => {
      accountSnap = d || null;
      if (sideOpen && sideTab === 'account') renderSide();
    }).catch(() => {});
  }
  function renderSide() {
    if (!sideOpen || !$('sidebody')) return;
    const titles = { account: T('账号', 'Account'), history: T('交易记录', 'Sales'), arb: T('倒余额', 'Balance flip'), fav: T('收藏', 'Favorites') };
    $('sideTitle').textContent = titles[sideTab] || titles.account;
    $('sidetabs').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.tab === sideTab));
    if (sideTab === 'account') renderAccountSide();
    else if (sideTab === 'history') renderHistorySide();
    else if (sideTab === 'arb') renderArbSide();
    else renderFavSide();
  }
  function renderAccountSide() {
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const m = window.SteamSeller && window.SteamSeller.meta || {};
    const d = accountSnap || {};
    const acct = d.account || {};
    const st = ledgerStats();
    const bal = d.balance != null ? fmt(d.balance, cur) : '—';
    const balCny = d.balance != null && !isCnyWallet() ? cnyTextRaw(d.balance, cur) : '';
    const avatar = acct.avatar || '';
    const acctTip = `${L('SteamID')}: ${d.steamid || '—'} · ${L('手续费')} ${((m.fee_percent || 0) * 100).toFixed(0)}%+${((m.publisher_fee || 0) * 100).toFixed(0)}%`;
    $('sidebody').innerHTML = `
      <div class="acct-card" title="${esc(acctTip)}">
        ${avatar ? `<img src="${esc(avatar)}" alt="">` : `<span class="ava-fb" style="display:flex;width:36px;height:36px">${esc(String(acct.name || 'S').charAt(0).toUpperCase())}</span>`}
        <div class="acct-meta">
          <div class="nm">${esc(acct.name || L('Steam 玩家'))}</div>
          <div class="sub">${esc(d.logged_in ? L('已登录 Steam') : L('未读取到登录态'))} · ${esc(d.currency || m.currency_name || '—')}</div>
        </div>
        <div class="acct-bal"><span>${esc(L('钱包余额'))} ${esc(currencyNameOf(cur))}</span><b>${esc(bal)}</b>${balCny ? `<small class="cnyref" title="${esc(cnyNoteTitle())}">${esc(balCny)}</small>` : ''}</div>
      </div>
      <div class="acct-grid">
        <div class="acct-tile"><div class="k">${esc(L('已售件数（本地台账）'))}</div><div class="v">${st.count}</div></div>
        <div class="acct-tile"><div class="k">${esc(L('交易总额（挂牌）'))}</div><div class="v">${esc(fmtDisp(st.totalListing, cur))}</div>${altSubHtml(st.totalListing, cur)}</div>
        <div class="acct-tile good"><div class="k">${esc(L('到手总额'))}</div><div class="v">${esc(fmtDisp(st.totalNet, cur))}</div>${altSubHtml(st.totalNet, cur)}</div>
        <div class="acct-tile"><div class="k">${esc(L('收藏物品'))}</div><div class="v">${Object.keys(favorites).length}</div></div>
      </div>
      <div class="side-actions"><button class="act" id="sideSync">↻ ${esc(L('同步 Steam 历史'))}</button><button class="act" id="sideGoHistory">${esc(L('查看交易记录'))}</button></div>`;
    const a = $('sideSync'); if (a) a.addEventListener('click', () => { sideTab = 'history'; syncRemoteHistory(); renderSide(); });
    const b = $('sideGoHistory'); if (b) b.addEventListener('click', () => { sideTab = 'history'; renderSide(); });
  }
  async function syncRemoteHistory() {
    if (!apiReady() || accountRemote.loading) return;
    accountRemote.loading = true; accountRemote.error = '';
    renderSide();
    try {
      const r = await window.SteamSeller.loadMarketHistory(0, 500);
      if (r && r.ok) {
        accountRemote.items = Array.isArray(r.items) ? r.items : [];
        accountRemote.total = r.total_count || accountRemote.items.length;
        accountRemote.error = accountRemote.items.length ? '' : 'Steam 历史接口未返回可解析记录';
      } else {
        accountRemote.error = (r && r.error) || 'Steam 历史读取失败';
      }
      accountRemote.ts = Date.now();
    } catch (e) { accountRemote.error = 'Steam 历史读取失败：' + humanErr(e); }
    accountRemote.loading = false;
    renderSide();
  }
  function renderHistorySide() {
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const st = ledgerStats();
    const localRows = salesLedger.filter((r) => historyFilter === 'all' || historyFilter === 'sell');
    const remoteRows = (accountRemote.items || []).filter((r) => historyFilter === 'all' || r.act === historyFilter);
    const remoteSellRows = (accountRemote.items || []).filter((r) => r.act === 'sell');
    const remoteSellTotal = remoteSellRows.reduce((sum, r) => sum + (Number(r.price) || 0), 0);
    const localHtml = localRows.length ? localRows.slice(0, 100).map((r) => `
      <div class="srow"><span class="ic">▣</span><span class="nm" title="${esc(r.name)}">${esc(r.name)}</span>
      <span class="mt">${esc(fmtDisp(r.listing, r.currency || cur))}<br><b>${esc(L('到手'))} ${esc(fmtDisp(r.received, r.currency || cur))}</b><br>${esc(fmtTime(r.ts))}</span></div>`).join('')
      : `<div class="empty">${esc(L('暂无本地成交记录；成功上架后会记入台账。'))}</div>`;
    const remoteHtml = accountRemote.loading ? `<div class="empty">${esc(L('正在读取 Steam 历史…'))}</div>`
      : (accountRemote.error ? `<div class="empty">${esc(L(accountRemote.error))}</div>`
      : (remoteRows.length ? remoteRows.slice(0, 100).map((r) => `
        <div class="srow"><span class="ic">${r.act === 'sell' ? '↗' : '↙'}</span><span class="nm">${esc(r.name)}</span>
        <span class="mt">${esc(fmtDisp(r.price, cur))}<br>${esc(r.act === 'sell' ? L('卖出') : L('买入'))} · ${esc(r.date || '')}</span></div>`).join('')
        : `<div class="empty">${esc(L('尚未同步远程历史，点刷新读取 Steam 市场历史。'))}</div>`));
    $('sidebody').innerHTML = `
      <div class="acct-grid three">
        <div class="acct-tile"><div class="k">${esc(L('本地成交笔数'))}</div><div class="v">${st.count}</div></div>
        <div class="acct-tile good"><div class="k">${esc(L('本地成交总额'))}</div><div class="v">${esc(fmtDisp(st.totalListing, cur))}</div></div>
        <div class="acct-tile"><div class="k">${esc(L('本地到手总额'))}</div><div class="v">${esc(fmtDisp(st.totalNet, cur))}</div></div>
        <div class="acct-tile"><div class="k">${esc(L('远程历史条数'))}</div><div class="v">${accountRemote.ts ? (accountRemote.total || accountRemote.items.length) : '—'}</div></div>
        <div class="acct-tile"><div class="k">${esc(L('远程卖出笔数'))}</div><div class="v">${accountRemote.ts ? remoteSellRows.length : '—'}</div></div>
        <div class="acct-tile good"><div class="k">${esc(L('远程卖出入账'))}</div><div class="v">${accountRemote.ts ? esc(fmtDisp(remoteSellTotal, cur)) : '—'}</div></div>
      </div>
      <div class="sfilter">
        <span>${esc(L('筛选'))}</span>
        <select id="hfilter"><option value="all"${historyFilter === 'all' ? ' selected' : ''}>${esc(L('全部'))}</option><option value="sell"${historyFilter === 'sell' ? ' selected' : ''}>${esc(L('卖出'))}</option><option value="buy"${historyFilter === 'buy' ? ' selected' : ''}>${esc(L('买入'))}</option></select>
        <button class="smini" id="hsync">↻ ${esc(L('同步 Steam 历史'))}</button>
      </div>
      <div class="spsec">${esc(L('本地成交台账（已售物品）'))}</div>${localHtml}
      <div class="spsec">${esc(L('Steam 远程市场历史'))}</div>${remoteHtml}`;
    const hf = $('hfilter'); if (hf) hf.addEventListener('change', () => { historyFilter = hf.value; renderSide(); });
    const hs = $('hsync'); if (hs) hs.addEventListener('click', () => syncRemoteHistory());
  }
  function renderFavSide() {
    const cur = (window.SteamSeller && window.SteamSeller.meta || {}).currency_code ?? 1;
    const list = Object.values(favorites).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    const html = list.length ? list.map((f) => {
      const k = String(f.appid) + '|' + f.name;
      return `<div class="srow"><span class="ic">${f.icon ? `<img src="${esc(f.icon)}" style="width:100%;height:100%;object-fit:contain">` : '★'}</span>
        <span class="nm" title="${esc(f.name)}">${esc(f.name)}</span>
        <span class="mt">${f.lastPrice ? esc(fmtDisp(f.lastPrice, f.currency || cur)) : '—'}<br>${esc(L('收藏'))} ${esc(fmtTime(f.addedAt))}</span>
        <button type="button" class="smini favdel" data-k="${esc(k)}" title="${esc(L('取消收藏'))}">✕</button></div>`;
    }).join('') : `<div class="empty">${esc(L('还没有收藏物品，点击卡片右上角 ☆ 收藏。'))}</div>`;
    $('sidebody').innerHTML = `<div class="sfilter"><span>${esc(T(`共 ${list.length} 种`, `${list.length} saved`))}</span><button class="smini" id="favshow">★ ${esc(L('仅看收藏'))}</button></div>${html}`;
    const fs = $('favshow'); if (fs) fs.addEventListener('click', () => { $('catfilter').value = 'fav'; $('favonly').classList.add('active'); renderGrid(); closeSide(); });
    $('sidebody').querySelectorAll('.favdel').forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.k; if (favorites[k]) { delete favorites[k]; saveFavorites(); renderSide(); renderGrid(); }
    }));
  }

  // 停止：出售中中断出售，抓价中中断抓价
  $('stop').addEventListener('click', () => {
    // v1.1.5：用户主动停止即放弃后续自动补抓，避免"点了停止又悄悄继续抓"。
    abortAutoResume = true;
    userStopRequested = true;
    if (autoResumeTimer) { clearTimeout(autoResumeTimer); autoResumeTimer = null; }
    if (window.SteamSeller) { window.SteamSeller.stop(); log(T('已发送停止请求…', 'Stop requested…')); }
  });

  // ===== v1.5 Beta：全屏/二级面板/详情/抽屉事件 =====
  $('acctbtn').addEventListener('click', () => openSide('account'));
  $('setbtn').addEventListener('click', openSettings);
  $('setx').addEventListener('click', closeSettings);
  $('cursel').addEventListener('change', onCurSelectChange);
  $('curapply').addEventListener('click', applyCustomCurrency);
  $('curreset').addEventListener('click', () => {
    const info = walletCurInfo();
    dispCfg = Object.assign({}, dispCfg, { mode: 'wallet', code: info.code || 22 });
    saveDispCfg(); applyDisplayRefresh();
  });
  $('modebtn').addEventListener('click', toggleViewMode);
  $('pricingbtn').addEventListener('click', openSellPanel);
  $('spx').addEventListener('click', closeSellPanel);
  $('sellmask').addEventListener('click', (e) => { if (e.target === $('sellmask')) closeSellPanel(); });
  $('sp_open_confirm').addEventListener('click', () => { closeSellPanel(); $('sellsel').click(); });
  $('presets').addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('button[data-u]') : null;
    if (!b) return;
    setUndercutUnits(Number(b.dataset.u) || 0);
  });
  $('dx').addEventListener('click', closeDetail);
  $('detailmask').addEventListener('click', (e) => { if (e.target === $('detailmask')) closeDetail(); });
  $('sx').addEventListener('click', closeSide);
  $('sidetabs').addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('button[data-tab]') : null;
    if (!b) return;
    sideTab = b.dataset.tab;
    renderSide();
    if (sideTab === 'account') refreshAccountSnap();
    if (sideTab === 'arb') ensureArbMeta().then(() => { if (sideTab === 'arb') renderArbSide(); });
  });
  $('srefresh').addEventListener('click', () => {
    if (sideTab === 'account') refreshAccountSnap();
    else if (sideTab === 'history') syncRemoteHistory();
    else if (sideTab === 'arb') { ensureArbMeta(true).then(() => loadArbData(true)); }
    else renderSide();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('detailmask').classList.contains('hidden')) closeDetail();
    else if (!$('sellmask').classList.contains('hidden')) closeSellPanel();
    else if (setOpen) closeSettings();
    else if (sideOpen) closeSide();
    else if (pricing && !selling) { /* v1.5：移除主界面暂停按钮，Esc 也不打断快速抓价 */ }
  });
  applyViewMode();
  renderSellPanel();

  ensureCatalog().catch(() => {});
  checkStatus();
})();
