/* =============================================================================
 * engine.js —— Steam 页面内批量出售引擎（内嵌浏览器专用）
 *
 * 由 Python 外壳注入到 Steam 页面执行。所有请求都是页面内同源 fetch，
 * 自带 sessionid cookie 与原生浏览器指纹，与 SEE / SIH 插件环境等价。
 *
 * 暴露 window.SteamSeller，方法均返回 Promise：
 *   status()                          -> 登录态 / 钱包信息
 *   loadInventory(appid, contextid)   -> 可售物品数组
 *   fetchPrices(items, concurrent)    -> 给物品附加 lowest/buy 价格(分)
 *   sell(items, opts)                 -> 批量上架，实时回调进度
 *   cancel(listingId)                 -> 撤销在售
 *
 * 手续费模型移植自 Nuklon/Steam-Economy-Enhancer (2025-12 新规)。
 * ========================================================================== */
(function () {
  'use strict';

  // 手续费用 round（而非 floor）的币种；UAH(18) 在内（2025-12 Steam 新规）
  const ROUND_CODES = ['JPY', 'IDR', 'UAH', 'CLP', 'COP', 'TWD', 'KZT', 'CRC', 'UYU', 'KRW', 'VND'];
  // 参考 Nuklon/Steam-Economy-Enhancer 的币种清单：这些币种在 Steam 价格字符串里
  // 不带 2 位小数（SEE 注释中的 unit 字段是手续费取整步长，不是小数位，勿混用）。
  // 解析 priceoverview 返回的价格时不能统一 ×100。
  const ZERO_DECIMAL_CODES = [8, 24, 28, 29, 30, 34, 38]; // JPY CLP KRW VND IDR CRC UYU
  const CODE_TO_NAME = {
    1: 'USD', 2: 'GBP', 3: 'EUR', 5: 'RUB', 6: 'PLN', 7: 'BRL', 8: 'JPY', 9: 'NOK',
    10: 'SEK', 11: 'CHF', 12: 'RON', 13: 'TRY', 14: 'HKD', 15: 'AUD', 16: 'NZD',
    17: 'SGD', 18: 'UAH', 19: 'MXN', 20: 'CAD', 21: 'ZAR', 22: 'CNY', 23: 'INR',
    24: 'CLP', 25: 'PEN', 26: 'PHP', 27: 'TWD', 28: 'KRW', 29: 'VND', 30: 'IDR',
    32: 'KZT', 34: 'CRC', 38: 'UYU',
  };

  const wallet = window.g_rgWalletInfo || {};
  // Steam 页面 g_rgWalletInfo 的真实字段是 wallet_currency（内部货币 ID：1=USD, 3=EUR, 18=UAH, 22=CNY…），
  // 与 SEE 一致。旧版本误读成不存在的 wallet_currency_code，且兜底写死 18(UAH)，导致所有用户都显示乌克兰货币。
  // 这里改为读 wallet_currency，并用 ?? 兜底（避免 0 被 falsy 误判），默认 USD(1)。
  // 保留对 wallet_currency_code 的兼容仅为照顾旧测试 mock，真实环境永远走 wallet_currency。
  const rawCurrency = wallet.wallet_currency != null ? wallet.wallet_currency : wallet.wallet_currency_code;
  const currencyCode = Number(rawCurrency != null ? rawCurrency : 1);
  const currencyName = CODE_TO_NAME[currencyCode] || 'USD';
  const useRound = ROUND_CODES.includes(currencyName);
  // 钱包字段的合法值可能是 0（尤其 publisher_fee=0、fee_base=0）。
  // 不能用 `||` 兜底，否则 0 被 falsy 回退成默认值 —— 与 SEE 语义对齐：
  // 字段存在（含 0）即用，仅 null/undefined 才回退。
  const feePercent = Number(wallet.wallet_fee_percent != null ? wallet.wallet_fee_percent : 0.05);
  const publisherDefault = Number(wallet.wallet_publisher_fee_percent_default != null ? wallet.wallet_publisher_fee_percent_default : 0.10);
  const minFee = Number(wallet.wallet_fee_minimum != null ? wallet.wallet_fee_minimum : 1);
  const feeBase = Number(wallet.wallet_fee_base != null ? wallet.wallet_fee_base : 0);
  const priceUnit = ZERO_DECIMAL_CODES.includes(currencyCode) ? 1 : 100;

  function roundFee(x) {
    // JS Math.round 语义；x 为非负数
    return useRound ? Math.round(x) : Math.floor(x);
  }

  /** 由「卖家到手价 received(分)」算出「买家挂牌价 listing(分)」 */
  function listingFromReceived(received, publisherFee) {
    publisherFee = publisherFee == null ? publisherDefault : publisherFee;
    const steam = Math.max(parseInt(roundFee(received * feePercent + feeBase)), minFee);
    const pub = publisherFee > 0 ? Math.max(parseInt(roundFee(received * publisherFee)), minFee) : 0;
    return { price: parseInt(received + steam + pub), steam_fee: steam, publisher_fee: pub };
  }

  /** 由「买家挂牌价 listing(分)」反推「卖家到手价 received(分)」 */
  function receivedFromListing(listing, publisherFee) {
    publisherFee = publisherFee == null ? publisherDefault : publisherFee;
    // Steam 官方反算：先估一个 received，逐步逼近使 listingFromReceived(received) <= listing
    let lo = 0, hi = listing;
    for (let i = 0; i < 40; i++) {
      const mid = Math.floor((lo + hi) / 2);
      if (listingFromReceived(mid, publisherFee).price <= listing) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  const RETRY_MESSAGES = [
    'You cannot sell any items until your previous action completes.',
    'There was a problem listing your item. Refresh the page and try again.',
    "We were unable to contact the game's item server.",
  ];
  const FATAL_MARKERS = ['session mismatch', 'invalid session', 'not logged in', 'no valid session', 'please log in'];

  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
    return m ? decodeURIComponent(m[1]) : '';
  }
  // sessionid 优先 cookie（与 SEE 的 readCookie 一致），cookie 被 HttpOnly 屏蔽时
  // 回退页面全局变量 g_sessionID，避免以空 sessionid 批量提交触发风控。
  function getSessionId() { return getCookie('sessionid') || window.g_sessionID || ''; }

  // Steam CDN 图标：库存接口的 icon_url 只是相对 token（如 "-9a81dlWL..."），
  // 不带域名，直接塞进 <img src> 会 404。统一补全为完整 URL。
  const IMG_BASE = 'https://community.cloudflare.steamstatic.com/economy/image/';
  function fullIconUrl(u) {
    if (!u) return '';
    const s = String(u);
    if (/^https?:\/\//i.test(s)) return s;
    if (/^\/\//.test(s)) return 'https:' + s;
    return IMG_BASE + s.replace(/^\/+/, '');
  }
  // 面板卡片只需 96px 缩略图：已有尺寸段且 ≤128px 的原样保留（再缩无收益），
  // 更大的替换为 96px。只有 Steam economy image 的无扩展名 token 才在末尾补
  // /96fx96f 尺寸段 —— 外部 URL / 带文件扩展名的图片一律原样返回，避免拼出
  // 不存在的路径（如 mock 或第三方图标 URL）导致 404。
  function thumbUrl(u) {
    const s = fullIconUrl(u);
    if (!s) return '';
    if (/\/(\d+)fx(\d+)f(?=\/?($|\?))/.test(s)) {
      return s.replace(/\/(\d+)fx(\d+)f(?=\/?($|\?))/,
        (m, w) => (Number(w) > 128 ? '/96fx96f' : m));
    }
    const last = s.split('/').pop() || '';
    if (last.indexOf('.') !== -1 || s.indexOf('/economy/image/') === -1) return s;
    return s + '/96fx96f';
  }

  // 物品分类：武器箱判定。优先用 tags（CS2 里武器箱/胶囊的 Type 标签 internal_name
  // 都是 "container"），tags 缺失（mock/老接口）时回退名称特征：
  // 中文以"武器箱"结尾，或英文以 Case 结尾（Kilowatt Case / Fracture Case…）。
  function itemCategory(desc, name) {
    const tags = (desc && desc.tags) || [];
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i] || {};
      if (String(t.category || '').toLowerCase() === 'type' &&
          String(t.internal_name || '') === 'container') return 'case';
    }
    const n = String(name || '').trim();
    if (/武器箱$/.test(n) || /case$/i.test(n)) return 'case';
    return 'other';
  }

  /** 判定 Steam description 当前是否可上架市场。
   *  返回空串表示可售，否则返回中文原因。字段缺失（mock/老接口）按可售处理，
   *  只有明确为 0 / 正数限制才判为不可售，避免误杀正常物品。 */
  function unsellableReason(desc) {
    if (!desc) return '物品信息缺失';
    if (desc.marketable !== 1) return '不可市场出售';
    if (desc.tradable === 0 || desc.tradable === '0') return '不可交易';
    // 注意：market_marketable_restriction / market_tradable_restriction 不能作为
    // 「当前在冷却」的判据。实测账号令牌重置后这两个字段长期保持历史天数（如 7），
    // 但 Steam 服务器 /market/sellitem/ 仍正常放行上架成功（success:true）。
    // 与 SEE 一致：只依据 marketable / tradable 判定可售性；restriction 仅作提示展示。
    return '';
  }

  // 读取当前登录账号的名称与头像。优先用显式注入的全局变量（便于宿主/测试覆盖），
  // 否则从 Steam 顶部导航 DOM 提取。所有 DOM 访问都做防御，mock 环境无 querySelector 时安全降级。
  function getAccount() {
    const sid = window.g_steamID || null;
    let name = window.g_sbsAccountName || '';
    let avatar = window.g_sbsAccountAvatar || '';
    try {
      const q = typeof document.querySelector === 'function' ? (s) => document.querySelector(s) : null;
      if (q) {
        if (!name) {
          const n = q('.user_avatar .username') || q('#global_header .username') ||
                    q('.user_avatar + .user_details .username') || q('a.username') ||
                    q('.persona_name');
          if (n && n.textContent) name = n.textContent.trim();
        }
        if (!avatar) {
          const img = q('.user_avatar img') || q('#global_header .user_avatar img') ||
                      q('.playerAvatar img');
          if (img) {
            const src = img.getAttribute && (img.getAttribute('src') || img.src) || '';
            if (/^(https?:|data:image\/)/i.test(src)) avatar = src;
          }
        }
      }
    } catch (e) { /* DOM 不可用时忽略，返回空字段 */ }
    return {
      steamid: sid,
      name: String(name).slice(0, 80) || null,
      avatar: String(avatar).slice(0, 500) || null,
    };
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 分段睡眠：每 200ms 检查一次中止标志，点停止后最多等 200ms 而非整段 30-45s
  async function sleepInterruptible(ms) {
    const step = 200;
    let waited = 0;
    while (waited < ms && !abortRequested) {
      const t = Math.min(step, ms - waited);
      await sleep(t);
      waited += t;
    }
  }
  const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

  // 风控参数参考 Nuklon/Steam-Economy-Enhancer：
  //   全局错误计数连续 5 次 4xx/429 即熔断（SEE request.errors），
  //   市场请求之间留节流间隔（SEE complete 里的 delay=1000ms）。
  let errorStreak = 0, circuitOpen = false;
  // 分端点节流（v1.0.2 提速）：Steam 两个市场端点的限流强度不同——
  //   /market/orderbook  主路径，返回整数最小单位，限流宽松（SEE 同款），间隔 250ms；
  //   /market/priceoverview 回退路径，本地化字符串、限流严格，保留 600ms。
  // 旧实现用单一 600ms 全局节流器串行化所有请求，即使主路径是极快的 orderbook、
  // 即使并发 3，也被压成固定 600ms/请求（诊断：60 件=36.6s）。分端点后主路径
  // 提速约 2.4×，同时回退路径维持原节流强度与风控保护。
  // 429 自适应退避（penalty，见 fetchPrices）在两者之上统一叠加。
  const PRICE_GAP_MS = { orderbook: 250, priceoverview: 600 };
  // 每端点独立的"下次可执行时间"，保证同一端点相邻请求间隔稳定、不扎堆。
  const lastFetchAt = { orderbook: 0, priceoverview: 0 };
  // 404/405 表示物品没有市场价（正常业务结果），不能计入风控熔断，
  // 否则库存里几个冷门物品就熔断，后面全部抓不到价——正是「底价很没用」的主因。
  const CIRCUIT_STATUSES = [400, 401, 403, 429];
  // 同一 appid+market_hash_name 的价格短期内只抓一次（堆叠物品共享）。
  // 缓存 TTL 分层（v1.0.3 策略优化）：
  //   - 有市场价的物品：5 分钟，价格实时浮动，过期即重抓 —— 宁要新鲜价（用户明确要求）；
  //   - 明确无市场价的物品（value=null，如徽章/纪念品）：30 分钟。这类物品几乎不会
  //     突然出现挂单，5 分钟重抓纯属浪费请求配额与节流时间，延长可显著减少无效抓取。
  const PRICE_TTL_MS = 5 * 60 * 1000;      // 5 分钟（有价）
  const NO_MARKET_TTL_MS = 30 * 60 * 1000; // 30 分钟（明确无市场价）
  const priceMemo = new Map();        // key -> { value: {lowest,...}|null, ts, ttl }
  // 参考 SEE 的滚动 session 缓存：价格写入 sessionStorage，刷新页面后仍命中，
  // 避免反复抓同一批物品。异常（隐私模式/配额）时静默降级为纯内存缓存。
  const PRICE_CACHE_KEY = '__sbs_price_cache__';
  function loadPriceCache() {
    try {
      const raw = sessionStorage.getItem(PRICE_CACHE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        Object.keys(obj).forEach((k) => { if (!priceMemo.has(k)) priceMemo.set(k, obj[k]); });
      }
    } catch (e) { /* 降级为内存缓存 */ }
  }
  function savePriceCache() {
    try {
      const obj = {};
      const now = Date.now();
      priceMemo.forEach((v, k) => {
        // 只持久化未过期条目（含 value:null 的「明确无市场数据」）；
        // 过期条目就地清除，避免缓存文件无限膨胀。按条目 ttl 判定（分层 TTL）。
        const ttl = (v && v.ttl) || PRICE_TTL_MS;
        if (v && v.ts && (now - v.ts) <= ttl) obj[k] = v;
        else priceMemo.delete(k);
      });
      sessionStorage.setItem(PRICE_CACHE_KEY, JSON.stringify(obj));
    } catch (e) { /* 忽略配额/隐私模式异常 */ }
  }
  /** 读缓存（带 TTL 判定）。返回 {found, value}：
   *  - 新格式 {value, ts}：未过期 → found:true；过期 → 就地删除、视为未命中；
   *  - 旧版无时间戳条目：无法判断抓取时间，一律视为过期重抓（价格实时浮动）。
   *  value 为 null 表示「市场明确无数据」的缓存结论（同样受 TTL 约束）。 */
  function readMemo(key) {
    const v = priceMemo.get(key);
    if (v === undefined) return { found: false, value: null };
    if (v && typeof v === 'object' && typeof v.ts === 'number') {
      // 按条目 ttl 判定；旧条目无 ttl 字段时回退到 5 分钟（向后兼容）。
      const ttl = v.ttl || PRICE_TTL_MS;
      if (Date.now() - v.ts > ttl) {
        priceMemo.delete(key);
        return { found: false, value: null };
      }
      return { found: true, value: v.value || null };
    }
    priceMemo.delete(key);
    return { found: false, value: null };
  }
  function writeMemo(key, value) {
    // 有价 → 5min 新鲜价；明确无价 → 30min（减少冷门物品重复抓取）。
    priceMemo.set(key, {
      value: value || null,
      ts: Date.now(),
      ttl: value ? PRICE_TTL_MS : NO_MARKET_TTL_MS,
    });
  }
  loadPriceCache();

  async function jsonFetch(url, options, attemptsLeft) {
    if (circuitOpen) {
      // __circuit 标记：熔断短路 ≠ Steam 的业务应答。lookup 据此不下「无市场价」
      // 结论（否则熔断后剩余物品会被误判并缓存成无市场价 —— 真实 bug）。
      return { success: false, __httpStatus: 0, __circuit: true,
               message: '连续错误过多，已熔断；刷新页面或稍后重试' };
    }
    const res = await fetch(url, Object.assign({ credentials: 'same-origin' }, options || {}));
    const status = Number(res.status) || 0;
    if (status >= 400) {
      if (CIRCUIT_STATUSES.includes(status)) {
        errorStreak++;
        if (errorStreak >= 5) circuitOpen = true;
      }
      // priceoverview 有速率限制，429 时按 Retry-After 退避重试（最多 3 次）
      if (status === 429 && (attemptsLeft == null ? 3 : attemptsLeft) > 0) {
        const left = attemptsLeft == null ? 3 : attemptsLeft;
        const ra = Number(res.headers && res.headers.get && res.headers.get('Retry-After')) || 2;
        await sleepInterruptible(Math.min(ra, 10) * 1000 + randInt(0, 300));
        if (abortRequested) return { success: false, __httpStatus: 429, message: '已中止' };
        return jsonFetch(url, options, left - 1);
      }
      let body = null;
      try { body = await res.json(); } catch (e) { /* 429/5xx 常返回 HTML */ }
      return Object.assign({ success: false, __httpStatus: status }, body || {});
    }
    let body = null;
    try { body = await res.json(); }
    catch (e) { return { success: false, __httpStatus: status, message: '响应不是 JSON' }; }
    // 只有真正拿到数据的响应才清零风控计数。orderbook/priceoverview 返回
    // HTTP 200 但 success:false（物品无市场价）属正常业务结果，不应清零，
    // 否则连续的 429 会被中间的「无价」响应重置，熔断永远不触发。
    if (body && body.success === true) errorStreak = 0;
    return body;
  }

  function parsePrice(str) {
    if (!str) return 0;
    // 注意：JPY/KRW/VND 等零小数货币不能 ×100（见 ZERO_DECIMAL_CODES）。
    // Steam 价格字符串按地区本地化：美国 $12.00、欧洲 12,00 €、俄区 1 234,56 ₽。
    // 判断小数分隔符：与另一分隔符共存时取靠右者；仅一种时看其后是否恰好 2 位。
    let s = String(str).replace(/[^\d.,\s]/g, '').replace(/\s/g, '');
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    let decSep = null;
    if (lastComma >= 0 && lastDot >= 0) decSep = lastComma > lastDot ? ',' : '.';
    else if (lastComma >= 0) decSep = (s.length - lastComma - 1 === 2) ? ',' : null;
    else if (lastDot >= 0) decSep = (s.length - lastDot - 1 === 2) ? '.' : null;
    if (decSep === ',') s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
    const val = parseFloat(s);
    return isNaN(val) ? 0 : Math.round(val * priceUnit); // 转最小单位
  }

  // 中止标志：由外壳设置 window.SteamSeller.stop() 中断正在进行的批量出售
  let abortRequested = false;

  const api = {
    meta: {
      version: '1.1.4',
      currency_code: currencyCode,
      currency_name: currencyName,
      price_unit: priceUnit,
      use_round: useRound,
      fee_percent: feePercent,
      publisher_fee: publisherDefault,
      min_fee: minFee,
    },

    status() {
      const sid = window.g_steamID;
      return Promise.resolve({
        logged_in: !!sid && sid !== '0',
        steamid: sid || null,
        sessionid: getSessionId() || null,
        circuit_open: circuitOpen,
        currency: currencyName,
        wallet: wallet,
        // 钱包余额（最小单位，已与 currency 一致）。字段缺失返回 null 而非 0，
        // 面板据此区分「余额 0」和「读不到余额」。
        balance: wallet.wallet_balance != null ? Number(wallet.wallet_balance) : null,
        account: getAccount(),
      });
    },

    /** 清理中止/熔断状态；面板开始新一轮操作时调用 */
    reset() {
      abortRequested = false; circuitOpen = false; errorStreak = 0;
      lastFetchAt.orderbook = 0; lastFetchAt.priceoverview = 0;
      // 清掉本轮可变状态，但恢复 SEE 风格 session 缓存：
      // 面板每次「抓库存」都会 reset，若直接清空 memo，刷新页面后的缓存就永远命中不到。
      priceMemo.clear();
      loadPriceCache();
    },

    /** 抓取库存中可售物品。Steam 大库存按 start_assetid 分页，此处自动翻页合并。 */
    async loadInventory(appid, contextid, onProgress, opts) {
      // opts.includeUnsellable=true 时保留不可售物品并标记 sellable/unsellable_reason，
      // 供面板做「可选隐藏」；默认仍只返回可售物品，保持既有调用与测试语义。
      const includeUnsellable = !!(opts && opts.includeUnsellable);
      const sid = window.g_steamID;
      if (!sid || sid === '0') throw new Error('未登录 Steam');
      const assets = [], descriptions = [];
      const seenPages = new Set();
      let start = null;
      // Steam 库存接口有反重放保护：同一 URL 短时间内被请求两次会返回
      // HTTP 500 {"success":false,"error":"The request is a duplicate and the action
      // has already occurred in the past, ignored this time (29)"}。
      // 库存页自身加载 + 面板自动抓取几乎同时发同一个 URL，极易撞车 —— 这是
      // 「打开库存页后网格为空」的真实根因。两处修复：
      //   1) 每次请求带随机 cache-buster，使插件 URL 与页面自身 URL 不同；
      //   2) 万一仍撞 duplicate，换 buster 退避重试（不累加风控熔断计数）。
      // 分页参数 start_assetid 保留在 & 之后，Steam 忽略未知 query，兼容既有 mock。
      const invFetch = async () => {
        const urlFor = () => {
          const buster = `x=1&_=${Date.now()}${randInt(0, 999999)}`;
          return `/inventory/${sid}/${appid}/${contextid}?${buster}` +
            (start ? `&start_assetid=${encodeURIComponent(start)}` : '');
        };
        for (let attempt = 0; attempt < 4; attempt++) {
          const data = await jsonFetch(urlFor());
          const dup = data && data.success === false &&
            /duplicate|ignored this time/i.test(String(data.error || data.message || ''));
          if (!dup) return data;
          if (abortRequested) return data;
          await sleepInterruptible(400 + attempt * 600 + randInt(0, 300));
        }
        return jsonFetch(urlFor());
      };
      for (let page = 0; page < 50 && !abortRequested && !circuitOpen; page++) {
        const data = await invFetch();
        if (!data || !data.success) throw new Error('库存接口返回失败: ' + JSON.stringify(data));
        (data.descriptions || []).forEach((d) => descriptions.push(d));
        (data.assets || []).forEach((a) => assets.push(a));
        if (onProgress) onProgress(assets.length);
        const more = !!(data.more || data.more_start);
        const next = String(data.last_assetid || (more && assets.length ? assets[assets.length - 1].assetid : '') || '');
        if (!more || !next || next === String(start) || seenPages.has(next)) break;
        seenPages.add(next);
        start = next;
        await sleepInterruptible(200);
      }
      const rgDesc = {};
      descriptions.forEach((d) => {
        rgDesc[d.classid + '_' + d.instanceid] = d;
      });
      const items = [];
      // 自动隐藏统计：被过滤掉的不可售物品按原因计数，挂在返回数组上供面板展示。
      // 数组元素仍是纯可售物品，原有调用方（预览/出售/测试）无需改动。
      const hiddenInfo = { total: assets.length, hidden: 0, reasons: {}, coolDownDays: 0 };
      assets.forEach((a) => {
        const desc = rgDesc[a.classid + '_' + a.instanceid] || {};
        // 令牌历史冷却天数仅作提示统计，独立于可售判定：restriction 不再导致隐藏。
        const days = Math.max(
          Number(desc.market_marketable_restriction || 0),
          Number(desc.market_tradable_restriction || 0));
        if (days > hiddenInfo.coolDownDays) hiddenInfo.coolDownDays = days;
        const reason = unsellableReason(desc);
        if (reason) {
          hiddenInfo.hidden++;
          hiddenInfo.reasons[reason] = (hiddenInfo.reasons[reason] || 0) + 1;
          if (!includeUnsellable) return;
        }
        const amount = parseInt(a.amount || 1);
        // 完整图标 URL（补 CDN 域名）+ 96px 缩略图（避免大图卡顿）
        const rawIcon = desc.icon_url || desc.icon_url_large || '';
        items.push({
          assetid: a.assetid,
          classid: a.classid,
          instanceid: a.instanceid,
          appid: String(a.appid),
          contextid: String(a.contextid),
          name: desc.market_hash_name || desc.name || '',
          amount: amount,
          market_fee: desc.market_fee != null ? Number(desc.market_fee) : null,
          // icon_url 已补全 CDN 域名（库存接口返回的是相对 token，直接用会 404）
          icon_url: fullIconUrl(rawIcon),
          icon_thumb: thumbUrl(rawIcon),
          // 物品分类：'case' = 武器箱/容器（面板可单独筛选），'other' = 其余
          category: itemCategory(desc, desc.market_hash_name || desc.name),
          // 磨损度「名称」（如 "略有磨损"/"崭新出厂"），从 tags 里取友好的中文/英文名
          wear: (function () {
            const tags = desc.tags || [];
            for (let i = 0; i < tags.length; i++) {
              const t = tags[i] || {};
              const cat = String(t.category || '').toLowerCase();
              if (cat === 'wearcategory' || cat.indexOf('exterior') !== -1 ||
                  String(t.name || '').indexOf('磨损') !== -1) {
                return t.name || t.localized_name || '';
              }
            }
            return '';
          })(),
          sellable: !reason,
          unsellable_reason: reason,
          lowest: null,
          buy_price: null,
        });
      });
      items.hidden = hiddenInfo;
      return items;
    },

    /** 抓取市场底价（最小单位，挂牌价），附加到 item.lowest。
     *  提速三板斧（v1.0.0）：
     *  1. 同名去重：堆叠库存里同种物品共享一次请求，结果写回整组；
     *  2. 会话缓存先行命中（带 5 分钟 TTL，过期自动重抓）：零请求、不占节流槽；
     *  3. 自适应节流：常规间隔 600ms，遇 429 自动加大间隔（上限 5s），成功后
     *     逐级回落 —— 平均比固定大间隔更快，又不容易触发限流。
     *  主端点 /market/orderbook（SEE 同款，整数最小单位），失败回退
     *  priceoverview。全局节流 + 熔断防风控。
     *  自动续抓（v1.0.1）：一轮没抓完（限流失败/熔断/剩余未取到）时，
     *  已抓价格已即时保存（sessionStorage），引擎自动冷却后续抓剩余物品，
     *  直到全部取到或续抓轮次用尽 —— 用户无需反复手动点「抓底价」。
     *  点「停止」随时中止续抓；opts.resumeDelays 可覆盖冷却间隔（测试用）。
     *  提速（v1.0.5）：① orderbook 权威应答「0 挂单」不再调 priceoverview 兜底；
     *  ② orderbook 连续成功时间隔 250→150ms 阶梯自适应，429 立即回滚；
     *  ③ opts.priority（组 key 数组）让可视/已选卡片先抓。onProgress 第三参
     *  返回刚完成的物品引用，面板可实时点亮卡片价格。 */
    async fetchPrices(items, concurrent, onProgress, opts) {
      concurrent = concurrent || 3;
      opts = opts || {};
      const total = items.length;
      // 每轮抓价都是用户主动发起的新一轮：重置风控计数与熔断，否则上一轮
      // 熔断后本函数的 worker 循环会立即退出，表现为「点了没反应/全无市场价」。
      errorStreak = 0; circuitOpen = false; abortRequested = false;
      // 新一轮重置各端点节流锚点（时间戳机制下即便不重置也会自然过期；
      // 显式归零让"用户重新点抓底价"总是从即时首发开始）。续抓轮在同一调用内不重置。
      lastFetchAt.orderbook = 0; lastFetchAt.priceoverview = 0;
      // 运行统计供面板如实播报：最终按组状态汇总（跨续抓轮去重，不重复计数）
      const run = { total, done: 0, priced: 0, no_market: 0, failed: 0,
                    circuit_open: false, aborted: false, rounds: 0 };

      // 按 appid|名称 去重分组：members 共享同一次查询结果
      const groups = [];
      const byKey = new Map();
      items.forEach((it) => {
        const key = String(it.appid) + '|' + it.name;
        let g = byKey.get(key);
        if (!g) { g = { key, ref: it, members: [], resolved: false, state: '' }; byKey.set(key, g); groups.push(g); }
        g.members.push(it);
      });
      let done = 0;

      // 把查询结果写回整组（result 为 null 表示无市场价，保持字段为空）
      function applyGroup(g, result) {
        if (!result) return;
        g.members.forEach((it) => {
          it.lowest = result.lowest;
          it.buy_price = result.buy_price || null;
          it.no_market = false;
        });
      }

      // 缓存命中（未过期）的组先同步落值，不进入待抓队列
      const todo = [];
      groups.forEach((g) => {
        const hit = readMemo(g.key);
        if (hit.found) {
          g.resolved = true;
          g.state = hit.value ? 'priced' : 'no_market';
          if (hit.value) applyGroup(g, hit.value);
          else g.members.forEach((it) => { it.no_market = true; });
          done += g.members.length;
        } else todo.push(g);
      });
      if (onProgress && done) onProgress(done, total, null);

      // 优先级调度（v1.0.5）：面板传入当前可视/已选卡片对应的组 key，
      // 这些组排到队列最前 —— 首屏几秒内出价，其余继续后台抓。
      if (Array.isArray(opts.priority) && opts.priority.length) {
        const prioIdx = new Map();
        opts.priority.forEach((k, i) => { if (!prioIdx.has(String(k))) prioIdx.set(String(k), i); });
        todo.sort((a, b) =>
          (prioIdx.has(a.key) ? prioIdx.get(a.key) : prioIdx.size + 1) -
          (prioIdx.has(b.key) ? prioIdx.get(b.key) : prioIdx.size + 1));
      }

      // 自适应节流（v1.0.4 竞态修复）：429 后加大间隔（上限 5s），成功后逐步回落。
      // 旧实现在 lookup 末尾用覆盖式赋值 `penalty = throttled ? +1500 : -200`，
      // 并发下有两个竞态：① 一个 worker 的成功(-200)会覆盖另一个刚检测到的 429(+1500)，
      // 退避被抹掉；② jsonFetch 内部 429 重试会 sleep 6~30s，这段时间 penalty 尚未抬升，
      // 其他 worker 仍按原间隔猛发请求，放大限流雪崩。
      // 修复：检测 429 的瞬间立即抬升（noteThrottled），回落改为「时间戳门控的渐进衰减」
      // ——抬升后 COOLDOWN 窗口内不允许回落，窗口过后每次成功只降一小步，避免抖动。
      let penalty = 0;
      let penaltyRaisedAt = 0;              // 最近一次抬升的时间戳
      const PENALTY_COOLDOWN_MS = 4000;     // 抬升后至少保持 4s 才允许回落
      function noteThrottled() {
        penalty = Math.min(penalty + 1500, 5000);
        penaltyRaisedAt = Date.now();
        // 限流即回滚提速：间隔立即回到保守档，连续成功计数清零。
        // 实测 429 的 jsonFetch 内部 Retry-After 等待（约 2s）会让 penalty 在冷却窗口内
        // 自然衰减，恢复阶段从 250ms 档重新爬坡即可，这里保持保守不再放宽。
        gap.orderbook = PRICE_GAP_MS.orderbook; obStreak = 0;
      }
      function noteSuccess(nowTs) {
        // 冷却窗口内不回落；窗口外每次成功只降 100ms（比旧的 -200 更平缓，抗抖动）
        if (nowTs - penaltyRaisedAt > PENALTY_COOLDOWN_MS && penalty > 0) {
          penalty = Math.max(0, penalty - 100);
        }
      }
      // 自适应加速（v1.0.5）：orderbook 连续成功时把间隔从 250ms 阶梯降到 150ms
      //（每 8 次成功降 25ms），任何 429 立即回滚 250ms + penalty。priceoverview
      // 是强限流端点（社区实测 ~20 次/分），保持 600ms 不参与提速。
      const gap = { orderbook: PRICE_GAP_MS.orderbook, priceoverview: PRICE_GAP_MS.priceoverview };
      const OB_GAP_FLOOR_MS = 150, OB_GAP_STEP_MS = 25, OB_GAP_RAMP_EVERY = 8;
      let obStreak = 0;
      function noteOrderbookOk() {
        obStreak++;
        if (obStreak % OB_GAP_RAMP_EVERY === 0) {
          gap.orderbook = Math.max(OB_GAP_FLOOR_MS, gap.orderbook - OB_GAP_STEP_MS);
        }
      }
      // 缓存脏标记：一个 lookup 写入价格后只标记，批量在每轮结束时落盘。
      // 旧实现每件物品都 savePriceCache()（全量 JSON.stringify + sessionStorage 写入），
      // N 件物品就是 N 次全量序列化 = O(n²)，大库存时主线程明显卡顿（诊断：400 件=400 次）。
      let cacheDirty = false;

      // 按端点原子占位节流：同步推进该端点的"下次可执行时间"，
      // 多 worker 各自拿到递增时间点，醒来后不扎堆。间隔按端点取值，
      // 并叠加当前 penalty（429 自适应退避）。返回可 await 的等待。
      function throttleSlot(endpoint) {
        const now = Date.now();
        const execAt = Math.max(now, lastFetchAt[endpoint]);
        lastFetchAt[endpoint] = execAt + gap[endpoint] + penalty;
        const wait = execAt - now;
        return wait > 0 ? sleepInterruptible(wait) : Promise.resolve();
      }

      // 取单个物品价格：优先 orderbook，回退 priceoverview。
      // 返回 { value: {lowest,buy}|null, definitive: bool }：
      //   definitive=true 表示市场明确返回「无挂单/无价格数据」（HTTP 200 的业务应答），
      //   可以安全缓存为 null 避免重试；请求失败（429 耗尽/4xx/网络错误/熔断短路）
      //   一律 definitive=false —— 失败结果绝不缓存，否则一次限流就把整批物品
      //   永久标记成「无市场价」（真实 bug：底价只抓到 27/139 后全部误判）。
      async function lookup(item) {
        let result = null, definitive = false, obDefinitive = false;
        // orderbook：/market/orderbook?q=Load&qp=["appid","name"] → 整数最小单位
        try {
          // 与 SEE getCurrentOrderBook 完全一致：qp = JSON.stringify([item.appid, market_name])
          // 内部 item.appid 统一存字符串，这里转回数字（SEE 直接用库存 JSON 的数字 appid）
          await throttleSlot('orderbook');
          if (abortRequested || circuitOpen) return { value: null, definitive: false };
          const appidForQp = Number(item.appid);
          const qp = JSON.stringify([isNaN(appidForQp) ? item.appid : appidForQp, item.name]);
          const d = await jsonFetch('/market/orderbook/?q=Load&qp=' + encodeURIComponent(qp));
          if (d && d.__httpStatus === 429) noteThrottled();
          // 提速连续成功只在「orderbook 真正有效应答」时累加（v1.1.4 bug 修复）：
          // 旧实现在 HTTP 层用 `!d || !d.__httpStatus` 判定，把 success:false 的限流软失败、
          // 熔断短路(__circuit/__httpStatus:0)、空响应都算成成功 —— 限流时反而加速，
          // 与注释「200 正常应答才计入」矛盾，越撞限流越快。改为在下方业务解析
          // 确认有效应答（d.success 且 node 存在且内层 success!==false）后才 noteOrderbookOk。
          // SEE buildOrderBook 读的是 response.data.data（jQuery /ajax 对 orderbook
          // 会再包一层），但不同 Steam 端点版本也可能只有一层 data —— 两种都支持，
          // 之前的 bug 就是只读了一层导致主路径永远失败、静默回退 priceoverview。
          const node = d && d.data && d.data.data ? d.data.data : (d && d.data);
          // SEE buildOrderBook 同时校验内层 success；内层明示失败时不当作有效底价。
          if (d && d.success && node && node.success !== false) {
            noteOrderbookOk(); // 仅有效业务应答计入提速阶梯
            const low = parseInt(node.amtMinSellOrder != null ? node.amtMinSellOrder
              : node.lowest_sell_order, 10);
            if (!isNaN(low) && low > 0) {
              const buy = parseInt(node.amtMaxBuyOrder != null ? node.amtMaxBuyOrder
                : node.highest_buy_order, 10);
              result = { lowest: low, buy_price: !isNaN(buy) && buy > 0 ? buy : 0 };
            } else {
              // 200 且 success 且内层 success：在售挂单为 0。这是权威应答
              //（priceoverview 的 lowest_price 与 orderbook 出自同一挂单数据），
              // v1.0.5 起不再调 priceoverview 兜底 —— 徽章/纪念品等大量无挂单物品
              // 各省一次请求，无挂单多的库存整体提速接近一半。
              definitive = true; obDefinitive = true;
            }
          }
          // 注意：orderbook 顶层 success:false 不算「明确无数据」——限流时 Steam
          // 也可能返回这种软失败，交由 priceoverview 兜底决定。
        } catch (e) { /* 回退 priceoverview */ }

        // priceoverview 兜底：仅在 orderbook 未给出权威结论（软失败/请求错误）时走。
        // 它的 200 应答是权威判定，但只要 priceoverview 本身失败（429/4xx/网络错误），
        // 就不能下「无市场价」结论。
        if (!result && !obDefinitive) {
          try {
            await throttleSlot('priceoverview');
            if (abortRequested || circuitOpen) return { value: null, definitive: false };
            const url = `/market/priceoverview/?appid=${item.appid}&currency=${currencyCode}&market_hash_name=${encodeURIComponent(item.name)}`;
            const d = await jsonFetch(url);
            if (d && d.__httpStatus === 429) noteThrottled();
            if (d && d.success) {
              const low = parsePrice(d.lowest_price);
              if (low > 0) {
                result = {
                  lowest: low,
                  buy_price: parsePrice(d.median_sale_price || d.highest_buy_order),
                };
              } else {
                definitive = true; // success:true 但无最低价：明确无在售数据
              }
            } else if (d && d.success === false && !d.__httpStatus && !d.__circuit) {
              definitive = true; // HTTP 200 + success:false：Steam 明确说该物品无市场记录
            } else {
              definitive = false; // priceoverview 自身失败（429/4xx/熔断短路）：不下结论
            }
          } catch (e) {
            definitive = false; // 网络错误：不下结论，绝不缓存
          }
        }
        // 成功回落走门控衰减：只在距上次 429 超过冷却窗口后小幅降，且不再覆盖式赋值，
        // 避免并发 worker 之间互相抹掉对方的退避状态。
        if (result) noteSuccess(Date.now());
        return { value: result, definitive: definitive && !result };
      }

      // 跑一轮待抓队列。每件物品解析为三种终态之一：
      //   priced（有价）/ no_market（市场明确无数据）→ resolved；
      //   请求失败 → 保持未解析，等下一轮续抓（绝不缓存失败结果）。
      async function runRound(list) {
        let idx = 0;
        async function worker() {
          while (idx < list.length && !abortRequested && !circuitOpen) {
            // 节流已下沉到 lookup() 内按端点分别占位（见 throttleSlot）。
            // 缓存命中的组在下方命中后直接跳过 lookup，不再占用任何节流槽。
            const g = list[idx++];
            // 双保险：其他 worker 可能已抓到同名组；readMemo 带 TTL 判定
            const hit = readMemo(g.key);
            let value, definitive;
            if (hit.found) {
              value = hit.value;
              definitive = value ? false : true; // 缓存的 null=明确无数据
            } else {
              const r = await lookup(g.ref);
              value = r.value;
              definitive = r.definitive;
              if (value) {
                writeMemo(g.key, value);          // 真实价格入缓存（带时间戳）
                cacheDirty = true;
              } else if (definitive && !abortRequested && !circuitOpen) {
                writeMemo(g.key, null);           // 市场明确无数据才缓存 null
                cacheDirty = true;
              }
              // 请求失败（限流/网络错误）绝不缓存：下一轮续抓自动重试这些物品。
              // 落盘改为脏标记 + 每轮结束批量写入（见 runRound 末尾），不再逐件全量序列化。
            }
            if (value) {
              applyGroup(g, value);
              g.resolved = true; g.state = 'priced';
            } else if (definitive) {
              // 标记「市场明确无挂单」：面板据此区分真无价与抓取失败
              g.members.forEach((it) => { it.no_market = true; });
              g.resolved = true; g.state = 'no_market';
            }
            if (g.resolved) {
              done += g.members.length;
              if (onProgress) onProgress(done, total, g.ref);
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(concurrent, list.length) }, worker));
        // 每轮结束统一落盘一次：无论本轮抓了 1 件还是 200 件都只序列化一次，
        // 把缓存写入从 O(n²) 降到 O(轮数)。中止时也保存已抓到的价格供下次续抓命中。
        if (cacheDirty) { savePriceCache(); cacheDirty = false; }
      }

      // 主循环：首轮 + 自动续抓轮。失败/熔断后冷却再续抓剩余未取到的物品；
      // 点「停止」立即退出，不再续抓。
      // 冷却序列从 15/25/40/60s（累计 140s）收紧为 8/12/16/24s（累计 60s）：
      // 仍在 429 退避与熔断自保的保护下给 Steam 恢复窗口，但用户等到补齐的
      // 最坏时间缩短一半以上。限流本身由 penalty（最高 5s）+ 逐端点间隔兜底。
      const resumeDelays = (Array.isArray(opts.resumeDelays) && opts.resumeDelays.length)
        ? opts.resumeDelays.map(Number) : [8000, 12000, 16000, 24000];
      let pending = todo;
      while (pending.length && !abortRequested) {
        if (run.rounds >= 1) {
          const delay = resumeDelays[run.rounds - 1];
          if (delay == null) break; // 续抓轮次用尽：剩余件保持未取到，等待用户再点
          errorStreak = 0; circuitOpen = false; // 续抓轮重置风控与熔断
          if (onProgress) onProgress(done, total, null);
          await sleepInterruptible(delay);
          if (abortRequested) break;
        }
        run.rounds++;
        await runRound(pending);
        pending = todo.filter((g) => !g.resolved);
      }

      run.circuit_open = circuitOpen;
      run.aborted = abortRequested;
      // 最终统计按组状态汇总：续抓轮里先失败后成功的组只计成功，不重复计数
      groups.forEach((g) => {
        const n = g.members.length;
        if (g.state === 'priced') run.priced += n;
        else if (g.state === 'no_market') run.no_market += n;
        else run.failed += n;
      });
      run.done = run.priced + run.no_market + run.failed;
      api.lastPriceRun = run;
      return items;
    },

    /** 计算定价方案（不提交）。opts: {priceMode, undercut, fixedPrice, minReceived}
     *  返回 [{...item, ok, received, listing, error}]，供预览与 sell 共用定价逻辑。 */
    plan(items, opts) {
      opts = opts || {};
      const undercut = Math.max(0, Number(opts.undercut) || 0);
      const minReceived = Math.max(0, Number(opts.minReceived) || 0);
      return items.map((item) => {
        const out = { name: item.name, assetid: item.assetid, amount: item.amount,
                      appid: item.appid, contextid: item.contextid, market_fee: item.market_fee,
                      lowest: item.lowest, ok: false, received: 0, listing: 0, error: '' };
        let received;
        if (opts.priceMode === 'fixed') {
          received = Math.round(Number(opts.fixedPrice) || 0);
        } else {
          if (!item.lowest) { out.error = '无市场底价'; return out; }
          // lowest 是买家挂牌价 -> 反推到手价，再减 undercut(最小单位)
          received = receivedFromListing(item.lowest, item.market_fee) - undercut;
        }
        if (!received || received < 1) { out.error = '价格低于最低可上架额'; return out; }
        if (minReceived && received < minReceived) { out.error = '低于设定的最低到手价'; return out; }
        // sellitem.price 是「卖家到手价」(before fees)，Steam 自动加手续费。
        // listing(买家价)仅用于展示，不提交。
        const listing = listingFromReceived(received, item.market_fee).price;
        if (listing < minFee * 2) { out.error = '挂牌价低于钱包最低价'; return out; }
        out.ok = true; out.received = received; out.listing = listing;
        return out;
      });
    },

    /** 请求中止当前批量出售 */
    stop() { abortRequested = true; },

    /** 批量上架。opts: {priceMode:'undercut'|'fixed', undercut:分, fixedPrice:分,
     *  minReceived:分, delayMin, delayMax, retryWaitMin, retryWaitMax, maxRetries, onProgress } */
    async sell(items, opts) {
      opts = opts || {};
      abortRequested = false;
      const delayMin = opts.delayMin != null ? opts.delayMin : 1200;
      const delayMax = opts.delayMax != null ? opts.delayMax : 1800;
      const retryMin = opts.retryWaitMin != null ? opts.retryWaitMin : 30000;
      const retryMax = opts.retryWaitMax != null ? opts.retryWaitMax : 45000;
      const maxRetries = opts.maxRetries != null ? opts.maxRetries : 3;
      const report = { total: items.length, success: 0, failed: 0, skipped: 0, aborted: false, results: [] };
      const sessionid = getSessionId();
      // 没有 sessionid 时绝不以空值提交（会被 Steam 判为异常请求/风控）
      if (!sessionid) {
        items.forEach((it) => report.results.push({ name: it.name, assetid: it.assetid,
          ok: false, error: '缺少 sessionid：请刷新 Steam 页面并确认已登录' }));
        report.failed = items.length;
        report.aborted = true;
        return report;
      }
      const plans = this.plan(items, opts); // 复用同一定价逻辑
      let stopHit = false;

      for (let i = 0; i < items.length; i++) {
        if (abortRequested || circuitOpen) { stopHit = true; break; }
        const item = items[i];
        const p = plans[i];
        const base = { name: item.name, assetid: item.assetid, amount: item.amount };
        if (!p.ok) {
          report.skipped++;
          report.results.push(Object.assign({}, base, { ok: false, skipped: true, error: p.error }));
          continue;
        }
        const received = p.received;
        const listing = p.listing;

        // 提交（带有限重试）—— 提交的是到手价 received，不是 listing
        let attempt = 0, ok = false, message = '', isFatal = false, abortInRetry = false;
        while (attempt <= maxRetries) {
          // 每轮重试前都检查中止标志，避免 stop() 后再次提交
          if (abortRequested) { abortInRetry = true; break; }
          try {
            const body = new URLSearchParams({
              sessionid: sessionid,
              appid: item.appid,
              contextid: item.contextid,
              assetid: item.assetid,
              amount: String(item.amount),
              price: String(received),
            });
            const d = await jsonFetch('/market/sellitem/', { method: 'POST', body: body });
            ok = !!(d && d.success);
            message = (d && d.message) || '';
            if (ok) break;
            const low = message.toLowerCase();
            if (FATAL_MARKERS.some((m) => low.includes(m))) { isFatal = true; break; }
            if (RETRY_MESSAGES.some((m) => message.startsWith(m)) && attempt < maxRetries) {
              attempt++;
              await sleepInterruptible(randInt(retryMin, retryMax));
              // 可中断睡眠返回后必须复查：stop() 可能已在睡眠中置位
              if (abortRequested) { abortInRetry = true; break; }
              continue;
            }
            break;
          } catch (e) {
            message = String(e && e.message || e);
            if (attempt < maxRetries) {
              attempt++;
              await sleepInterruptible(randInt(retryMin, retryMax));
              if (abortRequested) { abortInRetry = true; break; }
              continue;
            }
            break;
          }
        }

        // 计数守恒：成功计 success；其余（普通失败 / 致命错误 / 重试中止）统一计 failed
        // 剩余未处理项在下方统一计 skipped，确保 success+failed+skipped === total
        if (ok) report.success++; else report.failed++;
        const rec = Object.assign({}, base, {
          ok: ok, received: received, listing: listing,
          error: ok ? '' : (isFatal ? '致命错误(会话/限制): ' : (abortInRetry ? '已中止，未继续重试: ' : '')) + message,
        });
        report.results.push(rec);
        if (opts.onProgress) opts.onProgress(i + 1, items.length, rec);
        if (isFatal) { stopHit = true; break; } // 致命错误立即中止，剩余项统一计 skipped
        if (abortRequested) { stopHit = true; break; }
        // 物品间延迟同样用可中断睡眠：点停止后最多 200ms 响应，而非等满 delayMax
        if (i < items.length - 1) await sleepInterruptible(randInt(delayMin, delayMax));
      }
      if (stopHit) {
        const processed = report.results.length;
        for (let i = processed; i < items.length; i++) {
          report.skipped++;
          report.results.push({ name: items[i].name, assetid: items[i].assetid,
                                ok: false, skipped: true, error: '已中止，未提交' });
        }
      }
      report.aborted = stopHit;
      return report;
    },

    cancel(listingId) {
      const body = new URLSearchParams({ sessionid: getSessionId() });
      return jsonFetch(`/market/removelisting/${listingId}`, { method: 'POST', body: body });
    },
  };

  window.SteamSeller = api;
})();
