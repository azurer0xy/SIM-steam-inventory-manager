# SIM 倒余额（挂刀）参考模块 · 模块 README

> 独立模块文档。后续改版、重构面板或背景脚本时，按本文档的**需求清单**和**接入清单**把模块接回去即可，不需要重新设计。
> 最后更新：2026-12-24（对应扩展 v1.5.3 Beta）。

---

## 1. 模块是什么

在 SIM 的账号抽屉里增加一个 **「倒余额」** Tab，计算并展示**倒余额（挂刀）比例**，即：

> 在第三方平台花人民币买入饰品 → 在 Steam 社区市场卖出 → 得到的 Steam 钱包余额相当于花了几折。

**不是**展示 Steam 钱包余额本身。

### 1.1 核心公式（对齐 CSQAQ 页面口径）

```
到手 Steam 余额 = round(Steam 最高求购价 × 0.87, 3)   （对齐 CSQAQ 页面；5% 交易费 + 10% 发行商费口径）
比例 = 外部平台买入价(换算到钱包币种) ÷ 到手 Steam 余额(换算到钱包币种)
```

- 比例是 **成本 / 余额**，**越低越划算**；例如平台售价 13.7、Steam 求购价 60.1 → 到手约 52.26 → 比例约 0.262（约 0.262 元买 1 元 Steam 余额）。
- 主口径为 **Steam 最高求购价（丢求购）**，对应 CSQAQ 页面的「Steam求购价 / 到手Steam余额 / 比例」；CSQAQ 请求用 `sort_by=1` 保持一致。
- 公式与 CSQAQ 页面完全一致：到手余额 = `round(Steam最高求购价 × 0.87, 3)`，比例 = `平台售价 ÷ 到手余额`（保留 3 位小数展示，如 0.262）；已按两张参考截图逐行核对 16/16 一致。比例用原始 CNY 价格计算，避免钱包币种换算/取整造成 0.001 偏差。
- 库存物品的 Steam 到手价**必须调用引擎** `window.SteamSeller.quote(item.lowest, item.market_fee)`，不能在后端/前端另写一套费率。
- CSQAQ 返回的第三方价格与 Steam 价都是 **CNY**，通过 `https://open.er-api.com/v6/latest/CNY`（免 Key）换算到钱包币种（如 UAH），再乘 `meta.price_unit` 转成钱包最小单位。
- 实际有每笔手续费取整/最低 0.01 的误差，仅供参考，不构成交易建议。

---

## 2. 用户需求（完整清单）

### 2.1 功能需求

1. 账号抽屉新增「倒余额」Tab（与 账号 / 交易记录 / 收藏 并列），中英双语。
2. 展示内容（参考 CSQAQ 倒余额页）：物品缩略图（低分辨率即可，CSQAQ / 库存图标，加载失败自动隐藏占位）、物品名、平台、平台售价、Steam求购价、到手Steam余额、成交量、比例，默认按比例从低到高排序。同一物品/平台仍会合并展示；非 CSQAQ 行没有求购价时该列显示“—”。
3. 筛选栏支持物品搜索、平台筛选（全部 / BUFF / UU / C5 / Skinport / Market.CSGO / Waxpeer）、自定义最小成交量、比例上限（如 ≤ 0.8）、平台价上限、排序（比例↑ / 成交量↓ / 平台价↑ / 到手余额↓）与重置，手动刷新。
4. 数据源分三层，能取到则合并、按 `name|src` 去重（同名同平台优先 CSQAQ/SteamDT，再公共平台）：
   - **CSQAQ**（主，需用户自备 ApiToken）：`POST https://api.csqaq.com/api/v1/info/exchange_detail`，全市场挂刀行情，返回 BUFF/UU 买卖价与 Steam 买卖价。单 IP 限 1 次/秒；Token 需在 CSQAQ 网站绑定当前出口 IP。**后台全量分页抓取**（上限 120 页，约 1.1s/页，首屏先返回、面板每 1.2s peek 轮询直到 done），结果内存缓存 10 分钟；修复旧版只抓 4 页导致武器箱等排名靠后的物品被截断遗漏的问题。
   - **SteamDT**（备选，可有可无）：`POST https://open.steamdt.com/open/cs2/v1/price/batch`，请求头 `Authorization: Bearer <key>`，按库存 CS2 物品名批量查 BUFF/UU/C5。
   - **公共免 Key 平台**（无需任何配置）：复用现有 `sim:tp-prices`（Skinport / Market.CSGO / Waxpeer，后台已有 5 分钟缓存与多平台取最低价），只匹配当前库存里的可售物品。
5. 没有任何 Token 时也必须可用：至少显示公共平台的库存物品参考比例，并提示“配置 CSQAQ Token 可获取第三方平台挂刀行情”。
6. 未登录 Steam / 未加载库存时，CSQAQ 全市场行情仍应能显示；库存类数据为空时不报错。
7. 刷新失败要显示可读的错误提示（Token 无效 / IP 未加白名单 / 请求过快 / 汇率不可用 / 网络异常），不弹阻塞式对话框。
8. API Token/Key 未填写前，在配置区顶部显示提示：「首次使用提示：API Token / Key 只需填写一次并点击“保存”，即可长期使用；重启浏览器或更新扩展都无需重填。」两项都配置后自动隐藏。

### 2.2 “填一次，永不丢失”密钥持久化需求

用户只需填写一次 Token/Key，之后以下情况**不得要求重新填写**：

- Service Worker 被回收/重启；
- 浏览器重启；
- 扩展更新/重载；
- 清除网站数据（站点 Cookie / localStorage）；
- 误点保存（输入框留空点保存）；
- 多设备通过同一 Chrome 账号同步（同一扩展 ID）；
- 同步冲突（A 设备清除 Token，B 设备旧值不能把它“复活”）。

实现规则（**硬性要求**）：

1. Token 只允许存在 `chrome.storage.local` 的主 key **`sim_secret_cfg_v1`**，并镜像一份到 `chrome.storage.sync` 同名 key。
2. 记录结构必须版本化、**逐字段带时间戳**：
   ```json
   { "v": 1, "updatedAt": 1720000000000,
     "fields": { "csqaqToken": { "v": "xxx", "at": 1720000000000 },
                 "steamdtKey": { "v": "",    "at": 1720000001000 } } }
   ```
   - `v: ""` 是**显式清除标记**，也带 `at`；合并时逐字段取 `at` 较大者，同时间戳非空优先。
3. 写入必须“写本地 → 回读校验字段完全一致 → 失败抛 `storage_write_failed` → 成功再写 sync 镜像”。sync 写失败不算本地失败，但状态要显示“仅本地”。
4. 生命周期自动恢复：`chrome.runtime.onInstalled`、`chrome.runtime.onStartup` 时执行
   `migrateLegacyFlat()`（迁移旧 key `sim_bg_arbcfg`）→ `restoreFromSync()`（本地为空/落后时用时间戳合并回填）。
5. 监听 `chrome.storage.onChanged`：`area === 'sync'` 且 `changes.sim_secret_cfg_v1` 变化时，**按时间戳合并**回本地，禁止直接覆盖本地（否则会覆盖本地更新的清除）。
6. 旧版兼容（幂等迁移）：
   - 后台读取旧扁平 key `sim_bg_arbcfg`（`{csqaqToken, steamdtKey}`）迁移进新结构，回读确认后删除旧 key。
   - 面板读取旧 `localStorage['sim_steamdt_key']`（旧版在页面源里存的 SteamDT Key），迁移成功并回读确认后删除。
7. 面板永远不能拿到已保存 Token 的明文：
   - `sim:arb-config` 普通查询/保存/清除只返回 `{configured:{csqaq,steamdt}, synced:{csqaq,steamdt}}`；
   - 只有用户**显式点击“备份 Token”**（`action:'export'`）才返回明文备份 JSON；
   - 输入框保存后清空，placeholder 显示“已配置（留空保持不变）”。
8. “留空点保存”不得清空已有配置；只有“清除”按钮才发送 `{clear:'csqaqToken'}` 之类。
9. 支持手动备份/恢复：备份导出 `{app:'SIM', module:'balance-flip', version:1, exportedAt, fields:{...}}` 明文 JSON；导入只接受白名单字段（`csqaqToken` / `steamdtKey`，兼容别名 `csqaq` / `steamdt`），字符串、清洗空白、最大 4096 字符，其他字段一律忽略。
10. 任何代码、日志、错误消息、URL、README、manifest 中都不得出现或拼接 Token 明文；不得把 Token 写进 `sim_bg_cfg` 这类会被整块覆盖的配置。

### 2.3 安全与隐私

- 权限只新增：`https://api.csqaq.com/*`、`https://open.steamdt.com/*`（汇率 `https://open.er-api.com/*` 已有）。
- 请求使用 `credentials:'omit'`、`cache:'no-store'`；Token 只放在请求头（`ApiToken` / `Authorization: Bearer`），不放 URL。
- 不向 GitHub 或任何第三方回传用户 Token。
- 已知边界：SIM 的 `panel.js` 运行在页面 MAIN world，保存 Token 时经过 `window.postMessage` 到 `bridge.js`（ISOLATED world）再进后台；对恶意页面脚本来说存在理论可见性。这是现有面板架构的固有限制，若未来把面板整体迁到 ISOLATED world，应同步把 Token 表单迁过去，进一步隔离。

---

## 3. 文件与接入点

| 文件 | 作用 |
|---|---|
| `extension/balance-flip.js` | **后台独立模块**（`self.SIMBalanceFlip`，Node 下 `module.exports`）：密钥仓库 `createSecretStore`、`normSecret/mergeSecret/parseBackup/exportBackup`、费率与比例函数、CSQAQ/SteamDT 请求体与解析、去重。不依赖 DOM/window/localStorage。 |
| `extension/background.js` | `importScripts('balance-flip.js')`；创建 `bfStore`；汇率 `bfFxToWallet`；`bfFetchCsqaq`（分页+节流+缓存）、`bfHandleArbPrices`；生命周期恢复与 `storage.onChanged` 合并；消息入口 `sim:arb-config`、`sim:arb-prices`。 |
| `extension/panel.js` | 抽屉静态标签 `<button data-tab="arb">倒余额</button>`；CSS `.arb*`；`ARB_STATE`；`ensureArbMeta`、`renderArbSide`、`loadArbData`、`drawArbRows`、`arbErrText`；`renderSide` 分发、`srefresh` 刷新、Tab 点击初始化；i18n 对 `['倒余额','Balance flip']` 与动态 `T(zh,en)`。 |
| `extension/manifest.json` | `host_permissions` 增加 `https://api.csqaq.com/*`、`https://open.steamdt.com/*`。 |
| `extension/tests/balance_flip_test.js` | Node 单元测试：`node tests/balance_flip_test.js`（10 项，覆盖合并/清除/回读/同步/恢复/解析/去重/备份）。 |
| `extension/tests/balance_flip_bg_test.js` | 后台消息集成测试（mock fetch/chrome.storage）：`node tests/balance_flip_bg_test.js`（验证 `sim:arb-config` / `sim:arb-prices`、Token 不进 URL/响应/日志、缓存、清除同步、请求失败不清 Token）。 |
| `docs/BALANCE_FLIP_MODULE.md` | 本文档。 |

### 3.1 消息协议（面板 ↔ 后台，经 bridge.js）

`sim:arb-config`
- `{}` → `{ok, configured:{csqaq,steamdt}, synced:{csqaq,steamdt}, backup:{csqaq,steamdt}}`（无明文）
- `{set:{csqaqToken?:'...', steamdtKey?:'...'}}` → 只保存非空字段，空串忽略；返回同上 + `applied`
- `{clear:'csqaqToken'|'steamdtKey'}` → 显式清除并返回状态
- `{action:'export'}` → `{ok:true, backup:{...明文}}`
- `{action:'import', backup:'<JSON 字符串或对象>'}` → 校验后覆盖式写入（时间戳取当前+1 保证导入生效），返回状态或 `{ok:false,error}`

`sim:arb-prices`
- `{source:'csqaq', currencyName:'UAH', priceUnit:100, force:false, peek?:true}` →
  `{ok, rows:[{name,displayName,appid,img,src,srcName,extPrice,nativePrice,nativeCurrency,lowest,steamSellPrice,steamBuyPrice,received,receivedSell,receivedBuy,volume,ratio,ratioBuy,costRatio,mode:'market',ts}], providers, partial, warning, loading, done, pages, total, fx, currency, ts}`
  - `extPrice/steamBuyPrice/received/receivedBuy/lowest` 均为**钱包币种最小单位**；`nativePrice` 为 CNY 原值。`received` 为 Steam 求购价扣费后的到手余额，`receivedSell` 为挂底价到手；`costRatio = extPrice / received`。
  - `force:false` 返回首屏快照并置 `loading:true`，后台继续按页抓取；`peek:true` 只返回当前进度不发起新请求；`loading:false` 且 `done:true` 表示抓完。`warning:'csqaq_partial'` 表示触达 120 页上限。
  - 错误：`missing_key` / `auth` / `rate_limited` / `fx_missing` / `csqaq_failed` / `HTTP xxx` / abort。
- `{source:'steamdt', names:[...], currencyName, priceUnit}` →
  `{ok, prices:{ [marketHashName]: { buff|uu|c5: {p,native,native_currency:'CNY',v,bid,updateTime} } }, providers, fx, currency, ts}`
  - 错误：`missing_key` / `auth` / `fx_missing` / `steamdt_failed...`。

### 3.2 后台函数/常量速查（`balance-flip.js`）

- 常量：`SECRET_KEY='sim_secret_cfg_v1'`、`LEGACY_FLAT_KEY='sim_bg_arbcfg'`、`SECRET_FIELDS=['csqaqToken','steamdtKey']`、`STEAM_NET_RATE=0.87`、`CSQAQ_ENDPOINT`。
- `normSecret` / `mergeSecret` / `secretEqual` / `secretStatus` / `getToken` / `hasAnyValue`
- `exportBackup` / `parseBackup`
- `createSecretStore({localGet, localSet, syncGet, syncSet, now})` → `readLocal/readSync/migrateLegacyFlat/setField/clearField/importFields/restoreFromSync/applySyncValue/exportBackup/status`
- `buildCsqaqBody(pageIndex)` / `parseCsqaqRows(list,{fx,priceUnit})` / `dedupeRows`
- `buildSteamDtBody(names)` / `parseSteamDtBatch(body,{fx,priceUnit})` / `steamDtMapToRows(prices, receivedByName)`

---

## 4. 以后改版如何接回（检查清单）

1. **manifest**：确认 `host_permissions` 含 `https://api.csqaq.com/*`、`https://open.steamdt.com/*`、`https://open.er-api.com/*`；权限需 `storage`。
2. **background**：顶部 `importScripts('balance-flip.js'); var BF = self.SIMBalanceFlip;`；紧邻调用 `bfStore = BF.createSecretStore({...})`（env 的 localGet/localSet 用现有封装，sync 用 `bfSyncGet/bfSyncSet`）；在 `onInstalled`、`onStartup` 调 `bfRestoreAll()`；注册 `chrome.storage.onChanged` 的 sync 合并；在 `chrome.runtime.onMessage` 中保留 `sim:arb-config` 和 `sim:arb-prices` 两个分支。**不要**把 `sim_secret_cfg_v1` 并入 `sim_bg_cfg` 或任何 DEFAULT 回写逻辑。
3. **panel**：
   - 静态 HTML `#sidetabs` 里保留 `data-tab="arb"` 按钮，`I18N_PAIRS` 有 `['倒余额','Balance flip']`；
   - `renderSide()` 分发 `arb → renderArbSide()`，`titles` 含 `arb`；
   - Tab 点击与 `srefresh` 里都要 `ensureArbMeta()` 后再渲染/加载；
   - `renderArbSide` 依赖元素 id：`arb_csqaq/arb_csqaq_save/arb_csqaq_clear/arb_steamdt/arb_steamdt_save/arb_steamdt_clear/arb_backup/arb_restore/arb_iotext/arb_iocopy/arb_ioapply/arb_ioclose/arb_filter/arb_minvol/arb_refresh/arbmsg/arbrows`，改名时同步改函数；
   - 静态文案给 `L()/T()` 提供中英对照（现有代码已是 T 包裹）。
4. **数据结构兼容**：面板依赖 `window.SteamSeller.meta` 的 `currency_name / price_unit / currency_code`，以及 `window.SteamSeller.quote(lowest, market_fee)`；如果引擎重构了这些接口，需在 `loadArbData` 同步适配。
5. **样式**：保留 `.arbcfg/.arbrow/.arbhead/.arbnote/.arbbar` 等类名，或一并改名。
6. **测试**：`node --check` 检查 `balance-flip.js / background.js / panel.js`；`cd extension && node tests/balance_flip_test.js`；再在 Chrome/Edge 真实加载扩展验证（见下）。

### 4.1 手工验收步骤

1. 打开库存页 → 右下角 SIM 面板 → 登录后点账号按钮 ▤ → 切到「倒余额」。
2. 未填 Token：公共平台有数据的库存物品出现行；无数据显示引导文案；界面无报错。
3. 填一个错误 CSQAQ Token 保存 → 出现“Token 无效或 IP 未绑定白名单”；本地配置仍为已配置状态（不因请求失败丢 Token）。
4. 填正确 Token 且 CSQAQ 已绑定出口 IP → 出现 BUFF/UU 行情行，比例 = 到手 ÷ 买价 × 100，按比例降序。
5. 重启浏览器 / 在扩展管理页点“重新加载” → 打开抽屉仍是“已配置”，无需重填。
6. 输入框留空点保存 → 提示“留空保持不变”，已配置状态不变。
7. 点“清除” → 变“未配置”，对应来源不再请求。
8. 点“备份 Token” → 出现 JSON；复制保存；清除后用“恢复备份”粘贴导入 → 恢复“已配置”。
9. 查看 `chrome.storage.local` 与 `chrome.storage.sync` 的 `sim_secret_cfg_v1`：均为 `fields.csqaqToken.{v,at}` 结构；Console/日志中无 Token 明文。

---

## 5. 已知限制与注意事项

- CSQAQ：仅 CS2；单 IP 1 次/秒；Token 绑定 IP，换网/换出口 IP 后需到 CSQAQ 重新绑定（Token 本身不丢，无需重填）；免费额度/字段以官方文档为准。
- SteamDT：仅为可选备份源，只查库存 CS2 物品；平台字段在 `dataList[].platform`，归一化到 `buff / uu / c5`，忽略 `steam/skinport/other`。
- 公共平台：Skinport / Market.CSGO / Waxpeer 只覆盖其收录的物品，冷门卡牌等无数据；后台已有 5 分钟缓存与 60 秒失败冷却，面板不要绕过缓存猛刷。
- 比例未计交易冷却（7 天）、Steam 挂单成交时间、汇率点差、提现成本；仅作参考。
- `localStorage` 只用于一次性迁移旧 `sim_steamdt_key`，新逻辑不得再往页面 `localStorage` 存 Token。
- `chrome.storage.sync` 在未登录同步/关闭同步时仍可写本地 sync 区；状态会显示“仅本地”，不视为保存失败。
- 卸载扩展会清空 `storage.local`；重装同一账号且开启 Chrome 同步时通常会从 sync 回填，但**手动备份 JSON**才是跨浏览器/无同步场景的最后保底。