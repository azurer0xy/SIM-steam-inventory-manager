/* Node 单元测试：balance-flip.js（无需浏览器）
 * 运行：node tests/balance_flip_test.js
 */
'use strict';
const assert = require('assert');
const BF = require('../balance-flip.js');

function memStorage(opts) {
  opts = opts || {};
  const data = {};
  return {
    data,
    localGet(keys) { const o = {}; (Array.isArray(keys) ? keys : [keys]).forEach(k => { if (k in data) o[k] = JSON.parse(JSON.stringify(data[k])); }); return Promise.resolve(o); },
    localSet(obj) { if (opts.failLocal) return Promise.resolve(); Object.keys(obj).forEach(k => { data[k] = JSON.parse(JSON.stringify(obj[k])); }); return Promise.resolve(); },
    localRemove(k) { delete data[k]; return Promise.resolve(); },
  };
}
function syncPair() {
  const a = memStorage(), b = memStorage(), cloud = memStorage();
  return {
    a, b, cloud,
    env(side, failSync) {
      return {
        localGet: side.localGet, localSet: side.localSet, localRemove: side.localRemove,
        syncGet: k => cloud.localGet(k),
        syncSet: o => { if (failSync) return Promise.resolve(); return cloud.localSet(o); },
      };
    }
  };
}

(async function run() {
  let passed = 0;
  const ok = (name, fn) => { fn(); passed++; console.log('  ok  ' + name); };

  ok('normSecret 兼容旧扁平对象', () => {
    const s = BF.normSecret({ csqaqToken: ' abc ', steamdtKey: 'k1', updatedAt: 100 });
    assert.strictEqual(s.fields.csqaqToken.v, 'abc');
    assert.strictEqual(s.fields.csqaqToken.at, 100);
    assert.strictEqual(s.fields.steamdtKey.v, 'k1');
  });

  ok('mergeSecret 逐字段时间戳，较新的空值清除胜过旧值', () => {
    const local = { fields: { csqaqToken: { v: 'old', at: 100 }, steamdtKey: { v: 'kk', at: 300 } } };
    const sync = { fields: { csqaqToken: { v: '', at: 200 }, steamdtKey: { v: 'old', at: 100 } } };
    const m = BF.mergeSecret(local, sync);
    assert.strictEqual(m.fields.csqaqToken.v, '');
    assert.strictEqual(m.fields.steamdtKey.v, 'kk');
    assert.strictEqual(BF.secretStatus(m).csqaq, false);
    assert.strictEqual(BF.secretStatus(m).steamdt, true);
  });

  ok('mergeSecret 同时间戳非空优先', () => {
    const m = BF.mergeSecret({ fields: { csqaqToken: { v: '', at: 5 } } }, { fields: { csqaqToken: { v: 'x', at: 5 } } });
    assert.strictEqual(m.fields.csqaqToken.v, 'x');
  });

  ok('空值不会被写入为有效 Token', () => {
    assert.strictEqual(BF.cleanToken('   '), '');
    assert.strictEqual(BF.cleanToken('a b\nc'), 'abc');
  });

  ok('比例/手续费公式', () => {
    assert.ok(Math.abs(BF.steamNetFromGross(100) - 87) < 1e-9);
    assert.ok(Math.abs(BF.steamNetFromGross(60.1) - 52.287) < 1e-9);
    assert.ok(Math.abs(BF.ratioPercent(100, 80) - 125) < 1e-9);
    assert.strictEqual(BF.ratioPercent(0, 10), 0);
    assert.strictEqual(BF.ratioPercent(10, 0), 0);
    // CSQAQ 口径：比例 = 平台售价 ÷ 到手余额（越低越划算）
    assert.ok(Math.abs(BF.ratioCost(1370, 5226) - 0.26215) < 1e-4);
    assert.strictEqual(BF.ratioCost(0, 100), 0);
    assert.strictEqual(BF.ratioCost(100, 0), 0);
  });

  ok('parseCsqaqRows 金额换算 + 双平台 + 去重', () => {
    const rows = BF.parseCsqaqRows([
      {
        market_hash_name: 'AK-47 | Redline (Field-Tested)', name: 'AK-47 | 红线', img: 'x',
        buff_sell_price: '100', buff_sell_num: '50', yyyp_sell_price: '105', yyyp_sell_num: '20',
        steam_sell_price: '130', steam_buy_price: '120',
      },
      {
        market_hash_name: 'AK-47 | Redline (Field-Tested)',
        buff_sell_price: '90', buff_sell_num: '5', steam_sell_price: '130', steam_buy_price: '120',
      },
      { market_hash_name: 'NoSteamPrice', buff_sell_price: '5', steam_sell_price: '0', steam_buy_price: '0' },
    ], { fx: 6, priceUnit: 100 }); // 1 CNY = 6 UAH，钱包最小单位 1/100
    const buff = rows.find(r => r.src === 'buff');
    assert.ok(buff);
    // 100 CNY → 600.00 UAH = 60000 minor；同名同平台去重保留比例更优（买价更低 90 CNY）的一条
    assert.strictEqual(buff.extPrice, 54000);
    // 主口径对齐 CSQAQ 截图：到手余额 = Steam 求购价 × 0.87，而非挂底价或 ÷1.15
    assert.strictEqual(buff.received, Math.round(120 * 0.87 * 6 * 100));
    assert.strictEqual(buff.receivedBuy, Math.round(120 * 0.87 * 6 * 100));
    assert.strictEqual(buff.receivedSell, Math.round(130 * 0.87 * 6 * 100));
    assert.strictEqual(buff.steamBuyPrice, 120 * 6 * 100);
    assert.strictEqual(buff.steamSellPrice, 130 * 6 * 100);
    assert.ok(buff.ratio > 100 && buff.ratio < 130);
    assert.ok(Math.abs(buff.costRatio - 90 / (120 * 0.87)) < 1e-9, '比例按原始 CNY 价格计算，避免换汇取整误差');
    assert.strictEqual(rows.filter(r => r.src === 'buff').length, 1, '同名同平台去重并取更优价');
    assert.ok(rows.some(r => r.src === 'uu'));
    assert.ok(!rows.some(r => r.name === 'NoSteamPrice'));

    // 对照 CSQAQ 截图首行：平台 13.7 / Steam 求购 60.1 ×0.87=52.287 → 比例 0.262
    const ref = BF.parseCsqaqRows([{
      market_hash_name: 'Ref', name: 'Ref', buff_sell_price: '13.7', buff_sell_num: '125',
      steam_sell_price: '65', steam_buy_price: '60.1',
    }], { fx: 1, priceUnit: 100 })[0];
    assert.strictEqual(ref.steamBuyPrice, 6010);
    assert.strictEqual(ref.extPrice, 1370);
    assert.strictEqual(ref.costRatio.toFixed(3), '0.262');
    // 对照截图第 8 行：2.98 / 5.25 → 到手 4.567（3 位小数）→ 比例 0.653
    assert.strictEqual(BF.roundNet3(5.25 * 0.87), 4.567);
    const ref2 = BF.parseCsqaqRows([{
      market_hash_name: 'Ref2', name: 'Ref2', buff_sell_price: '2.98', buff_sell_num: '27',
      steam_sell_price: '5.5', steam_buy_price: '5.25',
    }], { fx: 1, priceUnit: 100 })[0];
    assert.strictEqual(ref2.costRatio.toFixed(3), '0.653');
  });

  ok('parseSteamDtBatch 平台归一与最低价', () => {
    const res = BF.parseSteamDtBatch({
      success: true,
      data: [{
        marketHashName: 'Item A',
        dataList: [
          { platform: 'BUFF', sellPrice: '10', sellCount: 3, biddingPrice: '9' },
          { platform: 'YOUPIN', sellPrice: '11', sellCount: 2 },
          { platform: 'C5', sellPrice: '9.5' },
          { platform: 'STEAM', sellPrice: '100' },
          { platform: 'BUFF', sellPrice: '8.5', sellCount: 4 },
        ],
      }],
    }, { fx: 6, priceUnit: 100 });
    assert.strictEqual(res.prices['Item A'].buff.native, 8.5);
    assert.strictEqual(res.prices['Item A'].buff.p, Math.round(8.5 * 6 * 100));
    assert.strictEqual(res.prices['Item A'].uu.v, 2);
    assert.ok(res.prices['Item A'].c5);
    assert.ok(!res.prices['Item A'].steam);
    const rows = BF.steamDtMapToRows(res.prices, { 'Item A': 70000 });
    assert.strictEqual(rows.length, 3);
    assert.ok(rows.every(r => r.received === 70000));
  });

  ok('buildCsqaqBody / buildSteamDtBody', () => {
    const b = BF.buildCsqaqBody(2);
    assert.strictEqual(b.page_index, 2);
    assert.strictEqual(b.platforms, 'BUFF-YYYP');
    assert.strictEqual(b.sort_by, 1, '对齐 CSQAQ 页面：按 Steam 最高求购价（丢求购）排序');
    assert.strictEqual(BF.buildSteamDtBody(new Array(200).fill('x')).marketHashNames.length, 100);
  });

  ok('parseBackup 白名单与别名', () => {
    const good = BF.parseBackup(JSON.stringify({ fields: { csqaqToken: ' tok ', evil: 'x' } }));
    assert.ok(good.ok);
    assert.deepStrictEqual(good.fields, { csqaqToken: 'tok' });
    assert.ok(BF.parseBackup({ csqaq: 'abc' }).ok);
    assert.strictEqual(BF.parseBackup('{bad').error, 'invalid_json');
    assert.strictEqual(BF.parseBackup({ fields: { other: 'x' } }).error, 'no_valid_fields');
    assert.ok(BF.exportBackup({ fields: { csqaqToken: { v: 't', at: 1 }, steamdtKey: { v: '', at: 2 } } }).fields.csqaqToken === 't');
  });

  // ---- 存储仓库：使用真实 mock ----
  {
    const sp = syncPair();
    let now = 1000;
    const env = sp.env(sp.a);
    env.now = () => now;
    const store = BF.createSecretStore(env);

    let r = await store.setField('csqaqToken', 'CQ1');
    assert.strictEqual(r.synced, true);
    assert.strictEqual(BF.getToken(sp.a.data[BF.SECRET_KEY], 'csqaqToken'), 'CQ1');
    assert.strictEqual(BF.getToken(sp.cloud.data[BF.SECRET_KEY], 'csqaqToken'), 'CQ1', '已镜像到云端 sync');
    let st = await store.status();
    assert.deepStrictEqual(st.configured, { csqaq: true, steamdt: false });
    assert.deepStrictEqual(st.synced, { csqaq: true, steamdt: false });

    // 另一台设备 B 本地为空，从同一云端 sync 恢复
    const envB = sp.env(sp.b);
    envB.now = () => now;
    const storeB = BF.createSecretStore(envB);
    const resB = await storeB.restoreFromSync();
    assert.strictEqual(resB.restored, true);
    assert.strictEqual(BF.getToken(sp.b.data[BF.SECRET_KEY], 'csqaqToken'), 'CQ1');

    // 设备 A 清除（时间戳更新），同步到 B 时必须胜出
    now = 2000;
    await store.clearField('csqaqToken');
    assert.strictEqual((await store.status()).configured.csqaq, false);
    now = 3000;
    const mergedB = await storeB.applySyncValue(sp.cloud.data[BF.SECRET_KEY]);
    assert.strictEqual(mergedB.changed, true);
    assert.strictEqual(BF.getToken(sp.b.data[BF.SECRET_KEY], 'csqaqToken'), '', 'sync 的清除不应被旧值覆盖');

    // 本地写后回读失败要抛错
    const bad = BF.createSecretStore(Object.assign({}, memStorage({ failLocal: true }), { now: () => 4000 }));
    await assert.rejects(() => bad.setField('csqaqToken', 'X'), /storage_write_failed/);

    // 空字符串不能通过 setField 写入（面板留空不覆盖）
    await assert.rejects(() => store.setField('steamdtKey', '   '), /empty_value/);

    // 导入备份覆盖并镜像
    now = 5000;
    const imp = await store.importFields({ csqaqToken: 'CQ2', steamdtKey: 'SD2' });
    assert.strictEqual(imp.synced, true);
    assert.deepStrictEqual((await store.status()).configured, { csqaq: true, steamdt: true });
    assert.strictEqual(BF.getToken(sp.a.data[BF.SECRET_KEY], 'csqaqToken'), 'CQ2');
    assert.strictEqual(BF.getToken(sp.a.data[BF.SECRET_KEY], 'steamdtKey'), 'SD2');
    passed++; console.log('  ok  secret store set/status/clear/sync/readback/import');
  }

  {
    // 旧扁平 key 迁移：本地/云端已有更新的显式清除时不得复活旧 Token
    const sp = syncPair();
    sp.a.data[BF.SECRET_KEY] = { v: 1, updatedAt: 5000, fields: { csqaqToken: { v: '', at: 5000 } } };
    sp.b.data[BF.SECRET_KEY] = { v: 1, updatedAt: 5000, fields: { csqaqToken: { v: '', at: 5000 } } };
    sp.a.data[BF.LEGACY_FLAT_KEY] = { csqaqToken: 'OLD', updatedAt: 100 };
    sp.cloud.data[BF.SECRET_KEY] = { v: 1, updatedAt: 5000, fields: { csqaqToken: { v: '', at: 5000 } } };
    const stA = BF.createSecretStore(sp.env(sp.a));
    const mig = await stA.migrateLegacyFlat();
    assert.strictEqual(mig.migrated, true);
    assert.strictEqual(BF.getToken(sp.a.data[BF.SECRET_KEY], 'csqaqToken'), '', '旧 Token 不应复活本地清除');
    assert.strictEqual(sp.a.data[BF.SECRET_KEY].fields.csqaqToken.at, 5000);
    assert.strictEqual(BF.getToken(sp.cloud.data[BF.SECRET_KEY], 'csqaqToken'), '', '旧 Token 不应复活云端清除');
    assert.ok(!(BF.LEGACY_FLAT_KEY in sp.a.data), '迁移确认后应删除旧 key');

    // 本地为空：旧 Token 迁移并镜像，不丢失
    const sp2 = syncPair();
    sp2.a.data[BF.LEGACY_FLAT_KEY] = { csqaqToken: 'LEG1', steamdtKey: 'K2' };
    let now2 = 7000;
    const env2 = sp2.env(sp2.a); env2.now = () => now2;
    const st2 = BF.createSecretStore(env2);
    const mig2 = await st2.migrateLegacyFlat();
    assert.strictEqual(mig2.synced, true);
    assert.strictEqual(BF.getToken(sp2.a.data[BF.SECRET_KEY], 'csqaqToken'), 'LEG1');
    assert.strictEqual(BF.getToken(sp2.cloud.data[BF.SECRET_KEY], 'steamdtKey'), 'K2');
    assert.ok(sp2.a.data[BF.SECRET_KEY].fields.csqaqToken.at > 0);

    // 同一毫秒内 保存→清除：时间戳单调递增，清除生效且不会被同时间戳非空值覆盖
    const sp3 = syncPair();
    let now3 = 1000;
    const env3 = sp3.env(sp3.a); env3.now = () => now3;
    const st3 = BF.createSecretStore(env3);
    await st3.setField('csqaqToken', 'T1');
    await st3.clearField('csqaqToken');
    assert.strictEqual(BF.getToken(sp3.a.data[BF.SECRET_KEY], 'csqaqToken'), '');
    assert.ok(sp3.a.data[BF.SECRET_KEY].fields.csqaqToken.at > 1000, '清除时间戳必须大于保存时间戳');

    // 收到落后的云端旧值：本地较新的清除胜出，并把合并结果写回云端，第三台设备不被复活
    sp3.cloud.data[BF.SECRET_KEY] = { v: 1, updatedAt: 900, fields: { csqaqToken: { v: 'OLD', at: 900 } } };
    const ap = await st3.applySyncValue(sp3.cloud.data[BF.SECRET_KEY]);
    assert.strictEqual(ap.changed, false);
    assert.strictEqual(BF.getToken(sp3.a.data[BF.SECRET_KEY], 'csqaqToken'), '');
    assert.strictEqual(BF.getToken(sp3.cloud.data[BF.SECRET_KEY], 'csqaqToken'), '', '较新的清除应回写覆盖落后云端值');
    passed++; console.log('  ok  legacy 迁移不复活清除 / 同毫秒清除 / 旧云值回写');
  }

  console.log(`\n${passed} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });