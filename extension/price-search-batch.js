/* =============================================================================
 * price-search-batch.js v4.0.0 —— SIM 底价抓取核心
 *   v3：四段流水线覆盖优先（搜索扫描 → 精确补查 → priceoverview → orderbook）
 *   v4：少人手操作 + 提速 —— 自适应节奏阶梯、429 自动冷却续跑、瞬态失败自动补轮、续跑不重扫
 *   v4.1：Service Worker 后台静默抓价支持 —— baseUrl / fetchCredentials / seedCache /
 *         install() 自动与 background.js 协同（读后台价格表秒出价、上报库存与钱包币种）
 *   v4.2：MAIN world 兼容 —— 引擎以 world:"MAIN" 注入时没有 chrome.* API，
 *         自动改走 window.postMessage ↔ bridge.js（ISOLATED）↔ background.js 中继
 *
 * 目标：把“有市场价却抓不到”压到接近 0，且绝不把失败/限流误判成“无市场价”。
 * 占用（请求数/耗时/内存）不为优，准确性优先。
 *
 * 四段流水线，上一段拿不到价才进下一段；任何一段拿到就落值并停止：
 *
 *   ① 搜索扫描   GET /market/search/render/?query=&start=0&count=100&search_descriptions=0
 *                &sort_column=default&sort_dir=desc&appid=730&norender=1
 *     一页 100 件。norender=1 返回结构化 results[]：{ hash_name, sell_price(钱包币种最小单位),
 *     sell_price_text, sell_listings }；没有 results 时回退解析 results_html（data-hash-name +
 *     .market_listing_price_with_fee 文本，兼容 $1.23 / 1,23 € / 1 234,56 ₽ 与零小数币种）。
 *     按 appid 扫“默认排序（热门优先）”前 scanPages 页（默认 12）；名称精确/归一化匹配都认。
 *     一页 0 新命中（<= scanStopHits，默认 0）就停扫转下一段。
 *
 *   ② 精确补查   剩余物品逐件 query=<精确 market_hash_name>（count=100，最多翻 exactMaxPages=3 页）。
 *     只认 hash_name 完全一致（或归一化后一致）的条目；有价即 priced。
 *
 *   ③ 权威确认   仍未拿到价的（搜索无结果 / 搜索无精确命中 / 条目无挂单价），逐件请求
 *                GET /market/priceoverview/?appid=&currency=<钱包币种>&market_hash_name=
 *     · success:true 且有 lowest_price → priced（本地化价格文本按币种正确解析）
 *     · success:true 无 lowest_price / success:false(HTTP 200) → no_market（权威无挂单）
 *     · 请求失败（重试耗尽/网络错误）→ 不下结论，进 ④
 *
 *   ④ 最后兜底   GET /market/orderbook/?q=Load&qp=[appid,"name"]（兼容 data.data 双层/单层）
 *     · amtMinSellOrder>0 → priced；内层 success 且 0 挂单 → no_market；
 *       顶层/内层 success:false → unknown（可能是软限流，保持 failed）
 *
 *   搜索阶段（①②）在 ③④ 开启时绝不直接判 no_market —— “无市场价”只由逐件权威端点说。
 *   全链仍解决不了的 → failed：不清空旧值、不缓存，下次点击只补这些。
 *
 * 缓存（sessionStorage，键带钱包币种）：
 *   有价 5 分钟 / 明确无挂单 30 分钟（TTL 分层，与原 engine 语义一致，刷新页面不丢）；
 *   命中直接落值，0 请求。useCache:false 关闭；api.clearCache() 清空。
 *
 * 风控与节奏（v4 自适应提速）：
 *   - 全模块单通道，任何时刻最多 1 个请求在飞；槽位在发请求前原子占位，失败不连发。
 *   - 间隔随机：起始 gapMin~gapMax（默认 1.6~2.4s ≈ 25~37 次/分）；每连续成功 rampEvery(4) 次
 *     就降一档 gapStep(300ms)，一路降到 gapFloorMin~gapFloorMax（默认 0.7~1.1s ≈ 55~85 次/分）。
 *     即：开头稳、顺手后自动提速；全程不超单通道安全线。
 *   - 429：优先 Retry-After，无则 30s 起指数退避（封顶 120s）；同时立刻把间隔抬到
 *     gapCeilMin~gapCeilMax（默认 5~8s 档）并清零成功计数 —— 被限流一次就更保守。
 *     重试 retries429 次仍 429 → 本轮先停手记 rate_limited / circuit_open，但不清已抓到的结果。
 *   - 自动续跑（少人手操作，默认开）：
 *       · 429 限流：自动冷却 rateLimitResumeMs(默认 15 分钟) 后再接着跑没抓到的，
 *         最多 maxRateLimitResumes(1) 次（Steam 429 是小时级惩罚，惩罚期内继续请求会续期，不能短间隔硬撞）。
 *         已扫完的 appid 续跑时不重扫（scanFinished），只补剩下的物品。
 *         续跑次数用尽仍是 429 → 保持 rate_limited / circuit_open（面板会提示稍后再试）。
 *       · 瞬态失败（网络抖动/解析异常/搜索歧义）：稍等 retryFailedDelayMs(4s) 自动补
 *         retryFailedRounds(1) 轮；仍失败才计数为 failed，交给用户下次只补这些。
 *       · 多轮在同一个 fetchPrices 调用内完成，stats.rounds 记录实际跑了多少轮
 *         （面板看到 rounds>1 会显示“自动续抓 N 轮”）。
 *   - 401/403、响应不是 JSON（登录页/风控页）→ 立刻停手，记 login_required（不自动续跑）。
 *   - maxRequests（默认 400）硬上限：到了就停，记 budget_exhausted（不自动续跑）。
 *   - stop() 立刻中止在途请求（AbortController）、打断自动冷却等待并停掉后续所有请求。
 *   - 再次调用 fetchPrices 会自动取消上一轮（每轮独立 run 对象，无全局竞态）。
 *
 * 与原 engine.js 的接口兼容：
 *   - fetchPrices(items, [concurrent], [onProgress], [opts]) 与 fetchPrices(items, opts) 均可；
 *   - 原地写 item.lowest（买家挂牌价，最小单位）/ item.buy_price = null / item.no_market；
 *     onProgress(done, total, itemRef)；
 *   - summary 在 api.lastRun（install 后同步到 SteamSeller.lastPriceRun）：
 *       { total, done, priced, no_market, failed, aborted, rate_limited, circuit_open,
 *         login_required, budget_exhausted, requests, pages, exact_queries,
 *         priceoverview_queries, orderbook_queries, cache_hits,
 *         rate_limit_resumes, retry_rounds, rounds, ms, error }
 *   - opts.priority（'appid|name' 数组）：②③④ 阶段按此顺序优先，首屏/已选卡片先出价。
 *
 * 接入原扩展（3 步）：
 *   1. 本文件放 extension/，manifest.json 的 content_scripts[].js 排在 "engine.js" 之前：
 *        "js": ["price-search-batch.js", "engine.js", ...]
 *   2. engine.js 里 `window.SteamSeller = api;` 之后加一行：
 *        if (window.SIMPriceSearch) window.SIMPriceSearch.install(window.SteamSeller);
 *   3. 完成。install() 会替换 SteamSeller.fetchPrices（回填 lastPriceRun），
 *      并让 SteamSeller.stop()（面板停止按钮）同时中止本模块。
 *   原 engine.js 里 priceMemo / orderbook / priceoverview 抓价代码变为死代码，可删。
 *
 * 可调参数（fetchPrices 的 opts，或改 SIMPriceSearch.defaults）：
 *   scanPages(12) scanMinItems(1) scanStopHits(0) exactFallback(true) exactCount(100) exactMaxPages(3)
 *   priceoverviewFallback(true) orderbookFallback(true) currency(null=自动钱包币种)
 *   节奏：gapMin(1600) gapMax(2400) gapFloorMin(700) gapFloorMax(1100) gapStep(300) rampEvery(4)
 *         gapCeilMin(5000) gapCeilMax(8000)
 *   retries429(1) backoff429BaseMs(30000) backoff429MaxMs(120000) cooldown429MinMs(5000)
 *   timeoutMs(20000) maxRequests(400)
 *   逐件端点预算：maxPriceoverviewPerRun(30) maxOrderbookPerRun(30)（<=0 不限）
 *   少人手操作：autoResumeOnRateLimit(true) maxRateLimitResumes(1) rateLimitResumeMs(900000=15分钟)
 *              rateLimitResumeMaxMs(1800000) retryFailedRounds(1) retryFailedDelayMs(4000)
 *   useCache(true) cacheTTLMs(300000) noMarketTTLMs(1800000) cacheKey('__sim_price_search_cache__')
 *   onlyMissing(false) priority([]) sortColumn('default') sortDir('desc') norender(true)
 *   priceUnit(自动: 钱包币种/SteamSeller.meta.price_unit)
 * ========================================================================== */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.SIMPriceSearch = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
  'use strict';

  var VERSION = '4.2.0';
  var SEARCH_PATH = '/market/search/render/';
  var PRICEOVERVIEW_PATH = '/market/priceoverview/';
  var ORDERBOOK_PATH = '/market/orderbook/';
  var PAGE_SIZE = 100;
  var EXACT_COUNT = 100;         // 精确补查每页条数（接口上限 100）
  var EXACT_MAX_PAGES = 3;       // 精确补查最多翻几页
  var CACHE_MAX_ENTRIES = 3000;
  // 与 engine.js 一致：这些币种字符串里没有 2 位小数（仅本地化文本解析用）
  var ZERO_DECIMAL_CODES = [8, 24, 28, 29, 30, 34, 38]; // JPY CLP KRW VND IDR CRC UYU

  var DEFAULTS = {
    scanPages: 12,
    scanMinItems: 1,
    scanStopHits: 0,          // 一页 0 命中才停扫（覆盖优先，占用不考虑）
    exactFallback: true,
    exactCount: EXACT_COUNT,
    exactMaxPages: EXACT_MAX_PAGES,
    priceoverviewFallback: true, // 搜索两段都拿不到结论时，逐件 /market/priceoverview 权威确认
    orderbookFallback: true,     // priceoverview 请求失败时，/market/orderbook 最后兜底
    // 自适应节奏：起始 gapMin~gapMax，连续成功 rampEvery 次降 gapStep（到 gapFloorMin~Max 为止）；
    // 一旦 429，立刻抬到 gapCeil 档并冷却。
    gapMin: 1600,
    gapMax: 2400,
    gapFloorMin: 700,
    gapFloorMax: 1100,
    gapCeilMin: 5000,
    gapCeilMax: 8000,
    gapStep: 300,
    rampEvery: 4,
    retries429: 1,
    backoff429BaseMs: 30000,
    backoff429MaxMs: 120000,
    cooldown429MinMs: 5000,
    timeoutMs: 20000,
    maxRequests: 400,
    // 逐件端点预算：priceoverview / orderbook 是重限流端点（社区实测约 20 次/分，超两三百次可能封数小时），
    // 单轮最多各发这么多次，超出的留 failed 下次再补（有缓存，不会反复烧）
    maxPriceoverviewPerRun: 30,
    maxOrderbookPerRun: 30,
    // 少人手操作：429 自动冷却后续跑；瞬态失败自动补轮
    // 429 默认冷却 15 分钟（惩罚期内继续请求会续期，不能 60s 就回头撞）
    autoResumeOnRateLimit: true,
    maxRateLimitResumes: 1,
    rateLimitResumeMs: 900000,
    rateLimitResumeMaxMs: 1800000,
    retryFailedRounds: 1,
    retryFailedDelayMs: 4000,
    useCache: true,
    cacheTTLMs: 5 * 60 * 1000,
    noMarketTTLMs: 30 * 60 * 1000,
    cacheKey: '__sim_price_search_cache__',
    onlyMissing: false,
    priority: [],
    baseUrl: '',              // 接口前缀；Service Worker 里传 'https://steamcommunity.com'（SW 无页面源）
    fetchCredentials: 'auto', // auto：页面里 same-origin，Service Worker 里 include（配合 host_permissions 带登录 cookie）
    sortColumn: 'default',
    sortDir: 'desc',
    norender: true,
    currency: null,           // priceoverview 的 currency 参数；null=自动读 g_rgWalletInfo.wallet_currency
  };

  // ---- 小工具 -----------------------------------------------------------------
  function nowMs() { return Date.now(); }
  function randInt(a, b) {
    var lo = Number(a) || 0, hi = Number(b) || 0;
    if (hi < lo) { var t = lo; lo = hi; hi = t; }
    return lo + Math.floor(Math.random() * (hi - lo + 1));
  }
  function toInt(v) {
    if (typeof v === 'number') return isFinite(v) ? Math.trunc(v) : 0;
    if (typeof v === 'string') { var n = parseInt(v.replace(/[^\d]/g, ''), 10); return isNaN(n) ? 0 : n; }
    return 0;
  }
  function safeDecode(s) { try { return decodeURIComponent(String(s)); } catch (e) { return String(s); } }
  function decodeEntities(s) {
    return String(s == null ? '' : s)
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#0*39;|&#x0*27;/gi, "'")
      .replace(/&nbsp;|&#0*160;/gi, ' ');
  }

  // 可被 run.stopped 打断的睡眠（200ms 粒度）
  function sleepRun(ms, run) {
    return new Promise(function (resolve) {
      var left = Math.max(0, ms | 0);
      (function step() {
        if (run.stopped || left <= 0) return resolve();
        var t = Math.min(200, left);
        left -= t;
        setTimeout(step, t);
      })();
    });
  }

  function getPriceUnit() {
    try {
      var w = (root && root.g_rgWalletInfo) || {};
      if (w.wallet_currency != null) {
        var code = Number(w.wallet_currency);
        return ZERO_DECIMAL_CODES.indexOf(code) !== -1 ? 1 : 100;
      }
    } catch (e) { /* ignore */ }
    try {
      var seller = root && root.SteamSeller;
      var pu = seller && seller.meta && seller.meta.price_unit;
      if (pu === 1 || pu === 100) return pu;
    } catch (e2) { /* ignore */ }
    return 100;
  }

  function getCurrencyCode() {
    try {
      var w = (root && root.g_rgWalletInfo) || {};
      if (w.wallet_currency != null) {
        var c = Number(w.wallet_currency);
        if (isFinite(c) && c > 0) return c;
      }
    } catch (e) { /* ignore */ }
    return 1;
  }

  // 名称归一化（仅用于匹配兜底：首尾空白、连续空白、大小写、NFC 差异）
  function normKey(s) {
    var t = String(s == null ? '' : s);
    try { if (t.normalize) t = t.normalize('NFC'); } catch (e) { /* ignore */ }
    return t.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  // 本地化价格文本 → 最小单位整数（与 engine.js parsePrice 同逻辑；results_html / priceoverview 用）
  function parseLocalizedPrice(str, unit) {
    if (!str) return 0;
    if (unit == null) unit = getPriceUnit();
    var s = String(str).replace(/&nbsp;|&#0*160;/gi, ' ').replace(/[^\d.,\s]/g, '').replace(/\s/g, '');
    if (!s) return 0;
    var lastComma = s.lastIndexOf(','), lastDot = s.lastIndexOf('.');
    var decSep = null;
    if (lastComma >= 0 && lastDot >= 0) decSep = lastComma > lastDot ? ',' : '.';
    else if (lastComma >= 0) decSep = (s.length - lastComma - 1 === 2) ? ',' : null;
    else if (lastDot >= 0) decSep = (s.length - lastDot - 1 === 2) ? '.' : null;
    if (decSep === ',') s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
    var val = parseFloat(s);
    return isNaN(val) ? 0 : Math.round(val * unit);
  }

  function isWorkerEnv() {
    try { return typeof window === 'undefined' && typeof importScripts === 'function'; } catch (e) { return false; }
  }
  function baseOf(cfg) {
    return cfg && cfg.baseUrl ? String(cfg.baseUrl).replace(/\/+$/, '') : '';
  }
  function buildSearchUrl(appid, p) {
    var cfg = p.cfg || {};
    var parts = [
      'query=' + encodeURIComponent(p.query || ''),
      'start=' + (Number(p.start) || 0),
      'count=' + (Number(p.count) || PAGE_SIZE),
      'search_descriptions=0',
      'sort_column=' + encodeURIComponent(cfg.sortColumn || 'default'),
      'sort_dir=' + encodeURIComponent(cfg.sortDir || 'desc'),
      'appid=' + encodeURIComponent(String(appid)),
      'norender=' + (cfg.norender === false ? 0 : 1),
    ];
    return baseOf(cfg) + SEARCH_PATH + '?' + parts.join('&');
  }

  // ---- 解析搜索响应 ------------------------------------------------------------

  function parseResultsHtml(html, priceUnit) {
    var rows = [];
    if (!html) return rows;
    if (typeof DOMParser !== 'undefined') {
      try {
        var doc = new DOMParser().parseFromString(String(html), 'text/html');
        var links = doc.querySelectorAll('a.market_listing_row_link');
        for (var i = 0; i < links.length; i++) {
          var a = links[i];
          var hash = a.getAttribute('data-hash-name') || '';
          if (!hash) {
            var id = a.getAttribute('id') || ''; // resultlink_730_<encoded>
            var mi = /^resultlink_[^_]+_(.+)$/.exec(id);
            if (mi) hash = safeDecode(mi[1]);
          }
          if (!hash) {
            var href = a.getAttribute('href') || '';
            var mh = /\/market\/listings\/[^/]+\/([^/?#]+)/.exec(href);
            if (mh) hash = safeDecode(mh[1]);
          }
          if (!hash) continue;
          var feeEl = a.querySelector('.market_listing_price_with_fee') ||
                      a.querySelector('.market_listing_their_price .market_listing_price') ||
                      a.querySelector('.market_listing_price');
          var priceText = feeEl ? String(feeEl.textContent || '').trim() : '';
          var qtyEl = a.querySelector('.market_listing_num_listings_qty');
          rows.push({
            hash_name: decodeEntities(hash),
            sell_price: parseLocalizedPrice(priceText, priceUnit),
            sell_listings: qtyEl ? toInt(qtyEl.textContent) : 0,
            sell_price_text: priceText,
          });
        }
        if (rows.length) return rows;
      } catch (e) { /* 回退正则 */ }
    }
    // 无 DOM（测试环境）或 DOM 解析失败：正则兜底
    var blocks = String(html).split(/<a\b(?=[^>]*class="[^"]*market_listing_row_link)/i).slice(1);
    for (var k = 0; k < blocks.length; k++) {
      var block = blocks[k].split(/<\/a>/i)[0] || blocks[k];
      var headEnd = block.indexOf('>');
      var attrStr = headEnd > 0 ? block.slice(0, headEnd) : block.slice(0, 600);
      var hash2 = '';
      var m1 = /data-hash-name="([^"]*)"/i.exec(attrStr);
      if (m1) hash2 = m1[1];
      if (!hash2) { var m2 = /id="resultlink_[^_]+_([^"]+)"/i.exec(attrStr); if (m2) hash2 = safeDecode(m2[1]); }
      if (!hash2) { var m3 = /href="[^"]*\/market\/listings\/[^/]+\/([^"?#]+)/i.exec(attrStr); if (m3) hash2 = safeDecode(m3[1]); }
      if (!hash2) continue;
      var pm = /class="[^"]*market_listing_price_with_fee[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
      if (!pm) pm = /class="[^"]*market_listing_price[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
      var priceText2 = pm ? decodeEntities(pm[1].replace(/<[^>]*>/g, '')).trim() : '';
      var qm = /class="[^"]*market_listing_num_listings_qty[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
      rows.push({
        hash_name: decodeEntities(hash2),
        sell_price: parseLocalizedPrice(priceText2, priceUnit),
        sell_listings: qm ? toInt(decodeEntities(qm[1].replace(/<[^>]*>/g, ''))) : 0,
        sell_price_text: priceText2,
      });
    }
    return rows;
  }

  /**
   * 解析 /market/search/render 的 JSON；失败（success 不为 true / 无可用字段）返回 null。
   * 返回 { total_count, start, pagesize, rows:[{hash_name,sell_price,sell_listings,sell_price_text}] }
   */
  function parseSearchResponse(json, priceUnit) {
    if (!json || typeof json !== 'object' || json.success !== true) return null;
    if (priceUnit == null) priceUnit = getPriceUnit();
    var out = {
      total_count: Math.max(0, toInt(json.total_count)),
      start: Math.max(0, toInt(json.start)),
      pagesize: Math.max(0, toInt(json.pagesize)) || PAGE_SIZE,
      rows: [],
    };
    if (Array.isArray(json.results)) { // norender=1 的结构化结果（空数组也是权威应答）
      for (var i = 0; i < json.results.length; i++) {
        var r = json.results[i] || {};
        var hash = String(r.hash_name || r.name || '');
        if (!hash) continue;
        var price = toInt(r.sell_price);
        if (!price && r.sell_price_text) price = parseLocalizedPrice(r.sell_price_text, priceUnit);
        out.rows.push({
          hash_name: hash,
          sell_price: price,
          sell_listings: toInt(r.sell_listings),
          sell_price_text: r.sell_price_text || '',
        });
      }
      return out;
    }
    if (typeof json.results_html === 'string') {
      out.rows = parseResultsHtml(json.results_html, priceUnit);
      return out;
    }
    if (out.total_count === 0) return out; // success:true + 0 条结果：权威“无结果”
    return null;
  }

  /**
   * 解析 /market/priceoverview 的 JSON。
   * 返回 { state: 'priced'|'no_market'|'unknown', price }
   *  - success:true 且 lowest_price 可解析 → priced（买家挂牌价，最小单位）
   *  - success:true 但无 lowest_price（只有在求购单/无成交）→ no_market
   *  - success:false（HTTP 200 业务应答）→ no_market（与原 engine 语义一致：市场明确无记录）
   */
  function parsePriceoverview(json, priceUnit) {
    if (!json || typeof json !== 'object') return { state: 'unknown', price: 0 };
    if (json.success !== true) return { state: 'no_market', price: 0 };
    var low = parseLocalizedPrice(json.lowest_price, priceUnit);
    if (low > 0) return { state: 'priced', price: low };
    return { state: 'no_market', price: 0 };
  }

  /**
   * 解析 /market/orderbook 的 JSON（兼容 data.data 双层与 data 单层）。
   * 返回 { state: 'priced'|'no_market'|'unknown', price }
   *  - success:true 且内层 success!==false 且 amtMinSellOrder>0 → priced
   *  - success:true 且内层 success!==false 但没有挂单 → no_market（权威 0 挂单）
   *  - 顶层/内层 success:false → unknown（可能是软限流，不下结论）
   */
  function parseOrderbook(json) {
    if (!json || typeof json !== 'object') return { state: 'unknown', price: 0 };
    // 真实 Steam 响应为 { data: { success: true, data: { amtMinSellOrder, ... } } }，
    // 顶层没有 success；旧版只认 json.success 会把全部 200 应答误判 unknown。
    var wrap = json.data && typeof json.data === 'object' ? json.data : null;
    var okTop = json.success === true || json.success === 1;
    var okWrap = wrap && (wrap.success === true || wrap.success === 1);
    if (!okTop && !okWrap) return { state: 'unknown', price: 0 };
    var node = wrap && wrap.data ? wrap.data : wrap;
    if (!node || typeof node !== 'object') return { state: 'unknown', price: 0 };
    if (node.success === false) return { state: 'unknown', price: 0 };
    var raw = node.amtMinSellOrder != null ? node.amtMinSellOrder : node.lowest_sell_order;
    var low = parseInt(raw, 10);
    if (!isNaN(low) && low > 0) return { state: 'priced', price: low };
    return { state: 'no_market', price: 0 };
  }

  // ---- sessionStorage 价格缓存（按条目分层 TTL）---------------------------------

  function cacheStorage() {
    try { return root && root.sessionStorage ? root.sessionStorage : null; } catch (e) { return null; }
  }
  // 缓存键带钱包币种：同标签页换账号/币种时不会串用旧价
  function cacheKeyOf(cfg) {
    var tag = '';
    try {
      var w = (root && root.g_rgWalletInfo) || {};
      if (w.wallet_currency != null) tag = ':' + Number(w.wallet_currency);
    } catch (e) { /* ignore */ }
    return cfg.cacheKey + tag;
  }
  function cacheTTLFor(price, cfg) { return price > 0 ? cfg.cacheTTLMs : cfg.noMarketTTLMs; }

  function loadCache(cfg) {
    var map = new Map();
    var st = cacheStorage();
    if (!st) return map;
    try {
      var raw = st.getItem(cacheKeyOf(cfg));
      if (!raw) return map;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return map;
      var now = nowMs();
      Object.keys(obj).forEach(function (k) {
        var e = obj[k];
        if (!e || typeof e !== 'object' || typeof e.ts !== 'number') return;
        var p = toInt(e.p);
        var ttl = Number(e.ttl) > 0 ? Number(e.ttl) : cacheTTLFor(p, cfg);
        if (now - e.ts > ttl) return; // 过期丢弃
        map.set(k, { p: p, ts: e.ts, ttl: ttl });
      });
    } catch (e) { /* 隐私模式/坏数据：降级为空缓存 */ }
    return map;
  }

  function saveCache(map, cfg) {
    var st = cacheStorage();
    if (!st) return;
    try {
      var now = nowMs();
      var keys = Array.from(map.keys());
      // 清过期 + 超量淘汰最旧
      keys.forEach(function (k) {
        var e = map.get(k);
        if (!e || now - e.ts > (e.ttl || cacheTTLFor(e.p, cfg))) map.delete(k);
      });
      if (map.size > CACHE_MAX_ENTRIES) {
        var arr = Array.from(map.entries()).sort(function (a, b) { return a[1].ts - b[1].ts; });
        var drop = map.size - CACHE_MAX_ENTRIES;
        for (var i = 0; i < drop; i++) map.delete(arr[i][0]);
      }
      var out = {};
      map.forEach(function (e, k) { out[k] = { p: e.p, ts: e.ts, ttl: e.ttl }; });
      st.setItem(cacheKeyOf(cfg), JSON.stringify(out));
    } catch (e2) { /* 配额/隐私模式：忽略 */ }
  }

  // ---- 运行期状态（每个 run 独立，支持“新调用自动取消旧调用”）--------------------

  var currentRun = null;

  function clampNum(v, lo, hi) {
    v = Number(v);
    if (!isFinite(v)) v = lo;
    return Math.max(lo, Math.min(hi, v));
  }
  function createRun(cfg) {
    return {
      stopped: false, nextSlotAt: 0, controllers: [],
      gapLo: clampNum(cfg && cfg.gapMin, 0, 600000),
      gapHi: Math.max(clampNum(cfg && cfg.gapMin, 0, 600000), clampNum(cfg && cfg.gapMax, 0, 600000)),
      okStreak: 0,
    };
  }
  // 连续成功 → 阶梯降间隔（提速）
  function noteGapOk(run, cfg) {
    run.okStreak++;
    var every = Math.max(1, Number(cfg.rampEvery) || 4);
    if (run.okStreak % every !== 0) return;
    var step = Math.max(0, Number(cfg.gapStep) || 300);
    var floorLo = clampNum(cfg.gapFloorMin, 0, run.gapLo);
    var floorHi = clampNum(cfg.gapFloorMax, 0, run.gapHi);
    run.gapLo = Math.max(floorLo, run.gapLo - step);
    run.gapHi = Math.max(floorHi, run.gapHi - step);
    if (run.gapHi < run.gapLo) run.gapHi = run.gapLo;
  }
  // 429 → 立刻抬到保守档（失败不连发，也保护账号）
  function noteGap429(run, cfg) {
    run.okStreak = 0;
    var baseLo = clampNum(cfg.gapMin, 0, 600000);
    var ceilLo = Math.max(baseLo, clampNum(cfg.gapCeilMin, 0, 600000));
    var ceilHi = Math.max(ceilLo, clampNum(cfg.gapCeilMax, 0, 600000));
    run.gapLo = Math.min(ceilLo, Math.max(run.gapLo * 2, baseLo * 2));
    run.gapHi = Math.min(ceilHi, Math.max(run.gapHi * 2, run.gapLo + 600));
  }
  function stopRun(run) {
    if (!run) return;
    run.stopped = true;
    for (var i = 0; i < run.controllers.length; i++) { try { run.controllers[i].abort(); } catch (e) {} }
    run.controllers.length = 0;
  }

  // ---- HTTP：单通道限速 + 429 冷却 + 超时 + 预算 + 可中止 ------------------------

  function parseRetryAfter(v) {
    if (v == null) return 0;
    var s = String(v).trim();
    if (/^\d+$/.test(s)) return Math.max(0, parseInt(s, 10) * 1000);
    var t = Date.parse(s);
    if (!isNaN(t)) return Math.max(0, t - nowMs());
    return 0;
  }

  function requestJson(url, cfg, run, stats, reqOpts) {
    var maxAttempts = Math.max(0, Number(cfg.retries429) || 0) + 1;
    var backoff = Math.max(1000, Number(cfg.backoff429BaseMs) || 30000);
    var backoffMax = Math.max(backoff, Number(cfg.backoff429MaxMs) || 120000);
    var cooldownMin = Math.max(0, Number(cfg.cooldown429MinMs) || 0);
    var maxRequests = Math.max(1, Number(cfg.maxRequests) || 150);
    var last = { ok: false, status: 0, error: '未知错误' };
    var credMode = cfg.fetchCredentials;
    if (!credMode || credMode === 'auto') credMode = isWorkerEnv() ? 'include' : 'same-origin';

    function attemptLoop(attemptsLeft) {
      if (run.stopped) return Promise.resolve({ ok: false, aborted: true, status: 0, error: '已停止' });
      if (stats.requests >= maxRequests) {
        return Promise.resolve({ ok: false, budgetExhausted: true, status: 0, error: '本轮请求数已达上限（' + maxRequests + '）' });
      }
      var wait = run.nextSlotAt - nowMs();
      return (wait > 0 ? sleepRun(wait, run) : Promise.resolve()).then(function () {
        if (run.stopped) return { ok: false, aborted: true, status: 0, error: '已停止' };
        if (stats.requests >= maxRequests) {
          return { ok: false, budgetExhausted: true, status: 0, error: '本轮请求数已达上限（' + maxRequests + '）' };
        }
        // 原子占住下一个槽位（成败都推进，失败也不会连发）
        run.nextSlotAt = Math.max(nowMs(), run.nextSlotAt) + randInt(run.gapLo, run.gapHi);
        stats.requests++;

        var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var timer = null;
        if (ctrl) {
          run.controllers.push(ctrl);
          timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, Math.max(1000, Number(cfg.timeoutMs) || 20000));
        }
        function cleanup() {
          if (timer) clearTimeout(timer);
          if (ctrl) { var idx = run.controllers.indexOf(ctrl); if (idx !== -1) run.controllers.splice(idx, 1); }
        }
        var f = root && root.fetch;
        if (typeof f !== 'function') { cleanup(); return { ok: false, status: 0, error: '环境无 fetch' }; }

        return Promise.resolve()
          .then(function () {
            return f.call(root, url, {
              method: 'GET',
              credentials: credMode,
              cache: 'no-store',
              headers: {
                'Accept': 'application/json, text/plain, */*',
                'X-Requested-With': 'XMLHttpRequest',
              },
              signal: ctrl ? ctrl.signal : undefined,
            });
          })
          .then(function (res) {
            cleanup();
            if (run.stopped) return { ok: false, aborted: true, status: 0, error: '已停止' };
            var status = Number(res && res.status) || 0;

            if (status === 429) {
              noteGap429(run, cfg);
              var ra = parseRetryAfter(res.headers && res.headers.get ? res.headers.get('Retry-After') : null);
              var cd = Math.min(Math.max(ra || backoff, cooldownMin), backoffMax);
              run.nextSlotAt = Math.max(run.nextSlotAt, nowMs() + cd);
              last = { ok: false, status: 429, rateLimited: true, error: '被 Steam 限流（429）', retryAfterMs: cd };
              backoff = Math.min(backoff * 2, backoffMax);
              if (attemptsLeft <= 1) return last;
              return sleepRun(cd, run).then(function () {
                if (run.stopped) return { ok: false, aborted: true, status: 429, error: '已停止' };
                return attemptLoop(attemptsLeft - 1);
              });
            }
            if (status === 401 || status === 403) {
              return { ok: false, status: status, loginRequired: true, error: '登录态失效或无权限（HTTP ' + status + '）' };
            }
            if (status >= 400) {
              last = { ok: false, status: status, error: 'HTTP ' + status };
              if (attemptsLeft <= 1) return last;
              return sleepRun(randInt(1500, 3000), run).then(function () {
                if (run.stopped) return { ok: false, aborted: true, status: status, error: '已停止' };
                return attemptLoop(attemptsLeft - 1);
              });
            }
            return Promise.resolve(res.text()).then(function (text) {
              if (run.stopped) return { ok: false, aborted: true, status: status, error: '已停止' };
              var body = null;
              try { body = JSON.parse(text); } catch (e) { body = null; }
              if (!body) {
                return { ok: false, status: status, loginRequired: true, error: '响应不是 JSON（可能登录态失效或被风控挑战）' };
              }
              if (body.success !== true) {
                // priceoverview / orderbook：HTTP 200 + success:false 是业务应答，交给调用方解释
                if (reqOpts && reqOpts.acceptFalse) { noteGapOk(run, cfg); return { ok: true, status: status, data: body }; }
                last = { ok: false, status: status, error: '搜索接口返回 success=false' };
                if (attemptsLeft <= 1) return last;
                return sleepRun(randInt(1500, 3000), run).then(function () {
                  if (run.stopped) return { ok: false, aborted: true, status: status, error: '已停止' };
                  return attemptLoop(attemptsLeft - 1);
                });
              }
              noteGapOk(run, cfg);
              return { ok: true, status: status, data: body };
            });
          })
          .catch(function (err) {
            cleanup();
            if (run.stopped) return { ok: false, aborted: true, status: 0, error: '已停止' };
            last = { ok: false, status: 0, error: '网络错误/超时' };
            if (attemptsLeft <= 1) return last;
            return sleepRun(randInt(1500, 3000), run).then(function () {
              if (run.stopped) return { ok: false, aborted: true, status: 0, error: '已停止' };
              return attemptLoop(attemptsLeft - 1);
            });
          });
      });
    }
    return attemptLoop(maxAttempts);
  }

  // 把请求失败写进 run 汇总；返回是否属于“整轮必须停手”的致命失败
  function noteFailure(r, run) {
    if (!r) return false;
    if (r.aborted) { run.aborted = true; return true; }
    if (r.rateLimited) {
      run.rate_limited = true;
      run.circuit_open = true; // 面板据此不再自动续抓
      run.error = r.error || '被 Steam 限流（429）';
      return true;
    }
    if (r.loginRequired) { run.login_required = true; run.error = r.error || '登录态失效'; return true; }
    if (r.budgetExhausted) { run.budget_exhausted = true; run.error = r.error || '本轮请求数已达上限'; return true; }
    if (r.error) run.error = r.error;
    return false;
  }

  // ---- 模块导出 -----------------------------------------------------------------

  // ---- 与 background.js（MV3 Service Worker 静默抓价）的协同；非扩展环境自动跳过 ----------
  // 两种通道：
  //   1) 直接通道：内容脚本在 ISOLATED world 时有 chrome.runtime / chrome.storage.local；
  //   2) 中继通道：本扩展 manifest 的 content_scripts 是 world:"MAIN"（页面世界），没有 chrome.*，
  //      通过 window.postMessage ↔ bridge.js（ISOLATED world）↔ background.js。
  var __simSeq = 0;
  var __bridgeDead = false; // 一次超时就认定没有 bridge，后续不再等

  function getChrome() {
    try {
      var c = root && root.chrome;
      if (!c || !c.runtime || !c.runtime.id) return null;
      return c;
    } catch (e) { return null; }
  }
  function hasDirectChrome() {
    var c = getChrome();
    return !!(c && c.storage && c.storage.local && typeof c.storage.local.get === 'function' && typeof c.runtime.sendMessage === 'function');
  }
  function hasBridge() {
    if (__bridgeDead) return false;
    try { return !!(root && typeof root.postMessage === 'function' && typeof root.addEventListener === 'function'); } catch (e) { return false; }
  }
  function canTalkToBg() { return hasDirectChrome() || hasBridge(); }

  function chromeGet(keys) {
    var c = getChrome();
    return new Promise(function (resolve) {
      try {
        if (!c || !c.storage || !c.storage.local || typeof c.storage.local.get !== 'function') return resolve(null);
        c.storage.local.get(keys, function (data) { resolve(data || null); });
      } catch (e) { resolve(null); }
    });
  }
  function bridgeCall(type, payload, timeoutMs) {
    return new Promise(function (resolve) {
      try {
        if (!hasBridge()) return resolve(null);
        var id = 'sim' + (++__simSeq) + '_' + Math.floor(Math.random() * 1e6);
        var done = false;
        var timer = setTimeout(function () {
          if (done) return;
          done = true;
          try { root.removeEventListener('message', onMsg); } catch (e) {}
          __bridgeDead = true; // 没有 bridge.js：别每次都白等
          resolve(null);
        }, Math.max(120, Number(timeoutMs) || 600));
        function onMsg(ev) {
          var d = ev && ev.data;
          if (!d || d.__sim !== 'res' || d.id !== id) return;
          if (done) return;
          done = true;
          clearTimeout(timer);
          try { root.removeEventListener('message', onMsg); } catch (e) {}
          resolve(d.data == null ? null : d.data);
        }
        root.addEventListener('message', onMsg);
        root.postMessage({ __sim: 'req', id: id, type: type, payload: payload || {} }, '*');
      } catch (e) { resolve(null); }
    });
  }
  // 读后台价格表（sim_bg_prices）：直通道或 bridge 通道
  function getSeedPrices() {
    if (hasDirectChrome()) {
      return chromeGet(['sim_bg_prices']).then(function (data) {
        return data && data.sim_bg_prices ? data.sim_bg_prices : null;
      });
    }
    if (!hasBridge()) return Promise.resolve(null);
    return bridgeCall('sim:getPrices', {}, 800).then(function (resp) {
      return resp && resp.prices ? resp.prices : null;
    });
  }
  function postBg(msg) {
    if (hasDirectChrome()) {
      var c = getChrome();
      try {
        c.runtime.sendMessage(msg, function () { try { void c.runtime.lastError; } catch (e) {} });
      } catch (e) { /* ignore */ }
      return;
    }
    try {
      if (hasBridge()) root.postMessage({ __sim: 'req', id: 'simf' + (++__simSeq), type: msg.type, payload: msg }, '*');
    } catch (e) { /* ignore */ }
  }
  function reportInventory(items) {
    if (!canTalkToBg()) return;
    var seen = {}, out = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it) continue;
      var appid = String(it.appid == null ? '' : it.appid);
      var name = String(it.name == null ? '' : it.name);
      if (!appid || !name) continue;
      var k = appid + '|' + name;
      if (seen[k]) continue;
      seen[k] = 1;
      out.push({ appid: appid, name: name });
    }
    if (out.length) postBg({ type: 'sim:inventory', items: out });
    try {
      var w = root.g_rgWalletInfo || {};
      if (w.wallet_currency != null) {
        postBg({ type: 'sim:wallet', currency: Number(w.wallet_currency), priceUnit: getPriceUnit() });
      }
    } catch (e) { /* ignore */ }
  }

  var api = {
    version: VERSION,
    defaults: DEFAULTS,
    lastRun: null,
    stop: function () { stopRun(currentRun); },
    clearCache: function (cacheKey) {
      var base = cacheKey || DEFAULTS.cacheKey;
      try {
        var st = cacheStorage();
        if (!st) return;
        for (var i = st.length - 1; i >= 0; i--) {
          var k = st.key(i);
          if (k === base || (k && k.indexOf(base + ':') === 0)) st.removeItem(k);
        }
      } catch (e) { /* ignore */ }
    },
    /**
     * 把外部价格表（与缓存同构：{ 'appid|name': { p, ts, ttl } }）灌进本页缓存；
     * 例如 background.js 定时抓到的 sim_bg_prices → 面板打开的瞬间就能 0 请求出价。
     * 已过期/比现有缓存旧的条目自动忽略；返回实际采纳条数。
     */
    seedCache: function (entries, opts) {
      if (!entries || typeof entries !== 'object') return 0;
      var cfg = Object.assign({}, DEFAULTS, opts || {});
      var cache = loadCache(cfg);
      var now = nowMs(), added = 0;
      Object.keys(entries).forEach(function (k) {
        var e = entries[k];
        if (!e || typeof e !== 'object' || typeof e.ts !== 'number') return;
        var p = toInt(e.p);
        var ttl = Number(e.ttl) > 0 ? Number(e.ttl) : cacheTTLFor(p, cfg);
        if (now - e.ts > ttl) return;
        var cur = cache.get(k);
        if (cur && cur.ts >= e.ts) return;
        cache.set(k, { p: p, ts: e.ts, ttl: ttl });
        added++;
      });
      if (added) saveCache(cache, cfg);
      return added;
    },
    _internals: {
      buildSearchUrl: buildSearchUrl,
      parseSearchResponse: parseSearchResponse,
      parseResultsHtml: parseResultsHtml,
      parseLocalizedPrice: parseLocalizedPrice,
      parsePriceoverview: parsePriceoverview,
      parseOrderbook: parseOrderbook,
      normKey: normKey,
    },

    /**
     * fetchPrices(items, [concurrent], [onProgress], [opts])  —— 兼容原引擎签名
     * 原地写 items 的 lowest / buy_price / no_market；返回 Promise<items>，汇总在 api.lastRun。
     */
    fetchPrices: function (items, concurrentOrOpts, onProgressMaybe, optsMaybe) {
      var opts = {};
      if (typeof concurrentOrOpts === 'number') {
        opts = Object.assign({}, optsMaybe || {});
        if (typeof onProgressMaybe === 'function') opts.onProgress = onProgressMaybe;
      } else if (concurrentOrOpts && typeof concurrentOrOpts === 'object') {
        opts = Object.assign({}, concurrentOrOpts);
      }
      var cfg = Object.assign({}, DEFAULTS, opts);
      var onProgress = typeof cfg.onProgress === 'function' ? cfg.onProgress : null;
      var priceUnit = cfg.priceUnit != null ? Number(cfg.priceUnit) : getPriceUnit();

      // 取消仍在跑的上一轮，开启全新一轮
      stopRun(currentRun);
      var run = createRun(cfg);
      currentRun = run;
      var startedAt = nowMs();

      var list = Array.isArray(items) ? items : [];
      var total = list.length;
      var stats = {
        total: total, done: 0, priced: 0, no_market: 0, failed: 0,
        aborted: false, rate_limited: false, circuit_open: false, login_required: false,
        budget_exhausted: false,
        requests: 0, pages: 0, exact_queries: 0, priceoverview_queries: 0, orderbook_queries: 0,
        cache_hits: 0, rate_limit_resumes: 0, retry_rounds: 0, rounds: 1, ms: 0, error: '',
      };

      // 按 appid|name 分组：同名物品共享一次查询结果
      var groups = [];
      var byKey = new Map();
      for (var i = 0; i < total; i++) {
        var it = list[i];
        if (!it) continue;
        var appid = String(it.appid == null ? '' : it.appid);
        var name = String(it.name == null ? '' : it.name);
        if (!appid || !name) continue; // 缺字段：不处理，最后计 failed
        var key = appid + '|' + name;
        var g = byKey.get(key);
        if (!g) { g = { key: key, appid: appid, name: name, members: [], state: '', price: 0 }; byKey.set(key, g); groups.push(g); }
        g.members.push(it);
      }
      var covered = 0;
      for (var c0 = 0; c0 < groups.length; c0++) covered += groups[c0].members.length;

      // 优先级（'appid|name' → 序号），精确补查时先抓可视/已选卡片
      var prioIdx = new Map();
      if (Array.isArray(cfg.priority)) {
        cfg.priority.forEach(function (k, idx) {
          var ks = String(k);
          if (!prioIdx.has(ks)) prioIdx.set(ks, idx);
        });
      }

      var resolvedCount = 0;
      function resolveGroup(g, state, price) {
        if (g.state) return;
        g.state = state;
        g.price = price || 0;
        if (state === 'priced') {
          for (var j = 0; j < g.members.length; j++) {
            g.members[j].lowest = price;
            g.members[j].buy_price = null; // 搜索接口无最高求购价
            g.members[j].no_market = false;
          }
        } else if (state === 'no_market') {
          for (var k = 0; k < g.members.length; k++) g.members[k].no_market = true;
        }
        resolvedCount += g.members.length;
        if (onProgress) {
          try { onProgress(resolvedCount, total, g.members[0] || null); } catch (e) { /* 回调异常不影响抓取 */ }
        }
      }

      function mustStop() {
        return run.stopped || stats.aborted || stats.rate_limited || stats.login_required || stats.budget_exhausted;
      }

      // 预阶段 A：onlyMissing —— 已有 lowest 的组直接算解决
      if (cfg.onlyMissing) {
        for (var om = 0; om < groups.length; om++) {
          var gg = groups[om];
          var all = gg.members.length > 0;
          for (var mm = 0; mm < gg.members.length; mm++) { if (!gg.members[mm].lowest) { all = false; break; } }
          if (all) resolveGroup(gg, 'priced', gg.members[0].lowest);
        }
      }

      // 预阶段 B：缓存命中直接落值（有价 / 明确无挂单）
      var cache = cfg.useCache !== false ? loadCache(cfg) : null;
      var cacheDirty = false;
      var cacheNow = nowMs();
      if (cache) {
        for (var ci = 0; ci < groups.length; ci++) {
          var gc = groups[ci];
          if (gc.state) continue;
          var hit = cache.get(gc.key);
          if (!hit) continue;
          var ttl = hit.ttl || cacheTTLFor(hit.p, cfg);
          if (cacheNow - hit.ts > ttl) { cache.delete(gc.key); continue; }
          stats.cache_hits += gc.members.length;
          if (hit.p > 0) resolveGroup(gc, 'priced', hit.p);
          else resolveGroup(gc, 'no_market', 0);
        }
      }

      function cacheWrite(g) {
        if (!cache) return;
        if (g.state === 'priced') cache.set(g.key, { p: g.price, ts: nowMs(), ttl: cfg.cacheTTLMs });
        else if (g.state === 'no_market') cache.set(g.key, { p: 0, ts: nowMs(), ttl: cfg.noMarketTTLMs });
        else return;
        cacheDirty = true;
      }

      // 是否还有逐件权威兜底（priceoverview / orderbook）：
// 有的话，搜索阶段的“无结果/0 挂单”不直接判 no_market，交给逐件端点权威确认。
      function hasAuthoritativeFallback() {
        return cfg.priceoverviewFallback !== false || cfg.orderbookFallback !== false;
      }
      // 逐件端点单轮预算（<=0 或负数 = 不限）
      var maxPoPerRun = cfg.maxPriceoverviewPerRun == null ? 30 : Number(cfg.maxPriceoverviewPerRun);
      var maxObPerRun = cfg.maxOrderbookPerRun == null ? 30 : Number(cfg.maxOrderbookPerRun);
      var poUsed = 0, obUsed = 0;

      // 第一阶段：按 appid 扫热门页（自适应早停）
      var appidOf = [];
      for (var ai = 0; ai < groups.length; ai++) {
        if (!groups[ai].state && appidOf.indexOf(groups[ai].appid) === -1) appidOf.push(groups[ai].appid);
      }
      var scanPages = Math.max(0, Number(cfg.scanPages) || 0);
      var scanMinItems = Math.max(0, Number(cfg.scanMinItems) || 0);
      var scanStopHits = Math.max(0, Number(cfg.scanStopHits) || 0);

      var scanFinished = {}; // appid -> true：该 appid 的扫描已自然跑完（续跑轮不必重扫）

      function phase1(appidIdx) {
        if (mustStop() || appidIdx >= appidOf.length) return Promise.resolve();
        var appid = appidOf[appidIdx];
        if (scanFinished[appid]) return phase1(appidIdx + 1);
        var needed = new Map();
        var neededNorm = new Map();
        for (var q = 0; q < groups.length; q++) {
          var gq = groups[q];
          if (!gq.state && gq.appid === appid) {
            needed.set(gq.name, gq);
            var nk = normKey(gq.name);
            if (!neededNorm.has(nk)) neededNorm.set(nk, gq);
          }
        }
        if (!needed.size || scanPages === 0 || needed.size < scanMinItems) return phase1(appidIdx + 1);

        var start = 0;
        var totalCount = Infinity;
        var scannedAll = false;

        function page(pageIdx) {
          if (mustStop()) return Promise.resolve();
          if (!needed.size || pageIdx >= scanPages) return Promise.resolve();
          var url = buildSearchUrl(appid, { start: start, count: PAGE_SIZE, cfg: cfg });
          return requestJson(url, cfg, run, stats).then(function (r) {
            if (!r || !r.ok) { noteFailure(r, stats); return; }
            var parsed = parseSearchResponse(r.data, priceUnit);
            if (!parsed) { stats.error = '搜索接口返回结构无法识别'; return; }
            stats.pages++;
            totalCount = parsed.total_count;
            var hitsThisPage = 0;
            for (var pi = 0; pi < parsed.rows.length; pi++) {
              var row = parsed.rows[pi];
              var hg = needed.get(row.hash_name) || neededNorm.get(normKey(row.hash_name));
              if (!hg || hg.state) continue;
              if (row.sell_price > 0) {
                resolveGroup(hg, 'priced', row.sell_price);
                cacheWrite(hg);
                needed.delete(hg.name);
                neededNorm.delete(normKey(hg.name));
                hitsThisPage++;
              }
              // 有该条目但 sell_price<=0：不结论，留给逐件 query 补查
            }
            var pagesize = parsed.pagesize > 0 ? parsed.pagesize : PAGE_SIZE;
            var got = parsed.rows.length;
            // 不满一页 = 已经是最后一页；或已翻到 total_count 末尾 → 全量扫完
            if (got < pagesize || start + pagesize >= totalCount) { scannedAll = true; return; }
            if (!needed.size) return;
            if (hitsThisPage <= scanStopHits) return; // 继续扫的收益已不如逐件精确查
            start += pagesize;
            return page(pageIdx + 1);
          });
        }

        return page(0).then(function () {
          if (!mustStop()) scanFinished[appid] = true;
          if (scannedAll && !mustStop() && !hasAuthoritativeFallback()) {
            // 没有逐件权威兜底时：全部页真正扫完仍未命中 → 市场确实没有在售挂单
            var rest = [];
            needed.forEach(function (g2) { rest.push(g2); });
            for (var ri = 0; ri < rest.length; ri++) {
              resolveGroup(rest[ri], 'no_market', 0);
              cacheWrite(rest[ri]);
            }
          }
          // 有逐件兜底时：未命中的保持未解析，交给 phase3/phase4 权威确认
          return phase1(appidIdx + 1);
        });
      }

      // 未解决组（按优先级排序）：②③④阶段与续跑每轮都重新取
      function collectUnresolved() {
        var arr = [];
        for (var ci = 0; ci < groups.length; ci++) if (!groups[ci].state) arr.push(groups[ci]);
        if (prioIdx.size) {
          arr.sort(function (a, b) {
            var xa = prioIdx.has(a.key) ? prioIdx.get(a.key) : 1e9;
            var xb = prioIdx.has(b.key) ? prioIdx.get(b.key) : 1e9;
            return xa - xb;
          });
        }
        return arr;
      }

      function countUnresolvedItems() {
        var n = 0;
        for (var ci = 0; ci < groups.length; ci++) if (!groups[ci].state) n += groups[ci].members.length;
        return n;
      }

      // 顺序执行一组物品：遇到停止/已解决自动跳过
      function runSequential(list, handler) {
        var chain = Promise.resolve();
        for (var si = 0; si < list.length; si++) {
          (function (g) {
            chain = chain.then(function () {
              if (mustStop() || g.state) return;
              return handler(g);
            });
          })(list[si]);
        }
        return chain;
      }

      // 第二阶段：扫描没覆盖到的，逐件 query=<精确 market_hash_name> 补查
      var exactCount = Math.max(1, Math.min(100, Number(cfg.exactCount) || EXACT_COUNT));
      var exactMaxPages = Math.max(1, Number(cfg.exactMaxPages) || EXACT_MAX_PAGES);

      function exactQuery(g, start, pagesLeft) {
        var url = buildSearchUrl(g.appid, { query: g.name, start: start, count: exactCount, cfg: cfg });
        return requestJson(url, cfg, run, stats).then(function (r) {
          if (r && r.status) stats.exact_queries++;
          if (!r || !r.ok) { noteFailure(r, stats); return; }
          var parsed = parseSearchResponse(r.data, priceUnit);
          if (!parsed) { stats.error = '搜索接口返回结构无法识别'; return; }
          var want = normKey(g.name), hit = null;
          for (var hi = 0; hi < parsed.rows.length; hi++) {
            var rh = parsed.rows[hi];
            if (rh.hash_name === g.name || normKey(rh.hash_name) === want) { hit = rh; break; }
          }
          if (hit && hit.sell_price > 0) {
            resolveGroup(g, 'priced', hit.sell_price);
            cacheWrite(g);
            return;
          }
          var conclusive = !hasAuthoritativeFallback();
          if (hit) {
            // 查到条目但没有挂单价：有逐件兜底时交给 phase3/4 权威确认
            if (conclusive) { resolveGroup(g, 'no_market', 0); cacheWrite(g); }
            return;
          }
          if (parsed.total_count === 0) {
            // 精确名查询 0 条结果：有逐件兜底时交给 phase3/4 权威确认
            if (conclusive) { resolveGroup(g, 'no_market', 0); cacheWrite(g); }
            return;
          }
          // 有结果但没精确命中：可能排在后面，翻页再找（最多 exactMaxPages 页）
          var epage = parsed.pagesize > 0 ? parsed.pagesize : exactCount;
          if (pagesLeft > 1 && parsed.rows.length >= epage && start + epage < parsed.total_count) {
            return exactQuery(g, start + epage, pagesLeft - 1);
          }
          // 仍找不到 → 保持未解析（绝不凭搜索猜“无市场价”）
        });
      }

      function phase2() {
        if (mustStop() || cfg.exactFallback === false) return Promise.resolve();
        return runSequential(collectUnresolved(), function (g) { return exactQuery(g, 0, exactMaxPages); });
      }

      // 第三阶段：逐件 /market/priceoverview 权威确认（最准的逐件端点）
      function requestPriceoverview(g) {
        if (isFinite(maxPoPerRun) && maxPoPerRun >= 0 && poUsed >= maxPoPerRun) return;
        poUsed++;
        var cur = cfg.currency != null ? cfg.currency : getCurrencyCode();
        var url = baseOf(cfg) + PRICEOVERVIEW_PATH + '?appid=' + encodeURIComponent(g.appid) +
                  '&currency=' + encodeURIComponent(String(cur)) +
                  '&market_hash_name=' + encodeURIComponent(g.name);
        return requestJson(url, cfg, run, stats, { acceptFalse: true }).then(function (r) {
          if (r && r.status) stats.priceoverview_queries++;
          if (!r || !r.ok) { noteFailure(r, stats); return; } // 请求失败（重试耗尽/网络错误）：不下结论，交给 phase4
          var res = parsePriceoverview(r.data, priceUnit);
          if (res.state === 'priced') { resolveGroup(g, 'priced', res.price); cacheWrite(g); }
          else if (res.state === 'no_market') { resolveGroup(g, 'no_market', 0); cacheWrite(g); }
        });
      }

      function phase3() {
        if (mustStop() || cfg.priceoverviewFallback === false) return Promise.resolve();
        return runSequential(collectUnresolved(), requestPriceoverview);
      }

      // 第四阶段：/market/orderbook 最后兜底（priceoverview 请求失败时）
      function requestOrderbook(g) {
        if (isFinite(maxObPerRun) && maxObPerRun >= 0 && obUsed >= maxObPerRun) return;
        obUsed++;
        var appidNum = Number(g.appid);
        var qp = JSON.stringify([isNaN(appidNum) ? g.appid : appidNum, g.name]);
        var url = baseOf(cfg) + ORDERBOOK_PATH + '?q=Load&qp=' + encodeURIComponent(qp);
        return requestJson(url, cfg, run, stats, { acceptFalse: true }).then(function (r) {
          if (r && r.status) stats.orderbook_queries++;
          if (!r || !r.ok) { noteFailure(r, stats); return; }
          var res = parseOrderbook(r.data);
          if (res.state === 'priced') { resolveGroup(g, 'priced', res.price); cacheWrite(g); }
          else if (res.state === 'no_market') { resolveGroup(g, 'no_market', 0); cacheWrite(g); }
        });
      }

      function phase4() {
        if (mustStop() || cfg.orderbookFallback === false) return Promise.resolve();
        return runSequential(collectUnresolved(), requestOrderbook);
      }

      function runPass() {
        return phase1(0)
          .then(function () { return phase2(); })
          .then(function () { return phase3(); })
          .then(function () { return phase4(); });
      }

      // 多轮循环（少人手操作）：
      //  - 429 被限流后不清结果，自动冷却（60s→120s→…）再续跑剩下的
      //  - 网络抖动/解析异常等瞬态失败，稍等自动补一轮
      var maxRateResumes = Math.max(0, Number(cfg.maxRateLimitResumes) || 0);
      var rateResumesLeft = cfg.autoResumeOnRateLimit === false ? 0 : maxRateResumes;
      var failedRoundsLeft = Math.max(0, Number(cfg.retryFailedRounds) || 0);
      var rateResumeBase = Math.max(1000, Number(cfg.rateLimitResumeMs) || 60000);
      var rateResumeMax = Math.max(rateResumeBase, Number(cfg.rateLimitResumeMaxMs) || 300000);
      var failedRetryDelay = Math.max(0, Number(cfg.retryFailedDelayMs) || 0);
      var passNo = 0;

      function loop() {
        passNo++;
        stats.rounds = passNo;
        return runPass().then(function () {
          if (run.stopped || stats.aborted || stats.login_required || stats.budget_exhausted) return;
          if (countUnresolvedItems() === 0) return;
          // 429 限流：冷静后自动续跑这一轮没抓到的
          if (stats.rate_limited) {
            if (rateResumesLeft <= 0) return;
            rateResumesLeft--;
            stats.rate_limit_resumes++;
            var used = maxRateResumes - rateResumesLeft - 1; // 0,1,2...
            var wait = Math.min(rateResumeMax, rateResumeBase * Math.pow(2, used));
            stats.rate_limited = false;
            stats.circuit_open = false;
            stats.error = '';
            run.okStreak = 0;
            var until = nowMs() + wait;
            if (run.nextSlotAt < until) run.nextSlotAt = until;
            return sleepRun(wait, run).then(function () {
              if (run.stopped) return;
              return loop();
            });
          }
          // 瞬态失败：稍等自动补一轮
          if (failedRoundsLeft > 0) {
            failedRoundsLeft--;
            stats.retry_rounds++;
            return sleepRun(failedRetryDelay, run).then(function () {
              if (run.stopped) return;
              return loop();
            });
          }
        });
      }

      return loop()
        .catch(function (e) { stats.error = String((e && e.message) || e); })
        .then(function () {
          for (var s = 0; s < groups.length; s++) {
            var gs = groups[s];
            if (gs.state === 'priced') stats.priced += gs.members.length;
            else if (gs.state === 'no_market') stats.no_market += gs.members.length;
            else stats.failed += gs.members.length;
          }
          stats.failed += (total - covered); // 缺 appid/name 的物品
          stats.aborted = stats.aborted || run.stopped;
          stats.done = stats.priced + stats.no_market + stats.failed;
          stats.ms = nowMs() - startedAt;
          // 全部解决时清掉过程性错误提示（如某端点失败但已由下一段兜底成功）
          if (stats.failed === 0 && !stats.aborted && !stats.rate_limited && !stats.login_required && !stats.budget_exhausted) stats.error = '';
          if (cacheDirty) saveCache(cache, cfg);
          if (currentRun === run) currentRun = null;
          api.lastRun = stats;
          return items;
        });
    },

    /**
     * 把本模块挂到现有 engine 的 SteamSeller 上（在 engine.js 里 window.SteamSeller = api; 之后调）。
     * - SteamSeller.fetchPrices(...) → 本模块批量抓价，结果同步到 SteamSeller.lastPriceRun
     * - SteamSeller.stop()           → 同时中止本模块（面板停止按钮立即生效）
     */
    install: function (seller) {
      if (!seller || typeof seller !== 'object') return false;
      seller.fetchPrices = function (items, concurrent, onProgress, opts) {
        var o;
        if (typeof concurrent === 'number') o = Object.assign({}, opts || {}, { onProgress: onProgress || (opts && opts.onProgress) });
        else o = Object.assign({}, concurrent || {});
        var hasBg = canTalkToBg();
        if (hasBg) {
          // 顺手把库存清单 + 钱包币种上报给 background.js（后台定时抓价用）
          try { reportInventory(Array.isArray(items) ? items : []); } catch (e) {}
          postBg({ type: 'sim:busy', on: true });
        }
        // 先用后台定时抓到的价格表灌缓存：fresh 的条目直接命中 → 立即出价、0 请求
        var seedP = hasBg ? getSeedPrices().then(function (map) {
          if (map) { try { api.seedCache(map); } catch (e) {} }
        }) : Promise.resolve();
        return seedP.then(function () {
          return api.fetchPrices(items, o);
        }).then(function (list) {
          if (hasBg) postBg({ type: 'sim:busy', on: false });
          seller.lastPriceRun = api.lastRun;
          return list;
        });
      };
      var origStop = seller.stop;
      seller.stop = function () {
        api.stop();
        try { if (typeof origStop === 'function') origStop.call(seller); } catch (e) { /* ignore */ }
      };
      return true;
    },
  };

  return api;
});