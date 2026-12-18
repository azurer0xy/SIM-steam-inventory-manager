# SIM - Steam Inventory Manager

> A browser extension that sells Steam inventory items in bulk. The engine runs **inside** `steamcommunity.com` pages, so same-origin requests carry your existing login — **no backend, no proxy, no API key, no desktop app**. Just your own browser on your home network.

![version](https://img.shields.io/badge/version-1.3_Beta-yellow)
![platform](https://img.shields.io/badge/platform-Chrome%20%7C%20Edge%20%7C%20Firefox-7289da)
![manifest](https://img.shields.io/badge/manifest-V3-orange)

**English** · [简体中文](#简体中文)

> **⚠️ v1.3 Beta pre-release: this build may be unstable or not work properly. Most users should keep using the [v1.2 stable release](https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.2).**

---

## What it does

| Capability | Details |
|---|---|
| **Auto inventory load** | Open the selected game's inventory page and the first step — inventory fetching — runs automatically. Unsellable / untradable items are hidden and counted by reason. |
| **Real inventory categories** | Reads Steam's `g_rgAppContextData` (or fetches the inventory HTML same-origin) and lists only categories you actually own (`asset_count > 0`); switching a category re-fetches its inventory and prices immediately. |
| **Auto prices after filtering** | Confirm the filter drawer and market prices are fetched automatically. A progress bar keeps you informed the whole time. |
| **Market price engine** | Bulk search scan first for categories with ≥8 pending stacks (up to 100 items/page, low-hit stop); remaining items use two-layer `/market/orderbook` with `priceoverview` fallback. Identical names fetched once; search/request failures are never misread as "no market price". |
| **Prices never lost, never stale** | Fetched prices are written to `sessionStorage` immediately and survive refresh; 5-minute TTL, expired prices are re-fetched at latest value. |
| **Auto resume** | Items not fetched in one pass are retried after cooldown rounds (8s → 12s → 16s → 24s, up to 4 rounds), stoppable anytime; re-running only fetches the missing ones. |
| **Bulk listing** | Tick multiple cards and "sell selected", or sell a single kind; per-card custom quantity; everything is submitted one item at a time with randomized intervals. |
| **Follow the market** | Lists at the lowest current asking price by default (undercut 0); adjustable undercut and minimum received; fee model matches SEE. |
| **Item grid** | Same name + same wear merged into `×N` cards with wear bar, tags, unit price and wallet balance; thumbnails lazy-load in viewport. |
| **Bilingual UI** | Switch between English and 中文 in-panel; preference persists in `localStorage`. |
| **Filters & extras** | "Cases only / exclude cases / all", account avatar & name, steamid, currency fee rules, and a GitHub update check with pre-release warnings. |

> Selling is irreversible. Every sell action is triggered by your own click, with an in-panel confirmation and a "preview pricing" step to verify first.

### Screenshots

Item grid with market prices (stack badge `×N`, unit price, wear tags, wallet balance):

![Item grid and prices](docs/screenshots/panel_items_prices_en.png)

"Cases only" category filter (non-case items hidden automatically):

![Cases-only filter](docs/screenshots/panel_cases_filter_en.png)

Serial listing with live log of successfully submitted sell requests:

![Successful sell requests](docs/screenshots/panel_sell_success_en.png)

### Why a browser extension

| Approach | Problem |
|---|---|
| Desktop exe + embedded browser | Sandbox / data-center IP, trading community blocks it, login session hard to reuse |
| iOS / PWA | Same-origin policy blocks carrying Steam cookies or injecting into the page |
| **Browser extension** | Content script runs inside the Steam page — same origin + login session + home IP, closest to SEE's runtime, lowest risk control surface |

### Quick start

1. In Chrome / Edge open `chrome://extensions` (Edge: `edge://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and select this repository's `extension/` directory.
   - Firefox: `about:debugging` → "Load Temporary Add-on" and pick `manifest.json` (MV3 `world:MAIN` needs a recent version).
3. Open the [Steam Community Market](https://steamcommunity.com/market/) and log in, then click the round **S** button at the bottom-right to open the panel.
4. Pick your language and game → open that game's inventory page (inventory is fetched automatically) → open the filter drawer, set filters and apply (prices are fetched automatically, with a progress bar) → preview pricing → tick cards and "sell selected", or sell a single kind.

> If the panel does not appear after first load, refresh the Steam page. The toolbar popup points you to the Steam Market page.

### Usage flow

1. **Login**: click the button under the status card to open Steam in a new tab (does not replace the current page); when logged in with the inventory URL, it jumps back automatically.
2. **Inventory (automatic)**: opening the selected game's inventory page fetches the inventory; historical `market_marketable_restriction` cooldown days from a token reset are not treated as a ban (real `/market/sellitem/` still allows listing).
3. **Prices (automatic after filters)**: confirm the filter drawer to fetch prices. Categories with ≥8 pending stacks first scan Steam's popular market list in bulk (100/page, stops early on low hits); leftovers fall back to the parallel orderbook path. An authoritative `0 listings` from orderbook means no market price and skips the fallback request; rate limits back off automatically. Hide/filter switches affect display only, never the sell set.
4. **Pricing**: undercut 0 follows the lowest asking price; undercut 1 goes one minimal unit lower to rank first and sell faster; minimum received blocks sales below a threshold.
5. **Selling**: tick multiple cards for bulk sell, or sell a single kind; stacked cards accept a quantity. The engine submits serially (1.2–1.8 s interval), removes sold cards, and can be stopped anytime.

### Pricing semantics

`market/sellitem`'s `price` is the **seller's received amount** before fees; Steam adds fees when showing the buyer's listing price.

- **Default = follow the lowest asking price**: with `undercut=0` the received amount is binary-searched so the buyer's listing price exactly equals `lowest_price`.
- `undercut=1`: one minimal unit lower — ranks first, sells fastest, at a tiny cost.
- `minReceived`: do not sell below this received amount.
- Fee model ported from SEE (including the 2025-12 rule: UAH and 10 other currencies use `Math.round`); differential-tested against SEE as oracle over thousands of inputs with zero mismatches.

> Trade-off: following the lowest price maximizes revenue but queues behind equal-price listings; undercut 1 sacrifices a tiny amount for the fastest sale. The default is the former.

### Project structure

| Path | Description |
|---|---|
| `extension/manifest.json` | Manifest V3; content script injected with `world: "MAIN"` into the community domain |
| `extension/engine.js` | In-page engine (`window.SteamSeller`): inventory / prices / pricing / listing / backoff / abort / filtering |
| `extension/panel.js` | In-page floating panel, Shadow DOM isolated, Steam-style UI, i18n, auto flow |
| `extension/_locales/` | `en` / `zh_CN` message catalogs for store and in-panel localization |
| `extension/popup.html` | Toolbar guide page |
| `extension/icons/` | Extension icons (inverted Steam logo: light background + dark blue logo) |
| `extension/tests/` | Engine stress / simulation tests + end-to-end tests |
| `docs/` | [Privacy policy](docs/PRIVACY.md), [store listing copy](docs/STORE_LISTING.md), store assets, screenshots |

See [`extension/README.md`](extension/README.md) for full feature and parameter details, and [`OPTIMIZATION_REPORT.md`](OPTIMIZATION_REPORT.md) for optimization notes.

### Tests

```bash
node extension/tests/engine_stress_test.js        # engine stress / boundary (68 cases)
node extension/tests/simulation_test.js           # real-scenario simulation (11 scenarios)
python3 extension/tests/test_e2e.py               # E2E: load extension + mock Steam
python3 extension/tests/test_v108_e2e.py          # E2E: i18n / drawer / progress / auto flow
python3 extension/tests/test_resume_e2e.py        # E2E: 续抓失败后补抓（自动化隐藏按钮回归）
python3 extension/tests/test_stacking_e2e.py      # stacking merge + serial per-kind selling
python3 extension/tests/test_card_actions_e2e.py  # card-level selling + image optimization
python3 extension/tests/test_orderbook_e2e.py     # two-layer orderbook prices
# others: test_update / test_account / test_hidden / test_login_nav / test_v190
```

Engine coverage: price parsing (4 localized formats), orderbook two-layer/single-layer primary path and fallback, same-name cache and TTL expiry, failures never cached, 429 backoff and circuit-breaker reset, priority scheduling, speed-up ladder, abort semantics, 1000-item scale. E2E coverage: real Chromium + isolated profile from inventory fetch to sale, XSS escaping, Steam-style UI assertions, v1.0.8+ bilingual UI / filter drawer / progress bar / auto inventory-and-price flow, and v1.1.0 geometric minimal UI.

### Privacy & safety

- The extension contains **no account or password** and uploads no personal data; it reuses the Steam session already logged in in your browser.
- No backend, no proxy, no remote code; price cache lives only in `sessionStorage` and expires in 5 minutes (see [Privacy policy](docs/PRIVACY.md)).
- Selling is irreversible: bulk automated listing is a grey area under Steam's terms and high frequency may trigger risk controls. Keep volume and rate moderate.
- Try one low-value item end-to-end first, then scale up.

---

## 简体中文

# SIM - Steam 库存管理器

> **⚠️ v1.3 Beta 预发行版：可能不稳定或无法正常使用，普通用户请继续使用 [v1.2 正式版](https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.2)。**

> 批量出售 Steam 库存的浏览器扩展。引擎直接注入 `steamcommunity.com` 页面内运行，同源请求自带登录态 —— **无后端、无代理、无 API Key、无桌面程序**，就用你自己浏览器的家庭网络。

[English](#sim--steam-inventory-manager) · **简体中文**

### 能做什么

| 能力 | 说明 |
|---|---|
| **自动抓库存** | 打开所选游戏的库存页即自动执行第一步抓库存；自动隐藏不可售/不可交易物品并按原因统计 |
| **筛选后自动抓底价** | 确认筛选抽屉后自动抓市场底价；全程进度条，随时掌握抓取进度 |
| **抓市场底价** | 同一分类 ≥8 种待抓物品先批量扫描热门列表（每页 100 件、低命中早停），剩余物品走 `/market/orderbook` 双层解析并回退 `priceoverview`；同名只抓一次；搜索/请求失败绝不误判为「无市场价」 |
| **底价不丢不旧** | 已抓价格实时写入 `sessionStorage`，刷新不丢；5 分钟 TTL，过期自动重抓最新价 |
| **自动续抓** | 一次抓不完按冷却轮续抓剩余（8s→12s→16s→24s，最多 4 轮），可随时停止；再抓只补未取到的 |
| **多选批量上架** | 勾选多卡「一键出售选中」，或单卡「出售本种」；每卡自定义数量；全程逐件串行 + 随机间隔 |
| **跟随市场定价** | 默认按市场在售最低价挂牌（压价 0），可调压价与最低到手价；手续费算法对齐 SEE |
| **物品网格** | 同名同磨损合并 `×N` 卡片，展示磨损条/标签/单价/钱包余额，缩略图视口懒加载 |
| **中英双语** | 面板内一键切换 English / 中文，偏好存 `localStorage` |
| **筛选与辅助** | 「仅武器箱 / 排除武器箱 / 全部」筛选；账号头像与名称、steamid、币种手续费规则、检查 GitHub 更新（预发行版会警告并引导回 v1.2 正式版） |

> 出售不可逆。所有出售动作均由你本人点击触发，面板有二次确认，并可用「预览定价」先核对。

### 截图预览

物品网格 + 底价抓取（堆叠角标 `×N`、单价、磨损标签、钱包余额）：

![物品网格与底价](docs/screenshots/panel_items_prices.png)

「仅武器箱」分类筛选（自动隐藏非武器箱物品）：

![仅武器箱筛选](docs/screenshots/panel_cases_filter.png)

逐件串行上架，成功发起出售请求的实时日志：

![成功发起出售请求](docs/screenshots/panel_sell_success.png)

### 为什么用浏览器扩展

| 方案 | 问题 |
|---|---|
| 桌面 exe + 内嵌浏览器 | 沙箱/数据中心 IP，社区域易被阻断，登录态难复用 |
| iOS / PWA | 同源策略限制，无法跨域携带 Steam Cookie 或注入页面 |
| **浏览器扩展** | 内容脚本运行在 Steam 页面内，同源 + 登录态 + 家庭 IP，最接近 SEE 的运行环境，风控最低 |

### 快速开始

1. Chrome / Edge 打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启「开发者模式」
2. 点「加载已解压的扩展程序」，选择本仓库的 `extension/` 目录
   - Firefox：`about:debugging` →「临时载入附加组件」选择 `manifest.json`（MV3 `world:MAIN` 需较新版本）
3. 打开 [Steam 社区市场](https://steamcommunity.com/market/) 并登录，点页面右下角圆形 **S** 按钮打开面板
4. 选语言与游戏 → 打开该游戏库存页（自动抓库存）→ 点「筛选」展开抽屉、设置并「应用筛选」（自动抓底价，带进度条）→ 预览定价 → 勾选卡片「一键出售选中」或单卡「出售本种」

> 首次加载后若面板未出现，刷新 Steam 页面即可。工具栏弹窗会引导你打开 Steam 市场页。

### 使用流程

1. **登录**：点状态卡下方按钮在新标签打开 Steam（不替换当前页）；未登录时 `goto` 携带库存 URL，登录后自动回跳
2. **抓库存（自动）**：打开所选游戏库存页即抓取；令牌重置带来的 `market_marketable_restriction` 历史天数不作为禁售判据（实测 `/market/sellitem/` 仍放行）
3. **抓底价（筛选确认后自动）**：点「应用筛选」或进入库存页后自动触发；同一分类 ≥8 种待抓物品先用热门搜索列表批量命中，低命中立即停扫并把剩余交给 orderbook；orderbook 权威 `0 挂单` 直接判定无市场价、免兜底请求；搜索/限流异常均自动回退或退避。隐藏开关只影响展示，不影响出售集合
4. **定价**：压价 0 跟随市场在售最低价；压价 1 低 1 个最小单位排最前、成交更快；低于最低到手价不卖
5. **出售**：勾选多卡一键出售，或单卡出售；堆叠卡可设「出售数量」。引擎逐件串行上架（间隔 1.2–1.8 秒），售出卡片自动移除，随时可「停止」

### 定价语义

`market/sellitem` 的 `price` 是**卖家到手价**（before fees），Steam 自动加手续费显示给买家。

- **默认定价 = 跟随市场在售最低价**：`undercut=0` 时二分反算到手价，使买家挂牌价正好等于 `lowest_price`
- `undercut=1`：低 1 个最小单位、排最前、最快成交（牺牲极小收益）
- `minReceived`（最低到手）低于此值不卖
- 手续费模型移植自 SEE（含 2025-12 新规：UAH 等 11 币种用 `Math.round`）；以 SEE 为 oracle 差分校验，数千组输入 0 不一致

> 权衡：跟随最低价收益最大，但与现有挂单同价需排队；压价 1 牺牲极小收益换最快成交。默认取前者。

### 项目结构

| 路径 | 说明 |
|---|---|
| `extension/manifest.json` | Manifest V3 清单，content script 以 `world: "MAIN"` 注入社区域 |
| `extension/engine.js` | 页面内引擎（`window.SteamSeller`）：库存/底价/定价/上架/退避/中止/过滤 |
| `extension/panel.js` | 页面内浮动面板，Shadow DOM 隔离，Steam 风格 UI，i18n，自动流程 |
| `extension/_locales/` | `en` / `zh_CN` 消息字典，供商店与面板本地化 |
| `extension/popup.html` | 工具栏引导页 |
| `extension/icons/` | 扩展图标（Steam logo 反转色：浅底 + 深蓝 logo） |
| `extension/tests/` | 引擎压力/模拟测试 + 端到端测试 |
| `docs/` | [隐私政策](docs/PRIVACY.md)、[商店提交文案](docs/STORE_LISTING.md)、商店素材、截图 |

完整功能与参数见 [`extension/README.md`](extension/README.md)，优化细节见 [`OPTIMIZATION_REPORT.md`](OPTIMIZATION_REPORT.md)。

### 测试

```bash
node extension/tests/engine_stress_test.js        # 引擎压力/边界（49 项）
node extension/tests/simulation_test.js           # 真实场景模拟（11 场景）
python3 extension/tests/test_e2e.py               # 端到端：加载扩展 + mock Steam
python3 extension/tests/test_v108_e2e.py          # 端到端：双语 / 抽屉 / 进度条 / 自动流程
python3 extension/tests/test_resume_e2e.py        # 端到端：续抓失败后补抓（隐藏按钮回归）
python3 extension/tests/test_stacking_e2e.py      # 堆叠合并 + 逐种串行出售
python3 extension/tests/test_card_actions_e2e.py  # 卡片级出售 + 图片优化
python3 extension/tests/test_orderbook_e2e.py     # 双层 orderbook 底价
# 其余：test_update / test_account / test_hidden / test_login_nav / test_v190
```

引擎层覆盖：价格解析（4 种本地化格式）、orderbook 双层/单层主路径与回退、同名缓存与 TTL 过期、失败不缓存、429 退避与熔断重置、优先级调度、提速阶梯、可中止语义、1000 件大数据量。端到端层覆盖真实 Chromium + 隔离 profile 下从抓库存到出售的全流程、XSS 转义、Steam 风格 UI 断言，以及 v1.0.8 中英双语 / 筛选抽屉 / 进度条 / 自动抓库存与底价流程，以及 v1.1.0 几何极简 UI。

### 隐私与安全

- 扩展**不含任何账号/密码**，也不上传任何个人数据；登录态完全复用你浏览器已登录的 Steam 会话
- 无后端、无代理、无远程代码；价格缓存仅存于 `sessionStorage` 且 5 分钟过期（详见 [隐私政策](docs/PRIVACY.md)）
- 出售不可逆：批量自动化上架属 Steam 条款灰色地带，高频操作可能触发风控，请控制数量与频率
- 建议先用 1 件低价物品走通全流程，再逐步放量
