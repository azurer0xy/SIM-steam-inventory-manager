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
  const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

  async function jsonFetch(url, options) {
    const res = await fetch(url, Object.assign({ credentials: 'same-origin' }, options || {}));
    return res.json();
  }

  function parsePrice(str) {
    if (!str) return 0;
    const m = String(str).replace(/,/g, '').match(/[\d.]+/);
    if (!m) return 0;
    return Math.round(parseFloat(m[0]) * 100); // 转最小单位(分)
  }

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

    /** 批量上架。opts: {priceMode:'undercut'|'fixed', undercut:分, fixedPrice:分,
     *  minReceived:分, delayMin, delayMax, retryWaitMin, retryWaitMax, maxRetries, onProgress } */
    async sell(items, opts) {
      opts = opts || {};
      const delayMin = opts.delayMin != null ? opts.delayMin : 1200;
      const delayMax = opts.delayMax != null ? opts.delayMax : 1800;
      const retryMin = opts.retryWaitMin != null ? opts.retryWaitMin : 30000;
      const retryMax = opts.retryWaitMax != null ? opts.retryWaitMax : 45000;
      const maxRetries = opts.maxRetries != null ? opts.maxRetries : 3;
      const report = { total: items.length, success: 0, failed: 0, skipped: 0, aborted: false, results: [] };
      let fatalHit = false;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const base = { name: item.name, assetid: item.assetid, amount: item.amount };
        if (fatalHit) {
          report.skipped++;
          report.results.push(Object.assign({}, base, { ok: false, skipped: true, error: '前序发生致命错误，已中止' }));
          continue;
        }

        // 定价：得到「卖家到手价 received(分)」，再换算成挂牌价提交
        let received;
        if (opts.priceMode === 'fixed') {
          received = opts.fixedPrice;
        } else {
          if (!item.lowest) {
            report.skipped++;
            report.results.push(Object.assign({}, base, { ok: false, skipped: true, error: '无市场底价' }));
            continue;
          }
          // lowest 是买家挂牌价 -> 先反推底价对应的到手价，再减 undercut(分)
          received = receivedFromListing(item.lowest, item.market_fee) - (opts.undercut || 0);
        }
        if (!received || received < 1) {
          report.skipped++;
          report.results.push(Object.assign({}, base, { ok: false, skipped: true, error: '价格低于最低可上架额' }));
          continue;
        }
        if (opts.minReceived && received < opts.minReceived) {
          report.skipped++;
          report.results.push(Object.assign({}, base, { ok: false, skipped: true, error: '低于设定的最低到手价' }));
          continue;
        }
        // sellitem.price 就是「卖家到手价」(before fees)，Steam 自动加手续费显示给买家。
        // 这是 SEE 的做法：sellItem(item, sellPrice)，日志 "you will receive sellPrice"。
        // listing(买家价)仅用于展示，不提交。
        const listing = listingFromReceived(received, item.market_fee).price;
        if (listing < minFee * 2) {
          report.skipped++;
          report.results.push(Object.assign({}, base, { ok: false, skipped: true, error: '挂牌价低于钱包最低价' }));
          continue;
        }

        // 提交（带有限重试）—— 提交的是到手价 received，不是 listing
        let attempt = 0, ok = false, message = '', isFatal = false;
        while (attempt <= maxRetries) {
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
              await sleep(randInt(retryMin, retryMax));
              continue;
            }
            break;
          } catch (e) {
            message = String(e && e.message || e);
            if (attempt < maxRetries) { attempt++; await sleep(randInt(retryMin, retryMax)); continue; }
            break;
          }
        }

        if (isFatal) {
          for (let j = i + 1; j < items.length; j++) report.skipped++;
          fatalHit = true;
        }
        if (ok) report.success++; else if (!isFatal) report.failed++;
        const rec = Object.assign({}, base, {
          ok: ok, received: received, listing: listing,
          error: ok ? '' : (isFatal ? '致命错误(会话/限制): ' : '') + message,
        });
        report.results.push(rec);
        if (opts.onProgress) opts.onProgress(i + 1, items.length, rec);
        if (i < items.length - 1) await sleep(randInt(1000, 1500));
      }
      report.aborted = fatalHit;
      return report;
    },

    cancel(listingId) {
      const body = new URLSearchParams({ sessionid: getCookie('sessionid') });
      return jsonFetch(`/market/removelisting/${listingId}`, { method: 'POST', body: body });
    },
  };

  window.SteamSeller = api;
})();
