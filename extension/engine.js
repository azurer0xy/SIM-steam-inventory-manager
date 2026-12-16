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

  // 手续费用 round（而非 floor）的币种；UAH(18) 在内 —— 用户钱包正是 UAH
  const ROUND_CODES = ['JPY', 'IDR', 'UAH', 'CLP', 'COP', 'TWD', 'KZT', 'CRC', 'UYU', 'KRW', 'VND'];
  const CODE_TO_NAME = {
    1: 'USD', 2: 'GBP', 3: 'EUR', 5: 'RUB', 6: 'PLN', 7: 'BRL', 8: 'JPY', 9: 'NOK',
    10: 'SEK', 11: 'CHF', 12: 'RON', 13: 'TRY', 14: 'HKD', 15: 'AUD', 16: 'NZD',
    17: 'SGD', 18: 'UAH', 19: 'MXN', 20: 'CAD', 21: 'ZAR', 22: 'CNY', 23: 'INR',
    24: 'CLP', 25: 'PEN', 26: 'PHP', 27: 'TWD', 28: 'KRW', 29: 'VND', 30: 'IDR',
    32: 'KZT', 34: 'CRC', 38: 'UYU',
  };

  const wallet = window.g_rgWalletInfo || {};
  const currencyCode = Number(wallet.wallet_currency_code || 18);
  const currencyName = CODE_TO_NAME[currencyCode] || 'USD';
  const useRound = ROUND_CODES.includes(currencyName);
  const feePercent = Number(wallet.wallet_fee_percent || 0.05);
  const publisherDefault = Number(wallet.wallet_publisher_fee_percent_default || 0.10);
  const minFee = Number(wallet.wallet_fee_minimum || 1);
  const feeBase = Number(wallet.wallet_fee_base || 0);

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

  async function jsonFetch(url, options, attemptsLeft) {
    const res = await fetch(url, Object.assign({ credentials: 'same-origin' }, options || {}));
    // priceoverview 有速率限制，429 时按 Retry-After 退避重试（最多 3 次）
    if (res.status === 429 && (attemptsLeft == null ? 3 : attemptsLeft) > 0) {
      const left = attemptsLeft == null ? 3 : attemptsLeft;
      const ra = Number(res.headers && res.headers.get && res.headers.get('Retry-After')) || 2;
      await sleep(Math.min(ra, 10) * 1000);
      return jsonFetch(url, options, left - 1);
    }
    return res.json();
  }

  function parsePrice(str) {
    if (!str) return 0;
    // 注意：×100 假设货币有 2 位小数，面向 UAH/USD/EUR 等验证；
    // JPY/KRW/VND 等零小数货币可能需调整倍数（已在 README 标注为已知限制）。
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
    return isNaN(val) ? 0 : Math.round(val * 100); // 转最小单位(分)
  }

  // 中止标志：由外壳设置 window.SteamSeller.stop() 中断正在进行的批量出售
  let abortRequested = false;

  const api = {
    meta: {
      currency_code: currencyCode,
      currency_name: currencyName,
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
        sessionid: window.g_sessionID || getCookie('sessionid') || null,
        currency: currencyName,
        wallet: wallet,
      });
    },

    /** 抓取库存中可售物品 */
    async loadInventory(appid, contextid) {
      const sid = window.g_steamID;
      if (!sid || sid === '0') throw new Error('未登录 Steam');
      const data = await jsonFetch(`/inventory/${sid}/${appid}/${contextid}`);
      if (!data || !data.success) throw new Error('库存接口返回失败: ' + JSON.stringify(data));
      const rgDesc = {};
      (data.descriptions || []).forEach((d) => {
        rgDesc[d.classid + '_' + d.instanceid] = d;
      });
      const items = [];
      (data.assets || []).forEach((a) => {
        const desc = rgDesc[a.classid + '_' + a.instanceid] || {};
        if (desc.marketable !== 1) return; // 不可上架的跳过
        const amount = parseInt(a.amount || 1);
        items.push({
          assetid: a.assetid,
          classid: a.classid,
          instanceid: a.instanceid,
          appid: String(a.appid),
          contextid: String(a.contextid),
          name: desc.market_hash_name || desc.name || '',
          amount: amount,
          market_fee: desc.market_fee != null ? Number(desc.market_fee) : null,
          lowest: null,
          buy_price: null,
        });
      });
      return items;
    },

    /** 并发抓取市场底价（priceoverview），附加到 item.lowest（分，挂牌价） */
    async fetchPrices(items, concurrent, onProgress) {
      concurrent = concurrent || 4;
      let idx = 0, done = 0;
      const total = items.length;
      async function worker() {
        while (idx < total) {
          const item = items[idx++];
          try {
            const url = `/market/priceoverview/?appid=${item.appid}&currency=${currencyCode}&market_hash_name=${encodeURIComponent(item.name)}`;
            const d = await jsonFetch(url);
            if (d && d.success) {
              item.lowest = parsePrice(d.lowest_price);
              item.buy_price = parsePrice(d.median_sale_price || d.highest_buy_order);
            }
          } catch (e) { /* 单项失败保留 null */ }
          done++;
          if (onProgress) onProgress(done, total, item);
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrent, total) }, worker));
      return items;
    },

    /** 计算定价方案（不提交）。opts: {priceMode, undercut, fixedPrice, minReceived}
     *  返回 [{...item, ok, received, listing, error}]，供预览与 sell 共用定价逻辑。 */
    plan(items, opts) {
      opts = opts || {};
      return items.map((item) => {
        const out = { name: item.name, assetid: item.assetid, amount: item.amount,
                      appid: item.appid, contextid: item.contextid, market_fee: item.market_fee,
                      lowest: item.lowest, ok: false, received: 0, listing: 0, error: '' };
        let received;
        if (opts.priceMode === 'fixed') {
          received = opts.fixedPrice;
        } else {
          if (!item.lowest) { out.error = '无市场底价'; return out; }
          // lowest 是买家挂牌价 -> 反推到手价，再减 undercut(分)
          received = receivedFromListing(item.lowest, item.market_fee) - (opts.undercut || 0);
        }
        if (!received || received < 1) { out.error = '价格低于最低可上架额'; return out; }
        if (opts.minReceived && received < opts.minReceived) { out.error = '低于设定的最低到手价'; return out; }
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
      const plans = this.plan(items, opts); // 复用同一定价逻辑
      let stopHit = false;

      for (let i = 0; i < items.length; i++) {
        if (abortRequested) { stopHit = true; break; }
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
              sessionid: getCookie('sessionid'),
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
      const body = new URLSearchParams({ sessionid: getCookie('sessionid') });
      return jsonFetch(`/market/removelisting/${listingId}`, { method: 'POST', body: body });
    },
  };

  window.SteamSeller = api;
})();
