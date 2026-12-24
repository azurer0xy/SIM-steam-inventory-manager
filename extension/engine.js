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
  // 使用「逗号」作为小数分隔符的币种（欧区/乌克兰/俄罗斯等）。这类币种在
  // 历史价格里可能出现 3 位小数（如 UAH 的 "2,167₴" = 2.167 格里夫纳），
  // 不能把 after===3 的逗号误判为千分位（会把价格放大 1000 倍）。
  const COMMA_DECIMAL_CODES = [3, 5, 6, 7, 9, 12, 13, 18, 32]; // EUR RUB PLN BRL NOK RON TRY UAH KZT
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

  // 物品标签元数据（v1.5.3）：给筛选条提供与游戏/库存相关的中性字段，
  // 不再把非 CS2 物品也硬塞进「武器箱」筛选。
  // 返回 type_key/type_name、rarity_key/rarity_name（品质/稀有度）、foil。
  function tagDisplayName(t) {
    return String((t && (t.localized_tag_name || t.name || t.localized_name || t.tag)) || '').trim();
  }
  function tagInternalKey(t, fallback) {
    const k = String((t && t.internal_name) || fallback || '').trim().toLowerCase();
    return k || String(fallback || '').trim().toLowerCase();
  }
  function itemMeta(desc, name) {
    const out = { category: itemCategory(desc, name), type_key: '', type_name: '',
      rarity_key: '', rarity_name: '', foil: false };
    const tags = (desc && desc.tags) || [];
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i] || {};
      const catRaw = String(t.category || t.localized_category_name || '').trim();
      const cat = (catRaw + ' ' + String(t.localized_category_name || '')).toLowerCase();
      const iname = String(t.internal_name || '').toLowerCase();
      const nm = tagDisplayName(t);
      const key = tagInternalKey(t, nm);
      if (!out.type_key && (cat.indexOf('type') !== -1 || cat.indexOf('类型') !== -1) &&
          cat.indexOf('border') === -1 && cat.indexOf('边框') === -1) {
        out.type_key = key; out.type_name = nm || key;
      }
      if (!out.rarity_key && (cat.indexOf('rarity') !== -1 || cat.indexOf('稀有') !== -1 ||
          cat.indexOf('quality') !== -1 || cat.indexOf('品质') !== -1)) {
        out.rarity_key = key; out.rarity_name = nm || key;
      }
      // 只认「闪卡」标签（card_border_foil / 闪亮 / Foil），普通卡边框不算闪卡
      if (iname.indexOf('foil') !== -1 || /foil|闪亮|闪卡/i.test(nm)) out.foil = true;
    }
    if (/\bfoil\b|\(foil\)|闪卡|闪亮/i.test(String(name || ''))) out.foil = true;
    return out;
  }

  /** 判定 Steam description 当前是否可上架市场。
   *  返回空串表示可售，否则返回中文原因。字段缺失（mock/老接口）按可售处理，
   *  只有明确为 0 / 正数限制才判为不可售，避免误杀正常物品。 */
  function unsellableReason(desc) {
    if (!desc) return '物品信息缺失';
    // 只把明确标记为 0/false 的字段判为不可售；字段缺失按可售处理（兼容老接口/mock），
    // 避免注释声明「缺失按可售」但实际被 `!== 1` 误杀。
    if (desc.marketable === 0 || desc.marketable === '0' || desc.marketable === false) return '不可市场出售';
    if (desc.tradable === 0 || desc.tradable === '0' || desc.tradable === false) return '不可交易';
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
  // v1.3：429 即时退避钩子。jsonFetch 检测到 429 的瞬间（而不是等内部重试耗尽后
  // lookup 才处理）通知当前抓价轮抬高 penalty，让其他并发 worker 在 Retry-After
  // 等待期间同步减速，避免一个 worker 被限流时其余 worker 仍按原间隔猛发请求。
  // 仅 fetchPrices 运行期间非空；loadInventory / sell 不参与价格节流。
  let onRateLimited = null;
  // 可选中止搜索请求：所有物品已由 orderbook 解决或用户停止时立即取消在途搜索
  let activeSearchAbort = null;
  // v1.3.1：可中止当前抓价轮的所有在途市场请求（用户停止/其他标签页抢占时立即收口，不再等 15s 超时）
  let activePriceAbort = null;
  // 分端点节流（v1.0.2 提速）：Steam 两个市场端点的限流强度不同——
  //   /market/orderbook  主路径，返回整数最小单位，限流宽松（SEE 同款），间隔 250ms；
  //   /market/priceoverview 回退路径，本地化字符串、限流严格，保留 600ms。
  // 旧实现用单一 600ms 全局节流器串行化所有请求，即使主路径是极快的 orderbook、
  // 即使并发 3，也被压成固定 600ms/请求（诊断：60 件=36.6s）。分端点后主路径
  // 提速约 2.4×，同时回退路径维持原节流强度与风控保护。
  // 429 自适应退避（penalty，见 fetchPrices）在两者之上统一叠加。
  // v1.4：orderbook 基础间隔 250→200ms，连续有效成功可降到 100ms；遇到 429 立即回滚 200ms。
  // v1.9：新增 search 端点用于批量扫描热门列表；orderbook 仍是逐件主路径。
  const PRICE_GAP_MS = { search: 800, orderbook: 150, priceoverview: 600 };
  // 每端点独立的"上次请求开始时刻"，保证同一端点相邻请求间隔稳定、不扎堆。
  const lastFetchAt = { search: 0, orderbook: 0, priceoverview: 0 };
  // v1.4：429 的 Retry-After 冷却窗口（按端点），冷却期间该端点所有 worker 的槽位自动顺延，
  // 不需要 worker 各自 sleep 阻塞。
  const endpointBlockedUntil = { search: 0, orderbook: 0, priceoverview: 0 };
  // 搜索扫描低产冷却：同一分类扫完仍剩多数物品没命中时，短时间内不再重复扫，
  // 避免自动续抓/补抓每次都从第 1 页重新浪费 request 与节流等待。
  const SEARCH_POOR_COOLDOWN_MS = 60 * 1000;
  const searchPoorUntil = new Map();
  // v1.4：熔断只针对 400/401/403（会话失效/无权限等错误）；429 是限流，单独走
  // 「退避 + 队尾重试」，不再把 429 当成熔断错误（旧版一次 lookup 内 4 次 429 就
  // 打满 5 次错误触发熔断，导致整批提前终止、绝大多数物品抓不到价）。
  const CIRCUIT_STATUSES = [400, 401, 403];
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
      return { found: true, value: v.value || null, ts: v.ts, ttl: ttl };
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

  async function jsonFetch(url, options, endpoint) {
    if (circuitOpen) {
      // __circuit 标记：熔断短路 ≠ Steam 的业务应答。lookup 据此不下「无市场价」
      // 结论（否则熔断后剩余物品会被误判并缓存成无市场价 —— 真实 bug）。
      return { success: false, __httpStatus: 0, __circuit: true,
               message: '连续错误过多，已熔断；刷新页面或稍后重试' };
    }
    // 15s 请求超时：避免异常网络/挂起请求让整个抓价流程永远停在 0 进度
    let abortCtl = null, timeoutTimer = null, timedOut = false;
    const extSignal = options && options.signal;
    if (typeof AbortController !== 'undefined') {
      abortCtl = new AbortController();
      const sigs = [];
      if (extSignal) sigs.push(extSignal);
      if (activePriceAbort && activePriceAbort.signal) sigs.push(activePriceAbort.signal);
      for (const sig of sigs) {
        if (sig.aborted) { try { abortCtl.abort(); } catch (e) {} break; }
        try { sig.addEventListener('abort', () => { try { abortCtl.abort(); } catch (e) {} }, { once: true }); } catch (e) {}
      }
      timeoutTimer = setTimeout(() => { timedOut = true; try { abortCtl.abort(); } catch (e) {} }, 15000);
    }
    const fetchOpts = Object.assign({ credentials: 'same-origin' }, options || {});
    if (abortCtl) fetchOpts.signal = abortCtl.signal;
    let res;
    try {
      res = await fetch(url, fetchOpts);
    } catch (e) {
      if (abortCtl && abortCtl.signal.aborted) {
        return { success: false, __httpStatus: 0, __aborted: !timedOut, __timeout: timedOut,
                 message: timedOut ? '请求超时（15s）' : '请求已取消' };
      }
      throw e;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
    const status = Number(res.status) || 0;
    // v1.4：429（限流）单独处理：
    //   1) 不计入 CIRCUIT_STATUSES，不触发熔断；
    //   2) 不在 jsonFetch 内递归 sleep 重试（旧版会占住一个 worker 最多 3×10s，
    //      期间其余请求继续按旧间隔发出），而是立刻把「限流」交还 lookup；
    //   3) 瞬间通过 onRateLimited 抬高 penalty + 设置端点 Retry-After 冷却窗，
    //      该端点后续槽位在 throttleSlot 里统一顺延；
    //   4) lookup 把物品放到当前轮队尾重试，worker 立即去处理别的物品 ——
    //      抓取速度不再被单个 429 拖死，也不会因 429 触发熔断而整批中断。
    if (status === 429) {
      const raRaw = Number(res.headers && res.headers.get && res.headers.get('Retry-After'));
      const raMs = (isFinite(raRaw) && raRaw > 0 ? Math.min(raRaw, 10) : 2) * 1000;
      if (onRateLimited) onRateLimited(endpoint, raMs);
      return { success: false, __httpStatus: 429, __rateLimited: true,
               __retryAfterMs: raMs, message: '触发限流（429）' };
    }
    if (status >= 400) {
      // 搜索扫描只是可选提速路径：它的 4xx 不得计入全局熔断，拖垮 orderbook 主链路
      if (CIRCUIT_STATUSES.includes(status) && endpoint !== 'search') {
        errorStreak++;
        if (errorStreak >= 5) circuitOpen = true;
      }
      let body = null;
      try { body = await res.json(); } catch (e) { /* 429/5xx 常返回 HTML */ }
      // 框架字段必须最后写入：恶意/异常响应体即使带 success:true 或 __httpStatus:200
      // 也不能把 HTTP 4xx 伪装成成功（旧顺序会被 body 覆盖）。
      return Object.assign({}, body || {}, { success: false, __httpStatus: status });
    }
    let body = null;
    try { body = await res.json(); }
    catch (e) { return { success: false, __httpStatus: status, message: '响应不是 JSON' }; }
    // 只有真正拿到数据的响应才清零风控计数。orderbook/priceoverview 返回
    // HTTP 200 但 success:false（物品无市场价）属正常业务结果，不应清零，
    // 否则连续的 403 会被中间的「无价」响应重置，熔断永远不触发。
    if (body && body.success === true) errorStreak = 0;
    return body;
  }

  function parsePrice(str) {
    if (!str) return 0;
    // 注意：JPY/KRW/VND 等零小数货币不能 ×100（见 ZERO_DECIMAL_CODES）。
    // Steam 价格字符串按地区本地化：美国 $12.00、欧洲 12,00 €、俄区 1 234,56 ₽。
    // 判断小数分隔符：与另一分隔符共存时取靠右者；仅一种时按币种习惯判断：
    // - 逗号小数币种（如 UAH）：单个逗号一律视为小数（兼容 "2,167₴" 这种 3 位小数），
    //   点号仅当恰好 3 位时按千分位（如 "1.234" → 1234）；
    // - 点号小数币种（如 USD）：逗号仅在恰好 3 位时按千分位（$1,234），
    //   点号按小数（兼容 "1.234" 这种 3 位小数，不再一律当成 1234）。
    // - 零小数币种：所有分隔符都是千分位。
    const rawStr = String(str);
    let s = rawStr.replace(/[^\d.,\s]/g, '').replace(/\s/g, '');
    const commaCount = (s.match(/,/g) || []).length;
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    const commaDec = COMMA_DECIMAL_CODES.includes(currencyCode);
    // 价格串里若明确带点号小数币种符号（如测试里的 ￥1,234），逗号仍按千分位处理；
    // UAH/EUR 等真实价格串带 ₴/€/₽ 等符号，3 位小数逗号按小数解析。
    const dotSymbol = /[$¥￥£₩]/.test(rawStr);
    let decSep = null;
    if (lastComma >= 0 && lastDot >= 0) decSep = lastComma > lastDot ? ',' : '.';
    else if (lastComma >= 0) {
      const after = s.length - lastComma - 1;
      if (priceUnit === 1) decSep = null;
      else if (commaDec && !dotSymbol) decSep = commaCount === 1 ? ',' : null;
      else decSep = after === 3 ? null : ',';
    } else if (lastDot >= 0) {
      const after = s.length - lastDot - 1;
      if (priceUnit === 1) decSep = null;
      else if (commaDec && after === 3) decSep = null; // 欧区/乌区点号千分位：1.234 = 1234
      else decSep = '.';
    }
    if (decSep === ',') s = s.replace(/\./g, '').replace(/,/g, '.');
    else if (decSep === '.') s = s.replace(/,/g, '');
    else s = s.replace(/[.,]/g, ''); // 无小数分隔符：点/逗号全是千分位（如欧区 "1.234"）
    const val = parseFloat(s);
    return isNaN(val) ? 0 : Math.round(val * priceUnit); // 转最小单位
  }

  // ===== v1.9：批量搜索扫描（只提速，不取代 orderbook/priceoverview 兜底）=====
  const SEARCH_PAGE_SIZE = 100;
  function decodeHtmlEntities(str) {
    const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    return String(str == null ? '' : str)
      .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
        try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return m; }
      })
      .replace(/&#(\d+);/g, (m, d) => {
        try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return m; }
      })
      .replace(/&([a-z]+);/gi, (m, n) => {
        const k = String(n).toLowerCase();
        return NAMED[k] != null ? NAMED[k] : m;
      });
  }
  function safeDecodeUriPart(str) {
    try { return decodeURIComponent(String(str).replace(/\+/g, ' ')); }
    catch (e) { return String(str); }
  }
  // 仅用于搜索结果名称匹配兜底（NFC / 空白 / 大小写差异）；真正行情仍以原名为准。
  function normMarketName(str) {
    let t = String(str == null ? '' : str);
    try { if (t.normalize) t = t.normalize('NFC'); } catch (e) { /* ignore */ }
    return t.replace(/\s+/g, ' ').trim().toLowerCase();
  }
  // 搜索结果优先读结构化 results[]；旧响应/降级时才解析 results_html。
  function parseSearchHtml(html) {
    const rows = [];
    if (!html) return rows;
    if (typeof DOMParser !== 'undefined') {
      try {
        const doc = new DOMParser().parseFromString(String(html), 'text/html');
        const links = doc.querySelectorAll('a.market_listing_row_link');
        for (let i = 0; i < links.length; i++) {
          const a = links[i];
          let hash = a.getAttribute('data-hash-name') || '';
          if (!hash) {
            const id = a.getAttribute('id') || '';
            const mi = /^resultlink_[^_]+_(.+)$/.exec(id);
            if (mi) hash = safeDecodeUriPart(mi[1]);
          }
          if (!hash) {
            const href = a.getAttribute('href') || '';
            const mh = /\/market\/listings\/[^/]+\/([^/?#]+)/.exec(href);
            if (mh) hash = safeDecodeUriPart(mh[1]);
          }
          if (!hash) continue;
          const feeEl = a.querySelector('.market_listing_price_with_fee') ||
                        a.querySelector('.market_listing_their_price .market_listing_price') ||
                        a.querySelector('.market_listing_price');
          const priceText = feeEl ? String(feeEl.textContent || '').trim() : '';
          rows.push({ hash_name: decodeHtmlEntities(hash), sell_price: parsePrice(priceText) });
        }
        if (rows.length) return rows;
      } catch (e) { /* 回退正则 */ }
    }
    const blocks = String(html).split(/<a\b(?=[^>]*class="[^"]*market_listing_row_link)/i).slice(1);
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i].split(/<\/a>/i)[0] || blocks[i];
      const headEnd = block.indexOf('>');
      const attrStr = headEnd > 0 ? block.slice(0, headEnd) : block.slice(0, 600);
      let hash = '';
      const m1 = /data-hash-name="([^"]*)"/i.exec(attrStr);
      if (m1) hash = m1[1];
      if (!hash) {
        const m2 = /id="resultlink_[^_]+_([^"]+)"/i.exec(attrStr);
        if (m2) hash = safeDecodeUriPart(m2[1]);
      }
      if (!hash) {
        const m3 = /href="[^"]*\/market\/listings\/[^/]+\/([^"?#]+)/i.exec(attrStr);
        if (m3) hash = safeDecodeUriPart(m3[1]);
      }
      if (!hash) continue;
      const pm = /class="[^"]*market_listing_price_with_fee[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block) ||
                 /class="[^"]*market_listing_price[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
      const priceText = pm ? decodeHtmlEntities(pm[1].replace(/<[^>]*>/g, '')).trim() : '';
      rows.push({ hash_name: decodeHtmlEntities(hash), sell_price: parsePrice(priceText) });
    }
    return rows;
  }
  // 统一成 { total_count, start, pagesize, rows:[{hash_name, sell_price}] }；
  // 返回 null 表示搜索端点不可用/结构异常 —— 只关闭搜索扫描并回退 orderbook，不判登录失效。
  function parseSearchBody(body) {
    if (!body || typeof body !== 'object') return null;
    if (!(body.success === true || body.success === 1)) return null;
    const out = {
      total_count: Math.max(0, parseInt(body.total_count, 10) || 0),
      start: Math.max(0, parseInt(body.start, 10) || 0),
      pagesize: Math.max(0, parseInt(body.pagesize, 10) || 0),
      rows: [],
    };
    if (Array.isArray(body.results)) {
      for (let i = 0; i < body.results.length; i++) {
        const r = body.results[i] || {};
        const hash = String(r.hash_name || r.name || '');
        if (!hash) continue;
        let price = Number(r.sell_price);
        price = isFinite(price) && price > 0 ? Math.round(price) : 0;
        if (!price && r.sell_price_text) price = parsePrice(r.sell_price_text);
        out.rows.push({ hash_name: hash, sell_price: price });
      }
      return out;
    }
    if (typeof body.results_html === 'string') {
      out.rows = parseSearchHtml(body.results_html);
      return out;
    }
    if (out.total_count === 0) return out;
    return null;
  }

  // 中止标志：由外壳设置 window.SteamSeller.stop() 中断正在进行的批量出售
  let abortRequested = false;

  function buildPlan(items, opts) {
    opts = opts || {};
    const undercut = Math.max(0, Number(opts.undercut) || 0);
    const minReceived = Math.max(0, Number(opts.minReceived) || 0);
    const overrides = (opts.overrides && typeof opts.overrides === 'object') ? opts.overrides : {};
    const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const list = Array.isArray(items) ? items : [];
    return list.map((item) => {
      const out = { name: item.name, assetid: item.assetid, amount: item.amount,
                    appid: item.appid, contextid: item.contextid, market_fee: item.market_fee,
                    lowest: item.lowest, ok: false, received: 0, listing: 0,
                    overridden: false, error: '' };
      // 直调引擎 API 时也不能把不可售物品/缺 assetid 的物品提交上架
      if (item.sellable === false) {
        out.error = item.unsellable_reason || '不可市场出售';
        return out;
      }
      if (item.assetid == null || item.assetid === '' ||
          item.appid == null || item.appid === '' || item.contextid == null || item.contextid === '') {
        out.error = '物品信息缺失';
        return out;
      }
      let received;
      const ovKey = item.assetid == null ? null : String(item.assetid);
      if (ovKey != null && hasOwn(overrides, ovKey)) {
        // 单独改价：用户输入的是「买家挂牌价」，按同一手续费模型反推卖家到手价
        const ovListing = Number(overrides[ovKey]);
        if (!isFinite(ovListing) || ovListing < 1 || Math.floor(ovListing) !== ovListing) {
          out.error = '售价无效';
          return out;
        }
        out.overridden = true;
        received = receivedFromListing(ovListing, item.market_fee);
      } else if (opts.priceMode === 'fixed') {
        received = Math.round(Number(opts.fixedPrice) || 0);
      } else {
        if (!item.lowest) { out.error = '无市场底价'; return out; }
        // v1.5：压价直接作用于买家挂牌价（lowest - undercut），再按手续费反推到手价。
        // 旧实现从到手价里减 undercut，因手续费取整，展示价可能少降/不降（压 ¥0.05 实际只降 ¥0.03）。
        const targetListing = item.lowest - undercut;
        if (targetListing < 1) { out.error = '价格低于最低可上架额'; return out; }
        received = receivedFromListing(targetListing, item.market_fee);
      }
      if (!received || received < 1) { out.error = '价格低于最低可上架额'; return out; }
      if (minReceived && received < minReceived) { out.error = '低于设定的最低到手价'; return out; }
      // sellitem.price 是「卖家到手价」(before fees)，Steam 自动加手续费。
      // listing(买家价)仅用于展示，不提交。
      const lf = listingFromReceived(received, item.market_fee);
      const listing = lf.price;
      if (listing < minFee * 2) { out.error = '挂牌价低于钱包最低价'; return out; }
      out.ok = true; out.received = received; out.listing = listing;
      out.steam_fee = lf.steam_fee; out.publisher_fee = lf.publisher_fee;
      out.total_fee = Math.max(0, listing - received);
      return out;
    });
  }


  // ===== v1.5：费用拆分 / 市场详情 / 账号历史（只读，不参与批量抓价节流）=====
  function quoteListing(listing, publisherFee) {
    const listingUnits = Math.max(0, Math.round(Number(listing) || 0));
    const received = receivedFromListing(listingUnits, publisherFee);
    const lf = listingFromReceived(received, publisherFee);
    return {
      listing: lf.price,
      received: received,
      steam_fee: lf.steam_fee,
      publisher_fee: lf.publisher_fee,
      total_fee: Math.max(0, lf.price - received),
      ok: lf.price > 0 && received > 0,
    };
  }

  const marketDetailCache = new Map();
  function parseOrderbookNode(d) {
    const wrap = d && d.data;
    const node = wrap && wrap.data ? wrap.data : wrap;
    if (!node || typeof node !== 'object') return null;
    const okTop = !!(d && (d.success === true || d.success === 1));
    const okWrap = !!(wrap && (wrap.success === true || wrap.success === 1));
    if (!(okTop || okWrap) || node.success === false) return null;
    const num = (v) => { const n = parseInt(v, 10); return isNaN(n) ? 0 : n; };
    return {
      lowest: num(node.amtMinSellOrder != null ? node.amtMinSellOrder : node.lowest_sell_order),
      highest_buy: num(node.amtMaxBuyOrder != null ? node.amtMaxBuyOrder : node.highest_buy_order),
      sell_qty: num(node.amtMinSellOrderCount != null ? node.amtMinSellOrderCount :
        (node.quantitySellOrders != null ? node.quantitySellOrders : node.sell_order_count)),
      buy_qty: num(node.amtMaxBuyOrderCount != null ? node.amtMaxBuyOrderCount :
        (node.quantityBuyOrders != null ? node.quantityBuyOrders : node.buy_order_count)),
    };
  }

  async function marketDetails(item, opts) {
    item = item || {};
    const appid = String(item.appid == null ? '' : item.appid);
    const name = String(item.name || '');
    if (!appid || !name) return { ok: false, error: '缺少物品信息' };
    const force = !!(opts && opts.force);
    const ck = appid + '|' + name;
    const cached = marketDetailCache.get(ck);
    if (!force && cached && Date.now() - cached.ts < 60000) {
      return Object.assign({}, cached.data, { cached: true });
    }
    const out = {
      ok: true, appid: appid, name: name,
      currency_code: currencyCode, currency_name: currencyName, price_unit: priceUnit,
      lowest: Number(item.lowest) > 0 ? Number(item.lowest) : 0,
      highest_buy: Number(item.buy_price) > 0 ? Number(item.buy_price) : 0,
      buy_qty: 0, sell_qty: 0, listings_total: 0, volume: 0, median_price: 0,
      change_24h: 0, change_7d: 0, change_30d: 0, change_pct_24h: 0, change_pct_7d: 0, change_pct_30d: 0,
      low_30d: 0, high_30d: 0, volume_30d: 0,
      history: [], fetched_at: Date.now(), sources: [],
    };
    const tasks = [];
    // 1) orderbook：最优档价格与数量
    tasks.push((async () => {
      try {
        const appidForQp = Number(appid);
        const qp = JSON.stringify([isNaN(appidForQp) ? appid : appidForQp, name]);
        const d = await jsonFetch('/market/orderbook/?q=Load&qp=' + encodeURIComponent(qp), null, 'orderbook');
        const node = parseOrderbookNode(d);
        if (node) {
          if (node.lowest > 0) out.lowest = node.lowest;
          if (node.highest_buy > 0) out.highest_buy = node.highest_buy;
          out.sell_qty = node.sell_qty || 0;
          out.buy_qty = node.buy_qty || 0;
          out.sources.push('orderbook');
        }
      } catch (e) { /* 详情失败不抛错，返回已有字段 */ }
    })());
    // 2) priceoverview：中位价 / 24h 成交量
    tasks.push((async () => {
      try {
        const url = `/market/priceoverview/?appid=${encodeURIComponent(appid)}&currency=${currencyCode}&market_hash_name=${encodeURIComponent(name)}`;
        const d = await jsonFetch(url, null, 'priceoverview');
        if (d && d.success) {
          if (Number(d.lowest_price ? parsePrice(d.lowest_price) : 0) > 0 && !out.lowest) out.lowest = parsePrice(d.lowest_price);
          if (d.median_price) out.median_price = parsePrice(d.median_price);
          if (d.highest_buy_order) out.highest_buy = parsePrice(d.highest_buy_order);
          const vol = parseInt(String(d.volume || '').replace(/[^\d]/g, ''), 10);
          if (!isNaN(vol)) out.volume = vol;
          out.sources.push('priceoverview');
        }
      } catch (e) { /* 忽略 */ }
    })());
    // 3) 市场价格列表页：全站挂单总数（best-effort，不阻塞主数据）
    tasks.push((async () => {
      try {
        const url = '/market/listings/' + encodeURIComponent(appid) + '/' + encodeURIComponent(name) + '/?norender=1';
        const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
        if (!res || !res.ok) return;
        const html = await res.text();
        let m = /market_listing_num_listings_qty[^>]*>([\d,]+)/i.exec(html) ||
                /id="searchResults_total"[^>]*>([\d,]+)/i.exec(html);
        if (m) out.listings_total = parseInt(m[1].replace(/,/g, ''), 10) || 0;
        if (out.listings_total) out.sources.push('listings');
      } catch (e) { /* 忽略 */ }
    })());
    // 4) 历史价格：走势与涨跌幅
    tasks.push((async () => {
      try {
        const url = `/market/pricehistory/?appid=${encodeURIComponent(appid)}&market_hash_name=${encodeURIComponent(name)}&currency=${encodeURIComponent(currencyCode)}`;
        const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
        if (!res || !res.ok) return;
        const d = await res.json();
        if (!d || !d.success || !Array.isArray(d.prices) || !d.prices.length) return;
        const rows = [];
        d.prices.forEach((r) => {
          if (!Array.isArray(r) || r.length < 2) return;
          const t = Date.parse(String(r[0] || ''));
          const p = parsePrice(r[1]);
          const v = parseInt(String(r[2] || '0').replace(/[^\d]/g, ''), 10) || 0;
          if (isFinite(t) && p > 0) rows.push({ t: t, p: p, v: v });
        });
        if (!rows.length) return;
        rows.sort((a, b) => a.t - b.t);
        out.history = rows.slice(-80);
        const last = rows[rows.length - 1];
        if (!out.lowest) out.lowest = last.p;
        const monthStart = last.t - 30 * 24 * 3600 * 1000;
        const monthRows = rows.filter((r) => r.t >= monthStart);
        if (monthRows.length) {
          let hi = 0, lo = 0, vsum = 0;
          monthRows.forEach((r) => {
            if (r.p > hi) hi = r.p;
            if (!lo || r.p < lo) lo = r.p;
            vsum += r.v || 0;
          });
          out.high_30d = hi;
          out.low_30d = lo;
          out.volume_30d = vsum;
        }
        out.sources.push('pricehistory');
      } catch (e) { /* 忽略 */ }
    })());
    await Promise.all(tasks);
    if (!out.listings_total && out.sell_qty) out.listings_total = out.sell_qty;
    // 历史涨跌：等实时底价/中位价都拿到后再算，保证页头「当前价 + 涨跌」同源。
    if (Array.isArray(out.history) && out.history.length) {
      const rows = out.history;
      const last = rows[rows.length - 1];
      const curP = out.lowest > 0 ? out.lowest : (out.median_price > 0 ? out.median_price : last.p);
      const pickBefore = (ms) => {
        const target = last.t - ms;
        let best = null;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].t <= target) { best = rows[i]; break; }
        }
        return best || rows[0];
      };
      const safeChg = (base, uk, pk) => {
        if (!(curP > 0) || !(base > 0)) { out[uk] = null; out[pk] = null; return; }
        const diff = curP - base;
        const pct = (diff / base) * 100;
        // 单日/单周/单月超过 100 倍视为脏数据（历史单位/币种错位等），
        // 宁可显示「—」也不输出 +98505% 这种误导数字。
        if (!isFinite(pct) || Math.abs(pct) > 10000) { out[uk] = null; out[pk] = null; return; }
        out[uk] = diff; out[pk] = pct;
      };
      safeChg((pickBefore(24 * 3600 * 1000) || {}).p, 'change_24h', 'change_pct_24h');
      safeChg((pickBefore(7 * 24 * 3600 * 1000) || {}).p, 'change_7d', 'change_pct_7d');
      safeChg((pickBefore(30 * 24 * 3600 * 1000) || {}).p, 'change_30d', 'change_pct_30d');
    }
    out.fetched_at = Date.now();
    marketDetailCache.set(ck, { ts: Date.now(), data: out });
    return out;
  }

  // 读取 Steam 市场历史（HTML 行解析，best-effort；失败时面板使用本地成交台账）
  // 真实接口：GET /market/myhistory/render/?count=500&start=0 返回 results_html 或 HTML 片段。
  // 行结构：.market_listing_row + .market_listing_gainorloss（+ 卖出 / - 买入）+
  //         .market_listing_item_name + .market_listing_price + .market_listing_listed_date
  async function loadMarketHistory(start, count) {
    const sid = window.g_steamID;
    if (!sid || sid === '0') return { ok: false, error: '未登录 Steam', items: [], total_count: 0 };
    const st = Math.max(0, parseInt(start, 10) || 0);
    const ct = Math.min(500, Math.max(1, parseInt(count, 10) || 500));
    let abortCtl = null, timeoutTimer = null;
    try {
      const sessionid = getSessionId();
      let url = '/market/myhistory/render/?count=' + ct + '&start=' + st + '&format=json';
      if (sessionid) url += '&sessionid=' + encodeURIComponent(sessionid);
      const fetchOpts = { credentials: 'same-origin', cache: 'no-store', headers: { 'Accept': 'application/json, text/html' } };
      if (typeof AbortController !== 'undefined') {
        abortCtl = new AbortController();
        timeoutTimer = setTimeout(() => { try { abortCtl.abort(); } catch (e) {} }, 15000);
        fetchOpts.signal = abortCtl.signal;
      }
      const res = await fetch(url, fetchOpts);
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (!res || !res.ok) return { ok: false, error: 'HTTP ' + (res ? res.status : 0), items: [], total_count: 0 };
      const raw = await res.text();
      let html = raw;
      let total = 0;
      try {
        const d = JSON.parse(raw);
        if (d && typeof d === 'object') {
          html = d.results_html || d.html || d.result_html || '';
          total = d.total_count != null ? (parseInt(d.total_count, 10) || 0) : 0;
          if (d.success === false) return { ok: false, error: d.message || 'Steam 历史读取失败', items: [], total_count: total };
        }
      } catch (e) { /* 直接返回 HTML 片段 */ }
      if (!html) return { ok: true, items: [], total_count: total };
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const rows = [];
      doc.querySelectorAll('.market_listing_row').forEach((row) => {
        if (row.classList && row.classList.contains('market_listing_table_header')) return;
        const nameEl = row.querySelector('.market_listing_item_name_link') || row.querySelector('.market_listing_item_name');
        const name = nameEl ? String(nameEl.textContent || '').trim() : '';
        if (!name) return;
        const priceEl = row.querySelector('.market_listing_price') || row.querySelector('.market_listing_their_price');
        const price = parsePrice(priceEl ? String(priceEl.textContent || '') : '');
        const dateEl = row.querySelector('.market_listing_listed_date_combined') || row.querySelector('.market_listing_listed_date') || row.querySelector('.market_listing_date');
        const date = dateEl ? String(dateEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        const gainEl = row.querySelector('.market_listing_gainorloss');
        const sign = gainEl ? String(gainEl.textContent || '').trim() : '';
        let act = 'buy';
        if (sign.indexOf('+') >= 0) act = 'sell';
        else if (sign.indexOf('-') >= 0 || sign.indexOf('−') >= 0) act = 'buy';
        else {
          const txt = String(row.textContent || '');
          if (/sold|出售|售出|卖出/i.test(txt)) act = 'sell';
        }
        rows.push({ name: name, price: price, act: act, date: date });
      });
      if (!total) total = rows.length;
      return { ok: true, items: rows, total_count: total };
    } catch (e) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      const msg = e && e.name === 'AbortError' ? '请求超时（15s）' : String(e && e.message || e);
      return { ok: false, error: msg, items: [], total_count: 0 };
    }
  }

  const api = {
    meta: {
      version: '1.5.3',
      channel: 'beta',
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
      onRateLimited = null;
      if (activeSearchAbort) { try { activeSearchAbort.abort(); } catch (e) {} }
      activeSearchAbort = null;
      if (activePriceAbort) { try { activePriceAbort.abort(); } catch (e) {} }
      activePriceAbort = null;
      lastFetchAt.search = 0; lastFetchAt.orderbook = 0; lastFetchAt.priceoverview = 0;
      endpointBlockedUntil.search = 0; endpointBlockedUntil.orderbook = 0; endpointBlockedUntil.priceoverview = 0;
      searchPoorUntil.clear();
      // 清掉本轮可变状态，但恢复 SEE 风格 session 缓存：
      // 面板每次「抓库存」都会 reset，若直接清空 memo，刷新页面后的缓存就永远命中不到。
      priceMemo.clear();
      loadPriceCache();
    },

    /** 合并后台静默抓价表：{ 'appid|name': { p, ts, ttl } }，命中后本轮 0 请求出价。 */
    seedPrices(entries) {
      if (!entries || typeof entries !== 'object') return 0;
      const now = Date.now();
      let added = 0;
      Object.keys(entries).forEach((k) => {
        const e = entries[k];
        if (!e || typeof e.ts !== 'number') return;
        const p = Math.max(0, Math.round(Number(e.p) || 0));
        const ttl = Number(e.ttl) > 0 ? Number(e.ttl) : (p > 0 ? PRICE_TTL_MS : NO_MARKET_TTL_MS);
        if (now - e.ts > ttl) return;
        const cur = priceMemo.get(k);
        if (cur && typeof cur.ts === 'number' && cur.ts >= e.ts) return;
        priceMemo.set(k, { value: p > 0 ? { lowest: p, buy_price: 0 } : null, ts: e.ts, ttl });
        added++;
      });
      if (added) savePriceCache();
      return added;
    },

    /** 抓取库存中可售物品。Steam 大库存按 start_assetid 分页，此处自动翻页合并。 */
    async loadInventory(appid, contextid, onProgress, opts) {
      // opts.includeUnsellable=true 时保留不可售物品并标记 sellable/unsellable_reason，
      // 供面板做「可选隐藏」；默认仍只返回可售物品，保持既有调用与测试语义。
      const includeUnsellable = !!(opts && opts.includeUnsellable);
      const sid = window.g_steamID;
      if (!sid || sid === '0') throw new Error('未登录 Steam');
      // v1.3：每轮抓库存重置中止/熔断状态，避免上一次操作遗留的标志让分页静默中断。
      abortRequested = false; circuitOpen = false; errorStreak = 0;
      onRateLimited = null;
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
          if (abortRequested) return data;
          // v1.4：库存接口 429 时按 Retry-After 等待重试（最多 2 次），避免一次限流直接整轮失败。
          if (data && data.__rateLimited) {
            if (attempt < 2) {
              await sleepInterruptible(Math.min(Number(data.__retryAfterMs) || 2000, 8000) + randInt(0, 300));
              continue;
            }
            return data;
          }
          const dup = data && data.success === false &&
            /duplicate|ignored this time/i.test(String(data.error || data.message || ''));
          if (!dup) return data;
          await sleepInterruptible(400 + attempt * 600 + randInt(0, 300));
        }
        if (abortRequested) return null;
        return jsonFetch(urlFor());
      };
      for (let page = 0; page < 50 && !abortRequested && !circuitOpen; page++) {
        const data = await invFetch();
        // 分页请求返回时可能已被 Stop/熔断：交给循环后的统一中止/熔断分支报错，
        // 不能把 null/熔断短路响应当成普通库存失败或半截库存。
        if (abortRequested || circuitOpen) break;
        if (data && data.__rateLimited) throw new Error('库存接口限流（429），请稍后重试');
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
      // v1.3：分页循环因熔断/中止提前退出时，不能把半截库存当完整结果返回。
      // 旧实现静默返回部分物品，面板会显示「抓到 N 件」并进入抓价，用户误以为库存完整。
      if (circuitOpen) {
        throw new Error('库存接口连续错误，已熔断（已读取 ' + assets.length + ' 件，库存不完整），请稍后重试');
      }
      if (abortRequested) {
        throw new Error('库存抓取已中止（已读取 ' + assets.length + ' 件，库存不完整）');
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
        const desc = rgDesc[a.classid + '_' + a.instanceid] || null;
        const d = desc || {};
        // 令牌历史冷却天数仅作提示统计，独立于可售判定：restriction 不再导致隐藏。
        const days = Math.max(
          Number(d.market_marketable_restriction || 0),
          Number(d.market_tradable_restriction || 0));
        if (days > hiddenInfo.coolDownDays) hiddenInfo.coolDownDays = days;
        const reason = unsellableReason(desc);
        if (reason) {
          hiddenInfo.hidden++;
          hiddenInfo.reasons[reason] = (hiddenInfo.reasons[reason] || 0) + 1;
          if (!includeUnsellable) return;
        }
        const amtNum = Number(a.amount);
        const amount = (isFinite(amtNum) && amtNum > 0) ? Math.max(1, Math.floor(amtNum)) : 1;
        // 完整图标 URL（补 CDN 域名）+ 96px 缩略图（避免大图卡顿）
        const rawIcon = d.icon_url || d.icon_url_large || '';
        const meta = itemMeta(d, d.market_hash_name || d.name);
        items.push({
          assetid: a.assetid,
          classid: a.classid,
          instanceid: a.instanceid,
          appid: String(a.appid),
          contextid: String(a.contextid),
          name: d.market_hash_name || d.name || '',
          amount: amount,
          market_fee: d.market_fee != null ? Number(d.market_fee) : null,
          // icon_url 已补全 CDN 域名（库存接口返回的是相对 token，直接用会 404）
          icon_url: fullIconUrl(rawIcon),
          icon_thumb: thumbUrl(rawIcon),
          // 物品分类与标签元数据（v1.5.3）：筛选条按当前游戏动态生成选项
          category: meta.category,
          type_key: meta.type_key,
          type_name: meta.type_name,
          rarity_key: meta.rarity_key,
          rarity_name: meta.rarity_name,
          foil: meta.foil,
          // 磨损度「名称」（如 "略有磨损"/"崭新出厂"），从 tags 里取友好的中文/英文名
          wear: (function () {
            const tags = d.tags || [];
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
      concurrent = concurrent || 4;
      opts = opts || {};
      const total = items.length;
      // 每轮抓价一个中止控制器：stop()/抢占时中止在途 fetch，避免阻塞到 15s 超时
      const priceCtl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      activePriceAbort = priceCtl;
      // 每轮抓价都是用户主动发起的新一轮：重置风控计数与熔断，否则上一轮
      // 熔断后本函数的 worker 循环会立即退出，表现为「点了没反应/全无市场价」。
      errorStreak = 0; circuitOpen = false; abortRequested = false;
      // 新一轮重置各端点节流锚点（时间戳机制下即便不重置也会自然过期；
      // 显式归零让"用户重新点抓底价"总是从即时首发开始）。续抓轮在同一调用内不重置。
      lastFetchAt.search = 0; lastFetchAt.orderbook = 0; lastFetchAt.priceoverview = 0;
      endpointBlockedUntil.search = 0; endpointBlockedUntil.orderbook = 0; endpointBlockedUntil.priceoverview = 0;
      // 运行统计供面板如实播报：最终按组状态汇总（跨续抓轮去重，不重复计数）
      const run = { total, done: 0, priced: 0, no_market: 0, failed: 0,
                    circuit_open: false, aborted: false, rounds: 0,
                    search_pages: 0, search_hits: 0 };
      const pickSearchNum = (v, d, min) => {
        const n = Number(v);
        return isFinite(n) ? Math.max(min, n) : d;
      };
      // 搜索扫描只对“物品组数足够多”的分类启用：小分类 1-2 件直接走 orderbook 更快。
      // 一页新增命中 <= stopHits 或剩余 <= stopHits 就停，剩余交给并发 orderbook，不浪费翻页间隔。
      const searchCfg = {
        // Steam /market/search/render 当前对 norender 请求返回 404 错误页；
        // 顺序直查 orderbook 更稳更快（126 件实测约 15 秒），搜索扫描仅保留为显式 opt-in。
        enabled: opts.searchScan === true,
        minGroups: pickSearchNum(opts.searchMinGroups, 8, 1),
        // 搜索页之间至少等 900ms，继续翻页只有在上一页命中足够多时才划算：
        // 翻一页约等于 6~9 次 orderbook 的时间，低命中页继续翻只会拖慢整批。
        maxPages: pickSearchNum(opts.searchPages, 4, 1),
        stopHits: pickSearchNum(opts.searchStopHits, 8, 0),
        gapStart: pickSearchNum(opts.searchGapStart, PRICE_GAP_MS.search, 0),
        gapFloor: pickSearchNum(opts.searchGapFloor, 500, 0),
        gapStep: pickSearchNum(opts.searchGapStep, 100, 0),
        rampEvery: pickSearchNum(opts.searchRampEvery, 2, 1),
      };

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
      function applyGroup(g, result, ts) {
        if (!result) return;
        const pts = (typeof ts === 'number' && ts > 0) ? ts : Date.now();
        g.members.forEach((it) => {
          it.lowest = result.lowest;
          it.buy_price = result.buy_price || null;
          it.no_market = false;
          it.price_ts = pts; // 供面板回传后台时保留原始抓取时间，避免缓存反复刷新时效
        });
      }
      function markNoMarket(g, ts) {
        const pts = (typeof ts === 'number' && ts > 0) ? ts : Date.now();
        g.members.forEach((it) => {
          it.lowest = null; it.buy_price = null; it.no_market = true; it.price_ts = pts;
        });
      }
      // 本轮需要重新请求的组先清掉上一次的旧价/旧判定，避免请求失败后残留过期价格
      // 被当成最新价，或旧 no_market=true 被误当成「市场明确无挂单」。
      function clearPendingGroup(g) {
        g.members.forEach((it) => {
          it.lowest = null; it.buy_price = null; it.no_market = false; it.price_ts = 0;
        });
      }

      // 缓存命中（未过期）的组先同步落值，不进入待抓队列
      const todo = [];
      groups.forEach((g) => {
        const hit = readMemo(g.key);
        if (hit.found) {
          g.resolved = true;
          g.state = hit.value ? 'priced' : 'no_market';
          if (hit.value) applyGroup(g, hit.value, hit.ts);
          else markNoMarket(g, hit.ts);
          done += g.members.length;
        } else {
          clearPendingGroup(g);
          todo.push(g);
        }
      });
      if (onProgress && done) onProgress(done, total, null);

      // 优先级调度（v1.0.5）：面板传入当前可视/已选卡片对应的组 key，
      // 这些组排到队列最前 —— 首屏几秒内出价，其余继续后台抓。
      const prioIdx = new Map();
      if (Array.isArray(opts.priority) && opts.priority.length) {
        opts.priority.forEach((k, i) => { if (!prioIdx.has(String(k))) prioIdx.set(String(k), i); });
        todo.sort((a, b) =>
          (prioIdx.has(a.key) ? prioIdx.get(a.key) : prioIdx.size + 1) -
          (prioIdx.has(b.key) ? prioIdx.get(b.key) : prioIdx.size + 1));
      }

      // ================= 自适应节流（v1.4 重构；分端点退避） =================
      // 每个端点独立的 penalty（429 附加间隔）：步进 +300ms、封顶 900ms；抬升后冷却 4s
      // 才按时间衰减（每秒 -100ms）。分端点后 priceoverview 限流不会拖慢 orderbook 主路径。
      // 旧版全局 +1500 封顶 5000 且只在成功时衰减，一次 429 就把所有请求拖慢 1.75s 以上。
      const PENALTY_COOLDOWN_MS = 4000;
      const PENALTY_STEP_MS = 300;
      const PENALTY_MAX_MS = 900;
      const PENALTY_DECAY_PER_S = 100;
      const rlState = {
        search: { pen: 0, raisedAt: 0, decidedAt: 0 },
        orderbook: { pen: 0, raisedAt: 0, decidedAt: 0 },
        priceoverview: { pen: 0, raisedAt: 0, decidedAt: 0 },
      };
      function decayOne(st, now) {
        if (!st || st.pen <= 0 || !st.raisedAt) return;
        if (now - st.raisedAt < PENALTY_COOLDOWN_MS) return;
        if (!st.decidedAt || st.decidedAt < st.raisedAt + PENALTY_COOLDOWN_MS) {
          st.decidedAt = st.raisedAt + PENALTY_COOLDOWN_MS;
        }
        const steps = Math.floor((now - st.decidedAt) / 1000);
        if (steps > 0) {
          st.pen = Math.max(0, st.pen - steps * PENALTY_DECAY_PER_S);
          st.decidedAt += steps * 1000;
          if (st.pen === 0) { st.raisedAt = 0; st.decidedAt = 0; }
        }
      }
      function decayPenalty(now) {
        decayOne(rlState.search, now);
        decayOne(rlState.orderbook, now);
        decayOne(rlState.priceoverview, now);
      }

      const gap = { search: searchCfg.gapStart,
                    orderbook: PRICE_GAP_MS.orderbook, priceoverview: PRICE_GAP_MS.priceoverview };
      let searchStreak = 0;
      const OB_GAP_FLOOR_MS = 70, OB_GAP_STEP_MS = 20, OB_GAP_RAMP_EVERY = 4;
      let obStreak = 0;
      function noteOrderbookOk() {
        obStreak++;
        if (obStreak % OB_GAP_RAMP_EVERY === 0) {
          gap.orderbook = Math.max(OB_GAP_FLOOR_MS, gap.orderbook - OB_GAP_STEP_MS);
        }
      }

      // 429 检测瞬间调用：只抬升命中端点的 penalty 并设置该端点 Retry-After 冷却窗；
      // orderbook 命中时额外回滚其提速档（priceoverview 限流不影响 orderbook 主路径速度）。
      function noteThrottled(endpoint, raMs) {
        const now = Date.now();
        const targets = (endpoint && rlState[endpoint]) ? [rlState[endpoint]]
          : [rlState.orderbook, rlState.priceoverview];
        targets.forEach((st) => {
          // v1.10：同一波并发请求同时收到 429 时只抬升一档 penalty，避免 4 个并发把
          // penalty 从 300ms 叠到 900ms、导致 Retry-After 已过仍被额外拖慢数秒。
          if (!st.lastThrottleAt || now - st.lastThrottleAt > 2000) {
            st.pen = Math.min(PENALTY_MAX_MS, st.pen + PENALTY_STEP_MS);
          }
          st.lastThrottleAt = now;
          st.raisedAt = now;
          st.decidedAt = 0;
        });
        if (endpoint && Object.prototype.hasOwnProperty.call(endpointBlockedUntil, endpoint)) {
          endpointBlockedUntil[endpoint] = Math.max(
            endpointBlockedUntil[endpoint], now + (Number(raMs) || 0));
        }
        if (!endpoint || endpoint === 'search') {
          gap.search = searchCfg.gapStart;
          searchStreak = 0;
        }
        if (!endpoint || endpoint === 'orderbook') {
          gap.orderbook = PRICE_GAP_MS.orderbook;
          obStreak = 0;
        }
      }
      function noteSuccess(nowTs) { decayPenalty(nowTs); }
      onRateLimited = noteThrottled; // v1.4：jsonFetch 429 即时通知，函数返回前清除

      // 缓存脏标记：一个 lookup 写入价格后只标记，批量在每轮结束时落盘。
      let cacheDirty = false;

      // 按端点占位节流：readyAt = max(上次开始+该端点间隔+该端点 penalty, 端点冷却窗)。
      // 等待循环会重算（等待期间若 penalty 抬升/冷却窗延长，自动多等一会儿）；
      // 醒来后再占用当前时刻，多 worker 不会扎堆。返回可 await 的等待。
      async function throttleSlot(endpoint) {
        for (;;) {
          const now = Date.now();
          decayPenalty(now);
          // 首请求不空等一个间隔：重置锚点后 0 时刻直接发首件（旧实现会先白等 150-260ms）
          if (!lastFetchAt[endpoint] && !endpointBlockedUntil[endpoint]) {
            lastFetchAt[endpoint] = now;
            return;
          }
          const pen = rlState[endpoint] ? rlState[endpoint].pen : 0;
          const readyAt = Math.max(
            lastFetchAt[endpoint] + gap[endpoint] + pen,
            endpointBlockedUntil[endpoint] || 0);
          if (readyAt > now) {
            await sleepInterruptible(readyAt - now);
            if (abortRequested || circuitOpen) return;
            continue;
          }
          lastFetchAt[endpoint] = now;
          return;
        }
      }

      // ===== v1.9 批量搜索扫描 =====
      // 热门列表一页最多 100 件，命中即写价并落缓存；任何搜索异常只降级回原逐件链路。
      // 关键约束：绝不根据搜索“没命中/0 挂单”判 no_market，也不保留旧价（clearPendingGroup 已先清）。
      async function searchScan() {
        if (!searchCfg.enabled) return;
        if (typeof AbortController !== 'undefined') activeSearchAbort = new AbortController();
        const byApp = new Map();
        todo.forEach((g) => {
          if (g.resolved) return;
          const appid = String(g.ref.appid);
          let arr = byApp.get(appid);
          if (!arr) { arr = []; byApp.set(appid, arr); }
          arr.push(g);
        });
        const targets = [];
        byApp.forEach((list, appid) => {
          if (list.length < searchCfg.minGroups) return;
          let best = 1e9;
          list.forEach((g) => {
            const p = prioIdx.get(g.key);
            if (p != null && p < best) best = p;
          });
          targets.push({ appid, list, best });
        });
        // 可视/已选卡片所在分类先扫，避免多分类时首屏等待
        targets.sort((a, b) => a.best - b.best);

        for (let ti = 0; ti < targets.length; ti++) {
          if (abortRequested || circuitOpen) return;
          const appid = targets[ti].appid;
          if ((searchPoorUntil.get(appid) || 0) > Date.now()) continue;
          const needed = new Map();
          const neededNorm = new Map();
          targets[ti].list.forEach((g) => {
            if (g.resolved) return;
            const gname = String(g.ref.name || '');
            if (!gname) return;
            needed.set(gname, g);
            const nk = normMarketName(gname);
            if (!neededNorm.has(nk)) neededNorm.set(nk, g);
          });
          let start = 0, appHits = 0;
          for (let page = 0; page < searchCfg.maxPages && needed.size > 0; page++) {
            if (abortRequested || circuitOpen) return;
            await throttleSlot('search');
            if (abortRequested || circuitOpen) return;
            const url = '/market/search/render/?query=&start=' + start +
                        '&count=' + SEARCH_PAGE_SIZE + '&search_descriptions=0' +
                        '&sort_column=popular&sort_dir=desc&appid=' + encodeURIComponent(appid) +
                        '&norender=1';
            let r;
            try {
              const searchOpts = { headers: { 'X-Requested-With': 'XMLHttpRequest' } };
              if (activeSearchAbort) searchOpts.signal = activeSearchAbort.signal;
              r = await jsonFetch(url, searchOpts, 'search');
            } catch (e) { searchPoorUntil.set(appid, Date.now() + SEARCH_POOR_COOLDOWN_MS); return; }
            // 搜索请求在途时用户点停止/已由 orderbook 全部解决：不再应用该页结果
            if (abortRequested || circuitOpen || (r && r.__aborted)) return;
            if (!r || r.__rateLimited || r.__circuit) {
              // 搜索被限流/熔断：短时不再扫搜索，orderbook 主链路继续，不拖慢整批。
              if (r && r.__rateLimited) searchPoorUntil.set(appid, Date.now() + SEARCH_POOR_COOLDOWN_MS);
              return;
            }
            const parsed = parseSearchBody(r);
            if (!parsed) {
              searchPoorUntil.set(appid, Date.now() + SEARCH_POOR_COOLDOWN_MS);
              return; // 非 JSON / 非 success / 结构异常：回退 orderbook，不判登录失效
            }
            run.search_pages++;
            searchStreak++;
            if (searchStreak % searchCfg.rampEvery === 0 && gap.search > searchCfg.gapFloor) {
              gap.search = Math.max(searchCfg.gapFloor, gap.search - searchCfg.gapStep);
            }
            let hits = 0;
            for (let ri = 0; ri < parsed.rows.length; ri++) {
              const row = parsed.rows[ri];
              if (!row.hash_name || !(row.sell_price > 0)) continue;
              const g = needed.get(row.hash_name) || neededNorm.get(normMarketName(row.hash_name));
              if (!g || g.resolved) continue;
              const val = { lowest: row.sell_price, buy_price: 0 };
              const hitTs = Date.now();
              writeMemo(g.key, val);
              cacheDirty = true;
              applyGroup(g, val, hitTs);
              g.resolved = true; g.state = 'priced';
              done += g.members.length;
              run.search_hits += g.members.length;
              hits++;
              const gname = String(g.ref.name || '');
              needed.delete(gname);
              neededNorm.delete(normMarketName(gname));
              if (onProgress) onProgress(done, total, g.ref);
            }
            appHits += hits;
            // orderbook 并发路径可能已解决部分组：清掉后再决定是否继续翻页
            Array.from(needed.entries()).forEach(([k, g]) => { if (g.resolved) needed.delete(k); });
            if (!needed.size) break;
            const pageSize = parsed.pagesize > 0 ? parsed.pagesize : SEARCH_PAGE_SIZE;
            const got = parsed.rows.length;
            if (got < pageSize || (parsed.total_count > 0 && start + pageSize >= parsed.total_count)) break;
            // 命中太少：翻下一页的成本高于省下的 orderbook 请求，立即交给并发 orderbook。
            if (hits <= searchCfg.stopHits || needed.size <= searchCfg.stopHits) break;
            start += pageSize;
          }
          // 本次扫描后仍有大量剩余且命中低：短时冷却，自动补抓不再重复扫同一分类。
          if (needed.size > 0 && appHits <= searchCfg.stopHits) {
            searchPoorUntil.set(appid, Date.now() + SEARCH_POOR_COOLDOWN_MS);
          }
        }
      }

      // 取单个物品价格：优先 orderbook，回退 priceoverview。
      // 返回 { value, definitive, rateLimited }：
      //   definitive=true：市场明确无挂单/无记录，可缓存 null；
      //   rateLimited=true：命中 429，物品交回队列稍后重试（不缓存、不回落另一端点）；
      //   其余失败（403/网络/熔断）：不缓存，留待下一轮续抓。
      async function lookup(item) {
        let result = null, definitive = false, obDefinitive = false;
        // orderbook：/market/orderbook?q=Load&qp=["appid","name"] → 整数最小单位
        try {
          await throttleSlot('orderbook');
          if (abortRequested || circuitOpen) return { value: null, definitive: false, rateLimited: false };
          const appidForQp = Number(item.appid);
          const qp = JSON.stringify([isNaN(appidForQp) ? item.appid : appidForQp, item.name]);
          const d = await jsonFetch('/market/orderbook/?q=Load&qp=' + encodeURIComponent(qp), null, 'orderbook');
          // v1.4：orderbook 被 429 限流时不回落 priceoverview —— 两个端点共享 IP 限流，
          // 回落只会再吃一次 429 并浪费更严格的 priceoverview 配额；直接稍后重试。
          if (d && d.__rateLimited) return { value: null, definitive: false, rateLimited: true };
          // SEE buildOrderBook 读 response.data.data（jQuery /ajax 会再包一层），
          // 也兼容只有一层 data 的端点版本。真实端点外层没有 success：
          //   { data: { success: true, data: { amtMinSellOrder: ... } } }
          const wrap = d && d.data;
          const node = wrap && wrap.data ? wrap.data : wrap;
          const okTop = !!(d && (d.success === true || d.success === 1));
          const okWrap = !!(wrap && (wrap.success === true || wrap.success === 1));
          if ((okTop || okWrap) && node && node.success !== false) {
            noteOrderbookOk(); // 仅有效业务应答计入提速阶梯（软失败不算成功）
            const low = parseInt(node.amtMinSellOrder != null ? node.amtMinSellOrder
              : node.lowest_sell_order, 10);
            if (!isNaN(low) && low > 0) {
              const buy = parseInt(node.amtMaxBuyOrder != null ? node.amtMaxBuyOrder
                : node.highest_buy_order, 10);
              result = { lowest: low, buy_price: !isNaN(buy) && buy > 0 ? buy : 0 };
            } else {
              // 在售挂单为 0：权威应答，v1.0.5 起不再调 priceoverview 兜底。
              definitive = true; obDefinitive = true;
            }
          }
          // 顶层 success:false 属软失败，交由 priceoverview 兜底判定。
        } catch (e) { /* 回退 priceoverview */ }

        // priceoverview 兜底：仅在 orderbook 未给出权威结论时走。
        if (!result && !obDefinitive) {
          try {
            await throttleSlot('priceoverview');
            if (abortRequested || circuitOpen) return { value: null, definitive: false, rateLimited: false };
            const url = `/market/priceoverview/?appid=${item.appid}&currency=${currencyCode}&market_hash_name=${encodeURIComponent(item.name)}`;
            const d = await jsonFetch(url, null, 'priceoverview');
            if (d && d.__rateLimited) return { value: null, definitive: false, rateLimited: true };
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
              definitive = false; // priceoverview 自身失败（4xx/熔断短路）：不下结论
            }
          } catch (e) {
            definitive = false; // 网络错误：不下结论，绝不缓存
          }
        }
        if (result) noteSuccess(Date.now());
        return { value: result, definitive: definitive && !result, rateLimited: false };
      }

      // 跑一轮待抓队列（v1.4 动态队列）：
      //   - 每件解析为 priced / no_market → resolved；请求失败保持未解析等下一轮续抓；
      //   - 429 不阻塞 worker：物品放回队尾稍后重试（每轮每组最多重试 2 次），
      //     worker 立刻继续处理后面的物品；
      //   - 连续 8 次 429 且中间没有任何成功 → 判定本端点持续限流，提前结束本轮
      //     进入冷却续抓（而不是像旧版那样熔断整批）。4 并发启动时第一波 429 最多 4 次，
      //     不会立刻停轮；等 Retry-After 冷却后的第二轮探测仍全 429 才提前收轮，
      //     避免一次普通限流就把整批拖进 8 秒级等待。
      const RL_RETRIES_PER_ROUND = 2;
      const RL_STREAK_PAUSE = 8; // 连续 8 次 429 且无任何成功 → 暂停本轮，进入冷却续抓
      async function runRound(list) {
        const queue = list.slice();
        const rlCount = new Map();
        let idx = 0, rlStreak = 0, paused = false, active = 0;
        async function worker() {
          while (!abortRequested && !circuitOpen) {
            if (paused) {
              // v1.8 修复：曾被暂停的 worker 不再永久退出。若还有在途请求，等它返回；
              // 在途成功会把 paused 清掉并恢复并发，全部失败（active=0）才结束本轮。
              if (active === 0) break;
              await sleepInterruptible(40);
              continue;
            }
            const g = idx < queue.length ? queue[idx++] : null;
            if (!g) break;
            if (g.resolved) continue; // 搜索扫描已提前命中，无需重复请求
            active++;
            try {
              const hit = readMemo(g.key);
              let value, definitive, rateLimited = false;
              if (hit.found) {
                value = hit.value;
                definitive = value ? false : true; // 缓存的 null=明确无数据
              } else {
                const r = await lookup(g.ref);
                if (g.resolved) continue; // 在途期间搜索命中，丢弃重复结果
                if (abortRequested || circuitOpen) continue; // 已停止/熔断：丢弃在途结果，快速收口
                value = r.value;
                definitive = r.definitive;
                rateLimited = !!r.rateLimited;
                if (value) {
                  writeMemo(g.key, value);          // 真实价格入缓存（带时间戳）
                  cacheDirty = true;
                  rlStreak = 0;
                  if (paused) paused = false;       // 已有成功应答：限流窗口已过，继续处理队列
                } else if (definitive && !abortRequested && !circuitOpen) {
                  writeMemo(g.key, null);           // 市场明确无数据才缓存 null
                  cacheDirty = true;
                  rlStreak = 0;
                  if (paused) paused = false;
                } else if (rateLimited) {
                  rlStreak++;
                  const n = (rlCount.get(g.key) || 0) + 1;
                  rlCount.set(g.key, n);
                  if (n <= RL_RETRIES_PER_ROUND && !abortRequested && !circuitOpen) queue.push(g);
                  if (rlStreak >= RL_STREAK_PAUSE) paused = true;
                  continue;
                }
                // 请求失败（403/网络错误）绝不缓存：下一轮续抓自动重试这些物品。
              }
              if (value) {
                applyGroup(g, value, hit.found ? hit.ts : Date.now());
                g.resolved = true; g.state = 'priced';
              } else if (definitive) {
                // 标记「市场明确无挂单」：面板据此区分真无价与抓取失败
                markNoMarket(g, hit.found ? hit.ts : Date.now());
                g.resolved = true; g.state = 'no_market';
              }
              if (g.resolved) {
                done += g.members.length;
                if (onProgress) onProgress(done, total, g.ref);
              }
            } finally {
              active--;
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(concurrent, Math.max(1, list.length)) }, worker));
        // 每轮结束统一落盘一次（把缓存写入从 O(n²) 降到 O(轮数)）；中止时也保存已取到的价格。
        if (cacheDirty) { savePriceCache(); cacheDirty = false; }
      }

      // 主循环：首轮 + 自动续抓轮。失败/熔断后冷却再续抓剩余未取到的物品；
      // 点「停止」立即退出，不再续抓。
      // 默认冷却 1.2/2.5/4s（累计 7.7s，3 轮续抓）：429 由 Retry-After/端点冷却窗精确控制，
      // 轮间只需短缓冲；旧版 60s 等待会让「自动化」在少量失败件上明显变慢，面板侧仍有自动补抓兜底。
      const resumeDelays = (Array.isArray(opts.resumeDelays) && opts.resumeDelays.length)
        ? opts.resumeDelays.map(Number) : [1200, 2500, 4000];
      // v1.10：搜索扫描与 orderbook 并发：最多等搜索 120ms 给快响应一个先手，
      // 超时立刻开跑 orderbook（首屏价格不再被慢搜索接口拖住），搜索命中仍跳过对应组。
      const searchTask = searchScan().catch(() => {});
      await Promise.race([searchTask, new Promise((resolve) => setTimeout(resolve, 120))]);
      let pending = todo.filter((g) => !g.resolved);
      const customResume = Array.isArray(opts.resumeDelays) && opts.resumeDelays.length > 0;
      let prevDone = done;
      while (pending.length && !abortRequested) {
        if (run.rounds >= 1) {
          const delay = resumeDelays[run.rounds - 1];
          if (delay == null) break; // 续抓轮次用尽：剩余件保持未取到，等待用户再点
          errorStreak = 0; circuitOpen = false; // 续抓轮重置熔断
          // 重要：不再把 429 penalty 重置回 300ms！那是导致持续限流时每轮都从
          // 高速档重新撞 429、整轮 0 进度的根因之一；保留退避档位并自然衰减。
          // 本轮 0 进展（典型：首轮 burst 触发限流）时加长轮间冷却，避免无意义空转。
          const stalled = done === prevDone;
          const waitMs = (!customResume && stalled) ? Math.max(delay, 2000 * run.rounds) : delay;
          // 通知面板“限流冷却中”而不是反复显示 0/141 0% 像卡死；不再发 done=0 的假进度
          if (onProgress && (done > 0 || waitMs > 0)) onProgress(done, total, null, { waitingMs: waitMs });
          await sleepInterruptible(waitMs);
          if (abortRequested) break;
        }
        run.rounds++;
        prevDone = done;
        await runRound(pending);
        pending = todo.filter((g) => !g.resolved);
      }

      // 所有物品已由 orderbook 解决：中止残留搜索（不必等它超时）；正常结束仍等待收尾
      if (!pending.length && activeSearchAbort) {
        try { activeSearchAbort.abort(); } catch (e) {}
      }
      await searchTask;
      activeSearchAbort = null;
      // 搜索扫描可能未进入 worker 轮次就完成全部组：结束前统一落盘（中止时也保存已取到的价）
      if (cacheDirty) { savePriceCache(); cacheDirty = false; }
      run.circuit_open = circuitOpen;
      run.aborted = abortRequested;
      if (activePriceAbort === priceCtl) activePriceAbort = null; // 不再阻断后续轮/出售
      // 最终统计按组状态汇总：续抓轮里先失败后成功的组只计成功，不重复计数
      groups.forEach((g) => {
        const n = g.members.length;
        if (g.state === 'priced') run.priced += n;
        else if (g.state === 'no_market') run.no_market += n;
        else run.failed += n;
      });
      run.done = run.priced + run.no_market + run.failed;
      api.lastPriceRun = run;
      onRateLimited = null; // v1.4：本轮结束，摘掉 429 即时退避钩子
      return items;
    },

    /** 计算定价方案（不提交）。opts: {priceMode, undercut, fixedPrice, minReceived, overrides}
     *  overrides: { [assetid]: 买家挂牌价(最小单位) }，单独改价优先于全局规则。
     *  返回 [{...item, ok, received, listing, overridden, error}]，供预览、确认窗与 sell 共用。 */
    plan(items, opts) {
      return buildPlan(items, opts);
    },

    /** v1.5：费用拆分。listing=买家挂牌价，返回 Steam 费 / 发行商费 / 到手价 */
    quote(listing, publisherFee) { return quoteListing(listing, publisherFee); },

    /** v1.5：按需获取物品市场详情（订单簿/成交量/挂单总数/历史价格） */
    marketDetails(item, opts) { return marketDetails(item, opts); },

    /** v1.5：账号 Steam 市场历史（只读，失败时返回空结果） */
    loadMarketHistory(start, count) { return loadMarketHistory(start, count); },

    /** 请求中止当前批量出售/抓价（同时取消在途搜索请求，避免停止被慢请求拖住） */
    stop() {
      abortRequested = true;
      if (activeSearchAbort) { try { activeSearchAbort.abort(); } catch (e) {} }
      if (activePriceAbort) { try { activePriceAbort.abort(); } catch (e) {} }
    },

    /** 批量上架。opts: {priceMode:'undercut'|'fixed', undercut:分, fixedPrice:分,
     *  minReceived:分, delayMin, delayMax, retryWaitMin, retryWaitMax, maxRetries, onProgress } */
    async sell(items, opts) {
      opts = opts || {};
      items = Array.isArray(items) ? items : [];
      abortRequested = false;
      errorStreak = 0; circuitOpen = false; // 上轮抓价遗留的熔断不得阻断本轮出售
      onRateLimited = null; // 出售阶段不参与抓价节流钩子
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
      const plans = buildPlan(items, opts); // 复用同一定价逻辑（不依赖 this 绑定）
      let stopHit = false;

      for (let i = 0; i < items.length; i++) {
        if (abortRequested || circuitOpen) { stopHit = true; break; }
        const item = items[i];
        const p = plans[i];
        const base = { name: item.name, assetid: item.assetid, amount: item.amount };
        if (!p.ok) {
          report.skipped++;
          const rec = Object.assign({}, base, { ok: false, skipped: true, error: p.error });
          report.results.push(rec);
          if (opts.onProgress) opts.onProgress(i + 1, items.length, rec);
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
            const rateLimited = !!(d && d.__rateLimited);
            if ((rateLimited || RETRY_MESSAGES.some((m) => message.startsWith(m))) && attempt < maxRetries) {
              attempt++;
              // v1.4：429 按 Retry-After（封顶 10s）等待，其余可重试错误用 30-45s 退避
              await sleepInterruptible(rateLimited
                ? Math.min(Number(d.__retryAfterMs) || 2000, 10000)
                : randInt(retryMin, retryMax));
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
      const sessionid = getSessionId();
      if (!sessionid) {
        return Promise.resolve({ success: false, message: '缺少 sessionid：请刷新 Steam 页面并确认已登录' });
      }
      if (listingId == null || listingId === '') {
        return Promise.resolve({ success: false, message: '缺少 listingId' });
      }
      const body = new URLSearchParams({ sessionid: sessionid });
      return jsonFetch(`/market/removelisting/${listingId}`, { method: 'POST', body: body });
    },
  };

  window.SteamSeller = api;
})();
