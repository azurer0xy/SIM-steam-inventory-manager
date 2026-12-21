/* =============================================================================
 * balance-flip.js —— SIM 倒余额（挂刀）参考模块（后台 Service Worker 侧）
 *
 * 独立模块，背景知识、数据源适配、密钥持久化、比例计算全部集中在这里，
 * 面板只通过消息协议调用，不直接接触存储细节。接入说明见：
 *   docs/BALANCE_FLIP_MODULE.md
 *
 * 暴露：self.SIMBalanceFlip（Node 测试环境走 module.exports）
 * 兼容 MV3 Service Worker：不使用 window / DOM / localStorage。
 * ========================================================================== */
(function (root) {
  'use strict';

  // ---- 常量 ------------------------------------------------------------------
  var SECRET_KEY = 'sim_secret_cfg_v1';       // 新：版本化密钥记录（local + sync）
  var LEGACY_FLAT_KEY = 'sim_bg_arbcfg';      // 旧：扁平 {csqaqToken, steamdtKey}
  var SECRET_FIELDS = ['csqaqToken', 'steamdtKey'];
  var MAX_TOKEN_LEN = 4096;
  var SECRET_SCHEMA_VERSION = 1;

  // 对齐 CSQAQ 页面口径：Steam 卖家到手余额 = Steam 价格 × 0.87（5% 交易费 + 10% 发行商费）。
  var STEAM_NET_RATE = 0.87;
  var STEAM_FEE_MULTIPLIER = 1.15; // 保留旧导出，兼容外部引用

  var PLATFORM_LABELS = {
    buff: 'BUFF163',
    uu: '悠悠有品(UU)',
    c5: 'C5Game',
    skinport: 'Skinport',
    marketcsgo: 'Market.CSGO',
    waxpeer: 'Waxpeer'
  };

  // ---- 小工具 ----------------------------------------------------------------
  function cleanToken(v) {
    if (typeof v !== 'string') return '';
    return v.replace(/\s+/g, '').slice(0, MAX_TOKEN_LEN);
  }
  function toFiniteNumber(v, fallback) {
    var n = Number(v);
    return isFinite(n) ? n : (fallback == null ? 0 : fallback);
  }
  function steamNetFromGross(gross) {
    var g = Number(gross);
    if (!isFinite(g) || g <= 0) return 0;
    return g * STEAM_NET_RATE;
  }
  // CSQAQ 页面“到手Steam余额”展示 3 位小数，比例用该 3 位小数金额计算
  function roundNet3(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return 0;
    return Number(n.toFixed(3));
  }
  function ratioPercent(received, extPrice) {
    var r = Number(received), e = Number(extPrice);
    if (!isFinite(r) || !isFinite(e) || e <= 0 || r <= 0) return 0;
    return r / e * 100;
  }
  // CSQAQ 口径：比例 = 平台售价 ÷ 到手 Steam 余额（成本/余额，越低越划算）。
  // 例如平台售价 13.7、到手余额 52.287 → 0.262；与旧版“余额÷成本×100”互为倒数。
  function ratioCost(extPrice, received) {
    var e = Number(extPrice), r = Number(received);
    if (!isFinite(e) || !isFinite(r) || e <= 0 || r <= 0) return 0;
    return e / r;
  }

  // ---- 密钥记录：版本化 + 每字段时间戳（空值=显式清除，也按时间戳生效） ----------
  // 结构：{ v:1, updatedAt:Number, fields:{ csqaqToken:{v:'',at:Number}, ... } }
  function normSecret(raw) {
    raw = (raw && typeof raw === 'object') ? raw : {};
    var src = (raw.fields && typeof raw.fields === 'object') ? raw.fields : raw; // 兼容旧扁平结构
    var fields = {};
    var legacyAt = toFiniteNumber(raw.updatedAt, 0);
    SECRET_FIELDS.forEach(function (k) {
      var f = src[k];
      if (f && typeof f === 'object' && !Array.isArray(f)) {
        var at = toFiniteNumber(f.at, 0);
        fields[k] = { v: cleanToken(f.v), at: at > 0 ? at : 0 };
      } else if (typeof f === 'string') {
        var v = cleanToken(f);
        if (v) fields[k] = { v: v, at: legacyAt > 0 ? legacyAt : 0 };
      }
    });
    return { v: SECRET_SCHEMA_VERSION, updatedAt: Math.max(legacyAt, 0), fields: fields };
  }

  // 合并两份记录：逐字段比较 at，新者胜（哪怕值是 ''，代表清除）；同时间戳非空优先。
  function mergeSecret(a, b) {
    a = normSecret(a); b = normSecret(b);
    var out = { v: SECRET_SCHEMA_VERSION, updatedAt: Math.max(a.updatedAt, b.updatedAt), fields: {} };
    SECRET_FIELDS.forEach(function (k) {
      var x = a.fields[k], y = b.fields[k];
      if (!x) { if (y) out.fields[k] = { v: y.v, at: y.at }; return; }
      if (!y) { out.fields[k] = { v: x.v, at: x.at }; return; }
      if (y.at > x.at) out.fields[k] = { v: y.v, at: y.at };
      else if (y.at < x.at) out.fields[k] = { v: x.v, at: x.at };
      else out.fields[k] = x.v ? { v: x.v, at: x.at } : { v: y.v, at: y.at };
    });
    return out;
  }

  function secretEqual(a, b) {
    a = normSecret(a); b = normSecret(b);
    for (var i = 0; i < SECRET_FIELDS.length; i++) {
      var k = SECRET_FIELDS[i];
      var x = a.fields[k], y = b.fields[k];
      if (!x && !y) continue;
      if (!x || !y) return false;
      if (x.v !== y.v || x.at !== y.at) return false;
    }
    return true;
  }

  function getToken(secret, name) {
    if (SECRET_FIELDS.indexOf(name) < 0) return '';
    var s = normSecret(secret);
    return (s.fields[name] && s.fields[name].v) || '';
  }

  function secretStatus(s) {
    s = normSecret(s);
    return {
      csqaq: !!(s.fields.csqaqToken && s.fields.csqaqToken.v),
      steamdt: !!(s.fields.steamdtKey && s.fields.steamdtKey.v)
    };
  }

  function hasAnyValue(s) {
    var st = secretStatus(s);
    return !!(st.csqaq || st.steamdt);
  }

  // 导出：用户显式点击时才返回明文，面板不得缓存/回显。
  function exportBackup(s) {
    s = normSecret(s);
    var fields = {};
    SECRET_FIELDS.forEach(function (k) {
      if (s.fields[k] && s.fields[k].v) fields[k] = s.fields[k].v;
    });
    return {
      app: 'SIM',
      module: 'balance-flip',
      version: 1,
      exportedAt: new Date().toISOString(),
      fields: fields
    };
  }

  // 导入：白名单 + 类型/长度校验，返回 { ok, fields } 或 { ok:false, error }
  function parseBackup(input) {
    var obj = input;
    if (typeof obj === 'string') {
      try { obj = JSON.parse(obj); } catch (e) { return { ok: false, error: 'invalid_json' }; }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'invalid_backup' };
    var src = (obj.fields && typeof obj.fields === 'object' && !Array.isArray(obj.fields)) ? obj.fields : obj;
    var out = {};
    SECRET_FIELDS.forEach(function (k) {
      var v = src[k];
      // 兼容更早的别名
      if (v == null && k === 'csqaqToken') v = src.csqaq;
      if (v == null && k === 'steamdtKey') v = src.steamdt;
      if (typeof v === 'string') {
        var t = cleanToken(v);
        if (t) out[k] = t;
      }
    });
    if (!Object.keys(out).length) return { ok: false, error: 'no_valid_fields' };
    return { ok: true, fields: out };
  }

  // ---- 密钥仓库：本地主存 + 云同步镜像 + 回读校验 + 自动恢复 -----------------------
  // env: { localGet(keys)->Promise<obj>, localSet(obj)->Promise, syncGet?(keys)->Promise<obj>,
  //        syncSet?(obj)->Promise, now?()->number }
  function createSecretStore(env) {
    env = env || {};
    if (!env.localGet || !env.localSet) throw new Error('secret_store_env_missing');
    var now = env.now || function () { return Date.now(); };
    // 同仓库内的读改写串行化：避免“启动恢复 sync / sync 变更合并 / 用户保存”并发覆盖，
    // 导致回读校验读到旧值而误报 storage_write_failed。
    var opChain = Promise.resolve();
    function serialize(fn) {
      var run = function () { return Promise.resolve().then(fn); };
      var p = opChain.then(run, run);
      opChain = p.then(function () {}, function () {});
      return p;
    }

    function readLocal() {
      return Promise.resolve(env.localGet([SECRET_KEY])).then(function (d) {
        return normSecret(d && d[SECRET_KEY]);
      });
    }
    function readLegacyFlat() {
      return Promise.resolve(env.localGet([LEGACY_FLAT_KEY])).then(function (d) {
        return d && d[LEGACY_FLAT_KEY] ? normSecret(d[LEGACY_FLAT_KEY]) : null;
      });
    }
    function readSync() {
      if (!env.syncGet) return Promise.resolve(null);
      try {
        return Promise.resolve(env.syncGet([SECRET_KEY])).then(function (d) {
          return d && d[SECRET_KEY] ? normSecret(d[SECRET_KEY]) : null;
        }).catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    }
    function writeLocal(s) {
      var patch = {};
      patch[SECRET_KEY] = s;
      return Promise.resolve(env.localSet(patch)).then(function () { return true; }, function (e) {
        var msg = String((e && e.message) || e || '');
        throw new Error(/timeout/i.test(msg) ? 'storage_timeout' : 'storage_write_failed');
      });
    }
    function writeSync(s) {
      if (!env.syncSet) return Promise.resolve(false);
      try {
        var patch = {};
        patch[SECRET_KEY] = s;
        return Promise.resolve(env.syncSet(patch)).then(function () { return true; }, function () { return false; });
      } catch (e) { return Promise.resolve(false); }
    }

    function writeVerified(next) {
      return writeLocal(next).then(function (ok) {
        if (!ok) throw new Error('storage_write_failed');
        return readLocal(); // 回读校验，防止 set 静默失败
      }).then(function (back) {
        if (!secretEqual(back, next)) throw new Error('storage_write_failed');
        return writeSync(back).then(function (synced) { return { secret: back, synced: synced }; });
      });
    }

    // 迁移旧扁平 key：只读取非空字段，写新 key 后按回读结果删除旧 key（幂等）。
    // 关键：迁移前同时合并 sync，且旧扁平记录（无时间戳=0）不得复活本地/云端更新的显式清除。
    function doMigrate() {
      return readLegacyFlat().then(function (legacy) {
        if (!legacy) return { migrated: false };
        return Promise.all([readLocal(), readSync()]).then(function (arr) {
          var local = arr[0], sync = arr[1];
          var merged = mergeSecret(local, sync || {});
          var t = now();
          SECRET_FIELDS.forEach(function (k) {
            var lf = legacy.fields[k];
            if (!lf || !lf.v) return;
            var cur = merged.fields[k];
            var legacyAt = lf.at || 0;
            // 已有的时间戳记录比旧扁平记录更新：保留（尤其是空值清除标记）
            if (cur && cur.at > legacyAt) return;
            var at = Math.max(legacyAt, (cur && cur.at) || 0, t);
            merged.fields[k] = { v: lf.v, at: at };
          });
          merged.updatedAt = Math.max(merged.updatedAt || 0, t);
          return writeVerified(merged).then(function (res) {
            // 确认新 key 已落盘并回读一致后再清理旧 key
            try {
              if (env.localRemove) env.localRemove(LEGACY_FLAT_KEY);
              else if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && chrome.storage.local.remove) {
                chrome.storage.local.remove(LEGACY_FLAT_KEY);
              }
            } catch (e) {}
            return { migrated: true, secret: res.secret, synced: res.synced };
          });
        });
      }).catch(function () { return { migrated: false }; });
    }

    function mutate(fn) {
      return readLocal().then(function (cur) {
        // 单调递增时间戳：同一毫秒内连续“保存→清除”也不会因时间相同被非空值覆盖
        var ts = Math.max(now(), ((cur && cur.updatedAt) || 0) + 1);
        var next = normSecret(fn(cur, ts));
        next.updatedAt = Math.max(ts, (cur && cur.updatedAt) || 0);
        return writeVerified(next);
      });
    }

    function doRestoreFromSync() {
      return readLocal().then(function (local) {
        return readSync().then(function (sync) {
          if (!sync) return { restored: false, secret: local };
          var merged = mergeSecret(local, sync);
          if (secretEqual(merged, local)) return { restored: false, secret: local };
          return writeLocal(merged).then(function (ok) {
            if (!ok) return { restored: false, secret: local };
            return readLocal().then(function (back) {
              if (!secretEqual(back, merged)) return { restored: false, secret: local };
              return { restored: true, secret: back };
            });
          });
        });
      }).catch(function () { return readLocal().then(function (s) { return { restored: false, secret: s }; }); });
    }

    // sync 区域变化：按时间戳合并回本地（不直接覆盖本地更新的清除）
    function doApplySyncValue(syncValue) {
      return readLocal().then(function (local) {
        var merged = mergeSecret(local, syncValue);
        if (secretEqual(merged, local)) {
          // 本地已是最新（常见于本地清除比云端旧值新）：无需改本地，但把最新副本回写云端
          if (secretEqual(merged, syncValue)) return { changed: false, secret: local };
          return writeSync(merged).then(function () { return { changed: false, secret: local }; });
        }
        return writeLocal(merged).then(function (ok) {
          if (!ok) return { changed: false, secret: local };
          return readLocal().then(function (back) {
            if (!secretEqual(back, merged)) return { changed: false, secret: local };
            // 云端副本落后（例如旧值/未带清除）时把合并结果写回，避免第三台设备被旧值复活
            var push = secretEqual(merged, syncValue) ? Promise.resolve(false) : writeSync(merged);
            return push.then(function () { return { changed: true, secret: back }; });
          });
        });
      });
    }

    return {
      readLocal: readLocal,
      readSync: readSync,
      migrateLegacyFlat: function () { return serialize(doMigrate); },
      setField: function (name, value) {
        if (SECRET_FIELDS.indexOf(name) < 0) return Promise.reject(new Error('unknown_field'));
        var v = cleanToken(value);
        if (!v) return Promise.reject(new Error('empty_value'));
        return serialize(function () {
          return mutate(function (cur, ts) {
            var s = normSecret(cur);
            s.fields[name] = { v: v, at: ts };
            return s;
          });
        });
      },
      clearField: function (name) {
        if (SECRET_FIELDS.indexOf(name) < 0) return Promise.reject(new Error('unknown_field'));
        return serialize(function () {
          return mutate(function (cur, ts) {
            var s = normSecret(cur);
            s.fields[name] = { v: '', at: ts }; // 空值=显式清除，带时间戳同步
            return s;
          });
        });
      },
      importFields: function (map) {
        map = map || {};
        return serialize(function () {
          return mutate(function (cur, ts) {
            var s = normSecret(cur);
            SECRET_FIELDS.forEach(function (k) {
              var v = cleanToken(map[k]);
              if (v) s.fields[k] = { v: v, at: ts };
            });
            return s;
          });
        });
      },
      restoreFromSync: function () { return serialize(doRestoreFromSync); },
      applySyncValue: function (syncValue) { return serialize(function () { return doApplySyncValue(syncValue); }); },
      exportBackup: function () {
        return readLocal().then(function (s) { return exportBackup(s); });
      },
      status: function () {
        return Promise.all([readLocal(), readSync()]).then(function (arr) {
          var local = arr[0], sync = arr[1];
          var l = secretStatus(local);
          var s = sync ? secretStatus(sync) : { csqaq: false, steamdt: false };
          return {
            ok: true,
            configured: { csqaq: l.csqaq, steamdt: l.steamdt },
            synced: { csqaq: !!(l.csqaq && s.csqaq), steamdt: !!(l.steamdt && s.steamdt) },
            backup: { csqaq: !!l.csqaq, steamdt: !!l.steamdt }
          };
        });
      }
    };
  }

  // ---- 数据源：CSQAQ 挂刀行情 -------------------------------------------------
  // POST https://api.csqaq.com/api/v1/info/exchange_detail
  // Header: ApiToken: <token>；Body 示例见 docs/BALANCE_FLIP_MODULE.md
  // 返回行字段（CNY）：market_hash_name / name / img / buff_sell_price / buff_sell_num /
  //                   yyyp_sell_price / yyyp_sell_num / steam_sell_price / steam_buy_price ...
  var CSQAQ_ENDPOINT = 'https://api.csqaq.com/api/v1/info/exchange_detail';

  function buildCsqaqBody(pageIndex) {
    return {
      page_index: Math.max(1, Math.floor(Number(pageIndex) || 1)),
      res: 0,                  // 0: 买饰品 → Steam 卖出得到余额
      platforms: 'BUFF-YYYP',
      sort_by: 1,              // 对齐 CSQAQ 页面：按 Steam 最高求购价（丢求购）排序
      min_price: 1,
      max_price: 5000,
      turnover: 10
    };
  }

  // 把 CSQAQ 行转换为统一报价（钱包币种最小单位）
  // 对齐 CSQAQ 页面字段：平台售价 / Steam求购价 / 到手Steam余额 / 成交量 / 比例。
  // CSQAQ 页面的“到手Steam余额”按 Steam求购价（丢求购）× 0.87 计算，
  // “比例”按 平台售价 ÷ 到手余额 展示（越低越划算）；公式与 CSQAQ 页面完全一致。
  // opts: { fx: CNY→钱包币种汇率, priceUnit: 钱包最小单位(100/1) }
  function parseCsqaqRows(list, opts) {
    opts = opts || {};
    var fx = toFiniteNumber(opts.fx, 0);
    if (fx <= 0) fx = 1;
    var unit = toFiniteNumber(opts.priceUnit, 100) || 100;
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (row) {
      if (!row || !row.market_hash_name) return;
      var sell = toFiniteNumber(row.steam_sell_price, 0);   // Steam 最低在售价（CNY）
      var buyOrd = toFiniteNumber(row.steam_buy_price, 0);  // Steam 最高求购价（CNY）
      var netSell = roundNet3(steamNetFromGross(sell));
      var netBuy = roundNet3(steamNetFromGross(buyOrd));
      var platforms = [
        { id: 'buff', buy: toFiniteNumber(row.buff_sell_price, 0), vol: toFiniteNumber(row.buff_sell_num, 0), name: 'BUFF163' },
        { id: 'uu', buy: toFiniteNumber(row.yyyp_sell_price, 0), vol: toFiniteNumber(row.yyyp_sell_num, 0), name: '悠悠有品(UU)' }
      ];
      platforms.forEach(function (p) {
        if (!(p.buy > 0)) return;
        var extPrice = Math.max(1, Math.round(p.buy * fx * unit));
        var netSellMinor = netSell > 0 ? Math.max(1, Math.round(netSell * fx * unit)) : 0;
        var netBuyMinor = netBuy > 0 ? Math.max(1, Math.round(netBuy * fx * unit)) : 0;
        if (!(netSellMinor > 0) && !(netBuyMinor > 0)) return;
        var primaryNet = netBuyMinor > 0 ? netBuyMinor : netSellMinor; // 主口径：Steam 求购价到手余额
        // 比例用原始 CNY 价格计算，避免钱包币种换算/取整后产生 0.001 的偏差（与 CSQAQ 页面一致）
        var primaryNetNative = netBuy > 0 ? netBuy : netSell;
        var cost = ratioCost(p.buy, primaryNetNative);
        out.push({
          name: String(row.market_hash_name),
          displayName: String(row.name || row.market_hash_name),
          appid: '730',
          img: row.img || '',
          src: p.id,
          srcName: p.name,
          extPrice: extPrice,
          nativePrice: p.buy,
          nativeCurrency: 'CNY',
          lowest: sell > 0 ? Math.round(sell * fx * unit) : 0,   // Steam 挂底价（兼容旧字段）
          steamSellPrice: sell > 0 ? Math.round(sell * fx * unit) : 0,
          steamBuyPrice: buyOrd > 0 ? Math.round(buyOrd * fx * unit) : 0, // Steam 求购价
          received: primaryNet,
          receivedSell: netSellMinor,
          receivedBuy: netBuyMinor,
          volume: p.vol,
          ratio: ratioPercent(primaryNetNative, p.buy),
          ratioBuy: ratioPercent(netBuy, p.buy),
          costRatio: cost,
          mode: 'market',
          ts: Date.now()
        });
      });
    });
    return dedupeRows(out);
  }

  // 同一物品+平台只保留比例最高的一条
  function dedupeRows(rows) {
    var map = {};
    var out = [];
    (Array.isArray(rows) ? rows : []).forEach(function (r) {
      if (!r || !r.name || !r.src) return;
      var k = r.name + '|' + r.src;
      var old = map[k];
      if (!old) { map[k] = r; return; }
      if (Number(r.ratio) > Number(old.ratio) ||
          (Number(r.ratio) === Number(old.ratio) && Number(r.extPrice) < Number(old.extPrice))) {
        map[k] = r;
      }
    });
    Object.keys(map).forEach(function (k) { out.push(map[k]); });
    return out;
  }

  // ---- 数据源：SteamDT（备选，按库存物品名批量查 BUFF/UU/C5） ---------------------
  // POST https://open.steamdt.com/open/cs2/v1/price/batch
  // Header: Authorization: Bearer <key>；Body: { marketHashNames: [...] }
  function buildSteamDtBody(names) {
    return { marketHashNames: (Array.isArray(names) ? names : []).slice(0, 100) };
  }

  function normSteamDtPlatform(p) {
    var v = String(p == null ? '' : p).toUpperCase();
    if (v.indexOf('BUFF') >= 0) return 'buff';
    if (v.indexOf('YOUPIN') >= 0 || v.indexOf('YYYP') >= 0 || v.indexOf('UU') >= 0 || v.indexOf('悠悠') >= 0) return 'uu';
    if (v.indexOf('C5') >= 0) return 'c5';
    return '';
  }

  function parseSteamDtBatch(body, opts) {
    opts = opts || {};
    var fx = toFiniteNumber(opts.fx, 0);
    if (fx <= 0) fx = 1;
    var unit = toFiniteNumber(opts.priceUnit, 100) || 100;
    var out = {};
    var providers = {};
    var arr = (body && Array.isArray(body.data)) ? body.data : [];
    arr.forEach(function (row) {
      if (!row || !row.marketHashName) return;
      var nm = String(row.marketHashName);
      var list = Array.isArray(row.dataList) ? row.dataList : [];
      list.forEach(function (it) {
        if (!it) return;
        var pid = normSteamDtPlatform(it.platform);
        if (!pid) return;
        var sell = toFiniteNumber(it.sellPrice, 0);
        if (!(sell > 0)) return;
        var minor = Math.max(1, Math.round(sell * fx * unit));
        if (!out[nm]) out[nm] = {};
        var old = out[nm][pid];
        if (!old || minor < old.p) {
          out[nm][pid] = {
            p: minor,
            native: sell,
            native_currency: 'CNY',
            v: Math.max(0, toFiniteNumber(it.sellCount, 0)),
            bid: toFiniteNumber(it.biddingPrice, 0),
            updateTime: it.updateTime || 0
          };
        }
        providers[pid] = PLATFORM_LABELS[pid] || pid;
      });
    });
    return { prices: out, providers: providers };
  }

  // 把 SteamDT 报价映射成统一行（需要面板/后台传入每个物品的 Steam 到手价）
  // receivedByName: { name: walletMinorNet }
  function steamDtMapToRows(prices, receivedByName, srcLabel) {
    var rows = [];
    prices = prices || {};
    receivedByName = receivedByName || {};
    Object.keys(prices).forEach(function (nm) {
      var rec = Number(receivedByName[nm]);
      if (!(rec > 0)) return;
      var per = prices[nm] || {};
      Object.keys(per).forEach(function (pid) {
        var e = per[pid];
        if (!e || !(Number(e.p) > 0)) return;
        rows.push({
          name: nm, displayName: nm, appid: '730', img: '',
          src: pid, srcName: PLATFORM_LABELS[pid] || pid,
          extPrice: Number(e.p), nativePrice: Number(e.native) || 0, nativeCurrency: 'CNY',
          received: rec, receivedBuy: 0,
          volume: Math.max(0, Number(e.v) || 0),
          ratio: ratioPercent(rec, Number(e.p)),
          ratioBuy: 0,
          mode: 'inventory',
          ts: Date.now()
        });
      });
    });
    if (srcLabel) rows.forEach(function (r) { r.srcLabel = srcLabel; });
    return dedupeRows(rows);
  }

  // ---- 导出 ------------------------------------------------------------------
  var api = {
    SECRET_KEY: SECRET_KEY,
    LEGACY_FLAT_KEY: LEGACY_FLAT_KEY,
    SECRET_FIELDS: SECRET_FIELDS,
    STEAM_FEE_MULTIPLIER: STEAM_FEE_MULTIPLIER,
    STEAM_NET_RATE: STEAM_NET_RATE,
    PLATFORM_LABELS: PLATFORM_LABELS,
    CSQAQ_ENDPOINT: CSQAQ_ENDPOINT,
    cleanToken: cleanToken,
    steamNetFromGross: steamNetFromGross,
    roundNet3: roundNet3,
    ratioPercent: ratioPercent,
    ratioCost: ratioCost,
    normSecret: normSecret,
    mergeSecret: mergeSecret,
    secretEqual: secretEqual,
    getToken: getToken,
    secretStatus: secretStatus,
    hasAnyValue: hasAnyValue,
    exportBackup: exportBackup,
    parseBackup: parseBackup,
    createSecretStore: createSecretStore,
    buildCsqaqBody: buildCsqaqBody,
    parseCsqaqRows: parseCsqaqRows,
    buildSteamDtBody: buildSteamDtBody,
    normSteamDtPlatform: normSteamDtPlatform,
    parseSteamDtBatch: parseSteamDtBatch,
    steamDtMapToRows: steamDtMapToRows,
    dedupeRows: dedupeRows
  };

  root.SIMBalanceFlip = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : (typeof window !== 'undefined' ? window : globalThis));