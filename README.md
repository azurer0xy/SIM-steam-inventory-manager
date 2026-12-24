# SIM — Steam Inventory Manager

> Price and bulk-sell your Steam inventory from a compact panel inside `steamcommunity.com`.
> Steam requests reuse your browser login — **no backend, no proxy, no API key, no desktop app**.
>
> **中文简介：** 在 Steam 社区市场页面内抓取库存底价、批量出售库存的浏览器扩展；真实库存分类、后台静默抓价、费用明细与市场行情详情、本地成交台账与收藏，完整中英双语，无后端、无 API Key。

**Install from Microsoft Edge Add-ons:** [English](https://microsoftedge.microsoft.com/addons/detail/lhpdegggfikmhhimiecllojedddpldbf?hl=en-US) · [简体中文](https://microsoftedge.microsoft.com/addons/detail/lhpdegggfikmhhimiecllojedddpldbf?hl=zh-CN)

![version](https://img.shields.io/badge/version-1.5.3--beta-orange)
![platform](https://img.shields.io/badge/platform-Chrome%20%7C%20Edge%20%7C%20Firefox-7289da)
![manifest](https://img.shields.io/badge/manifest-V3-orange)

**English** · [简体中文](#简体中文)

> **v1.5.3 Beta — Display-currency settings & a single Settings drawer** — pick what currency prices are shown in: wallet original, 12 preset currencies (CNY / USD / EUR / GBP / HKD / JPY / RUB / KRW / TWD / SGD / AUD / CAD) converted with live reference rates, or a fully custom unit symbol + rate (e.g. `1 UAH = 7 pts`). Cards, market details, pricing & fee breakdown, confirm dialog, account ledger and balance-flip views all follow the chosen display unit, keep the wallet-currency amount as a small reference (or native amount when displaying a preset/custom unit), while listing and settlement stay in the Steam wallet currency. Fullscreen, language and update check now live with the display-currency picker inside one **Settings** drawer — the top bar keeps an account center button (new icon, next to **⚙**), **⚙** and **×** — and the **Pricing / fee details** entry moves into the bottom sell drawer above **Sell selected**. The filter drawer now adapts to the selected game/inventory: CS2 keeps case filters plus tagged item types/rarity, Dota 2 filters by type/rarity, Steam cards offer standard/foil filters; UAH 3-decimal history prices no longer inflate 24h/30d change by 1000×.
>
> **v1.5.2 Beta — Cleaner, quieter UI** — slimmer 500 px main panel, fewer decorative elements and helper texts, compact status card / quick actions / filter drawer / list header, condensed cards (thumbnail, name, price, buy orders only with a compact `↗` details button), logs collapsed by default, trimmed sell and pricing panels, 8 key market metrics, more compact account/balance-flip layouts, shorter timestamps, and narrow-screen wrapping.
>
> **v1.5.1 (stable) — Balance flip aligned with CSQAQ** — CSQAQ-style columns (item thumbnail / 平台售价 / Steam求购价 / 到手Steam余额 / 成交量 / 比例), net balance = round(Steam highest buy order × 0.87, 3), ratio = buy price ÷ net balance (lower is better), item search, custom minimum volume, ratio / price filters, sorting and reset, low-resolution item thumbnails, progressive full CSQAQ pagination (up to 120 pages, 1.1 s/page, 10-minute cache) fixing missing weapon cases, one-time token hint, direct CSQAQ / SteamDT token links and hardened token saves; also includes the sell fee breakdown, market-detail modal, account drawer, favorites, floating/fullscreen modes and background update download.


---

## Interface tour

A quick look at the three main surfaces. Click an image to open the full-size version.

| Main panel | Filters & pricing | Confirm listing |
|:---:|:---:|:---:|
| <img src="docs/screenshots/panel_main_en.png" width="260" alt="SIM main panel"> | <img src="docs/screenshots/panel_filter_en.png" width="260" alt="SIM filters and pricing drawer"> | <img src="docs/screenshots/panel_confirm_en.png" width="260" alt="SIM confirm listing dialog"> |
| **Account & inventory** — status card, wallet balance, owned category picker, undercut bar, `×N` stack cards with live lowest prices. | **Display filters & pricing** — all / cases only / exclude cases, hide unsellable or no-price items, pricing mode, preview and apply. | **Final price check** — buyer total and net received, per-row buyer price with ± steps, cancel or list serially. |

**Toolbar popup**: pick a game category and open its inventory page in one click; the panel then loads inventory and prices automatically.

<img src="docs/screenshots/popup_en.png" width="170" alt="SIM toolbar popup">

## Highlights

- **Real inventory categories** — lists only categories you actually own; switching category reloads inventory and prices, and interrupts any in-progress price fetch immediately.
- **Faster price engine** — large inventories fetch public bulk price lists from **Skinport / Market.CSGO / Waxpeer** in parallel (lowest across sources, outlier-guarded; 5-minute cache persisted in `storage.session`, failed feeds cooled down 60 s); the bulk request starts as soon as inventory loads, then at most 1.5 s is awaited before precise fallback for items without a bulk price — including niche Steam trading cards — via per-item `orderbook` → `priceoverview` lookups (150→70 ms adaptive gap). Prices fill card by card as they arrive. Note: Steam's UAH (Ukraine) market currently lists whole hryvnias only, so `x.00` UAH prices reflect Steam's pricing rule rather than plugin rounding.
- **Multi-tab & background** — visible-tab lease prevents two inventory tabs from fetching at once; the MV3 service worker keeps refreshing tracked inventories silently in the background and serves cached prices instantly when you open another inventory page.
- **Non-blocking workflow** — select and list already-priced items before a fetch reaches 100%; the fetch stops cleanly when you confirm a sale.
- **Prices stay fresh** — fetched lows are written to `sessionStorage` immediately (5-minute TTL) and missing items auto-resume with short backoff.
- **Flexible pricing** — undercut the current lowest listing, edit prices per row in the confirm dialog, or set a minimum received; the secondary **Pricing** panel previews initial low → listing price → Steam/publisher fees → seller net with a unified engine calculation.
- **v1.5.3 Beta — Display currency & Settings drawer** — custom display currency (wallet original / presets / custom unit + rate), wallet-native reference under converted prices, unified Settings drawer for display currency, fullscreen, language and updates, and the pricing entry moved into the bottom sell drawer.
- **v1.5.2 Beta — UI reduction** — compact layout and lower text density across the main panel, filter drawer, sell/pricing panels, market-detail modal, account drawer and balance-flip list; logs fold away by default and narrow screens wrap cleanly.
- **v1.5.1（正式版）** — balance-flip UI and ratio aligned with the CSQAQ reference: columns item thumbnail / 平台售价 / Steam求购价 / 到手Steam余额 / 成交量 / 比例; net = round(Steam bid × 0.87, 3), ratio = buy price ÷ net (lower is better); item search, custom minimum volume, ratio ≤ / price filters, sorting and reset; low-resolution thumbnails; progressive full CSQAQ pagination (up to 120 pages, 1.1 s/page, 10-minute cache) fixing missing weapon cases; one-time token hint; direct CSQAQ / SteamDT token links and hardened token saves; the balance-flip module is available in the account drawer.

- **v1.5 asset desk** — card **Details** opens market-style quotes (24h / 7d / 30d change, 30d range & volume, highest buy order, listings, daily volume, SVG history); avatar-side **Account drawer** shows wallet/account stats, local sales ledger and fixed Steam history sync (correct buy/sell parsing and remote sold proceeds); favorites persist locally; **Floating / Fullscreen** modes adapt grid density; geometric accents and charts enrich the UI. **Check updates** now fetches GitHub metadata via the background service worker and downloads the new zip after confirmation. The old main-UI pause button is removed; the balance-flip reference module is reintroduced as a standalone drawer module (see docs/BALANCE_FLIP_MODULE.md).
- **Sort & sell** — sort items by default inventory order or price (high/low); sell one stack or multiple stacks through a compact confirmation dialog, submitted serially and stoppable anytime.
- **Bilingual UI** — switch English / 中文 inside the panel; dialogs, tooltips, logs and update notices are fully localized.
- **Update check** — reads the repository `version.json` first (Releases/Tags fallback) with clear stable / pre-release guidance.

## Quick start

1. Open `chrome://extensions` (Edge: `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select the `extension/` folder.
   - Firefox: `about:debugging` → **Load Temporary Add-on** → choose `manifest.json` (recent Firefox required for MV3 `world: MAIN`).
2. Open [Steam Community Market](https://steamcommunity.com/market/) and sign in, then click the square **S** button at the bottom-right.
3. Choose a game / real inventory category → the inventory loads automatically → confirm filters to fetch prices → check pricing → sell selected items or one stack.

> If the panel does not appear after the first load, refresh the Steam page.

## How it works

1. **Inventory** — opening the selected category's inventory page fetches all pages; unsellable / untradable items are hidden and counted.
2. **Prices** — for ≥8 pending stacks, SIM prefetches public bulk price feeds from Skinport, Market.CSGO and Waxpeer as soon as inventory loads (CS2, Dota 2, TF2, Rust where supported, matching the wallet currency), takes the lowest listing with an extreme-outlier guard, keeps the 5-minute cache in `storage.session` across service-worker restarts, and cools down a failed feed for 60 s. Items missing from every feed (e.g. niche cards or other apps) are priced precisely via Steam `orderbook` and then `priceoverview`; failures never become a fake "no market price".
3. **Pricing** — undercut 0 follows the lowest asking price; higher values go below it by that amount in the wallet's smallest currency unit.
4. **Listing** — the confirmation dialog shows totals and lets you fine-tune each row; confirmed listings are submitted one item at a time with randomized delays and can be stopped anytime.

## Tests

```bash
node extension/tests/engine_stress_test.js   # 74 engine stress / boundary cases
node extension/tests/simulation_test.js      # 11 real-scenario simulations
node extension/tests/api_feed_test.js        # 11 third-party price API integration / fault-tolerance cases
node extension/tests/balance_flip_test.js    # 11 balance-flip secret store / parser / merge cases
node extension/tests/balance_flip_bg_test.js # 8 balance-flip background message integration cases
python3 extension/tests/test_balance_flip_e2e.py    # balance-flip real browser E2E
python3 extension/tests/test_update_e2e.py   # update checker: metadata / fallbacks / stable & pre-release
# Full E2E suite (23 files): load the unpacked extension in Chromium with mocked Steam
```

See [`extension/README.md`](extension/README.md) for full features and parameters, [`docs/BALANCE_FLIP_MODULE.md`](docs/BALANCE_FLIP_MODULE.md) for the standalone balance-flip module spec/integration guide, [`OPTIMIZATION_REPORT.md`](OPTIMIZATION_REPORT.md) for engineering notes, and [`docs/PRIVACY.md`](docs/PRIVACY.md) for privacy.

## Safety & privacy

- No account credentials are stored or uploaded; the extension only reuses your existing Steam browser session.
- No backend, no proxy, no remote code, no API key; local caches expire after 5 minutes. Public price feeds receive only app id / currency (no cookies, account data, or item names).
- Selling is irreversible. Try one low-value item first, keep volume moderate, and be aware of Steam's terms and risk controls.

---

## 简体中文

# SIM — Steam 库存管理器

> 在 `steamcommunity.com` 页面内用紧凑面板抓底价、批量出售 Steam 库存。
> Steam 请求直接复用浏览器登录态 —— **无后端、无代理、无 API Key、无桌面程序**。

**Microsoft Edge 加载项安装：** [简体中文](https://microsoftedge.microsoft.com/addons/detail/lhpdegggfikmhhimiecllojedddpldbf?hl=zh-CN) · [English](https://microsoftedge.microsoft.com/addons/detail/lhpdegggfikmhhimiecllojedddpldbf?hl=en-US)

[English](#sim--steam-inventory-manager) · **简体中文**

> **v1.5.3 Beta —— 自定义显示货币单位与统一设置抽屉**：价格显示单位可选「钱包原币」、12 种预设货币（人民币 / 美元 / 欧元 / 英镑 / 港币 / 日元 / 卢布 / 韩元 / 新台币 / 新加坡元 / 澳元 / 加元，按实时参考汇率换算），或完全自定义单位符号与汇率（例如 `1 UAH = 7 积分`）；卡片、市场详情、定价与费用明细、确认弹窗、账号台账、倒余额列表全部按所选单位显示，并保留钱包原币小字对照（选择预设/自定义单位时小字回显钱包原币，实际挂牌与结算仍用 Steam 钱包币种）。全屏、界面语言、检查更新与价格显示单位统一收进一个「设置」抽屉，顶栏保留账号中心入口（新图标，紧邻 **⚙**）、**⚙** 与 **×**；「定价 / 费用详情」入口移入底部出售抽屉、位于绿色「出售选中」按钮上方。筛选抽屉按当前游戏动态生成：CS2 保留武器箱并可筛物品类型/稀有度，Dota 2 按类型/稀有度筛选，Steam 卡牌提供普通卡/闪卡；同时修复 UAH 历史价格三位小数被误判千分位导致 24h/30 日涨跌放大千倍的问题。
>
> **v1.5.2 Beta —— UI 精简优化**：主面板收窄至 500px，去掉装饰性几何元素与冗余说明；状态卡、快捷工具条、筛选抽屉、列表头、出售与定价面板、市场详情（仅保留 8 项核心指标）、账号抽屉与倒余额列表统一下调文字密度；卡片只保留缩略图、名称、价格与求购量，详情收为 `↗` 图标，日志默认折叠，时间戳缩短为 `MM-DD HH:mm`，并补充窄屏自动换行。
>
> **v1.5.1 正式版 —— 倒余额 CSQAQ 口径对齐 / 全量分页修复**：界面按 CSQAQ 倒余额页展示「物品缩略图 / 平台售价 / Steam求购价 / 到手Steam余额 / 成交量 / 比例」，到手余额按 `round(Steam求购价 × 0.87, 3)` 计算，比例 = 平台售价 ÷ 到手Steam余额（越低越划算）；支持物品搜索、自定义成交量、比例 ≤、平台价 ≤、排序与重置；CSQAQ 后台按 1.1 秒/页全量分页（首屏先出、最多 120 页、10 分钟缓存），修复武器箱等排名靠后物品被截断遗漏；Token/Key 未填写前提示“一次填写并保存即可长期使用”；并包含密钥保存修复、直达官方 Token 指南 / API 管理页、出售费用明细、市场详情、账号抽屉、收藏与浮窗/全屏模式。


---

### 界面一览

三个主要界面，点击图片可查看原图。

| 主面板 | 筛选与定价 | 确认上架 |
|:---:|:---:|:---:|
| <img src="docs/screenshots/panel_main.png" width="260" alt="SIM 主面板"> | <img src="docs/screenshots/panel_filter.png" width="260" alt="SIM 筛选与定价抽屉"> | <img src="docs/screenshots/panel_confirm.png" width="260" alt="SIM 确认上架弹窗"> |
| **账号与库存** —— 状态卡、钱包余额、真实库存分类选择、压价条、`×N` 堆叠卡片与实时最低价。 | **筛选与定价** —— 全部 / 仅收藏，并按当前游戏动态显示武器箱、物品类型、稀有度或普通卡/闪卡筛选；隐藏不可售或无底价物品，选择定价模式并预览、应用。 | **上架前核对** —— 买家共付与预计到手、逐行买家价与 ± 微调，取消或确认后串行上架。 |

**工具栏弹窗**：选择游戏分类并一键打开库存页，面板随后自动抓取库存与底价。

<img src="docs/screenshots/popup.png" width="170" alt="SIM 工具栏弹窗">

### 核心功能

- **真实库存分类** —— 只列出你实际拥有的分类；切换分类自动重抓库存与底价，并立即中断上一轮底价抓取
- **更快抓价** —— 大库存先并行拉取 **Skinport / Market.CSGO / Waxpeer** 公共批量价格表（多平台取最低价，缓存 5 分钟）；批量表没有的物品（含小众卡牌）逐件走 Steam `orderbook` → `priceoverview` 精准抓价（并发 6、间隔 150→70ms 自适应）；价格逐件实时刷新到卡片
- **多标签与后台** —— 可见标签页租约避免多个库存页同时抓价；MV3 后台静默刷新已记录库存，打开新的库存页直接复用缓存价
- **流程不阻塞** —— 底价未到 100% 时也可勾选、确认并上架已有底价的物品；确认出售会自动中止未完成抓价
- **价格不丢不旧** —— 底价实时写入 `sessionStorage`（5 分钟 TTL），未抓完自动短冷却续抓
- **灵活定价** —— 在最低价基础上压价、确认窗逐行改价与 ± 微调，或设置最低到手价；出售二级面板统一展示初始最低价、上架挂牌价、Steam 手续费、发行商费与卖家到手价
- **v1.5.3 Beta（显示货币单位与统一设置抽屉）** —— 国区用户转低价区后可用熟悉货币看价：支持钱包原币、12 种预设货币实时汇率换算、以及自定义单位符号 + 汇率；所有价格展示统一跟随所选单位并保留钱包原币对照，实际挂牌/结算仍使用钱包币种；顶栏精简为「⚙ 设置 + ×」，全屏/语言/检查更新/显示单位统一在设置抽屉；定价与费用详情入口并入底部出售抽屉。
- **v1.5.2 Beta（UI 精简优化）** —— 主面板更轻、更安静：减少装饰元素和重复说明，压缩状态卡/工具条/筛选抽屉/列表头，卡片仅留图片、名称、价格与求购量，详情改为 `↗` 图标，日志默认折叠；出售、定价、市场详情、账号与倒余额列表同步收紧排版，窄屏自动换行。
- **v1.5.1 正式版** —— 倒余额对齐 CSQAQ：平台售价、Steam求购价、到手Steam余额、成交量、比例（成本/余额，越低越划算），到手余额 = round(Steam求购价 × 0.87, 3)；物品搜索、自定义最小成交量、比例 ≤ / 平台价 ≤ 筛选、排序与重置；低分辨率物品缩略图；CSQAQ 后台全量分页抓取（最多 120 页、1.1 秒/页、10 分钟缓存）修复武器箱等物品遗漏；API 未填写前提示一次填写即可长期使用；CSQAQ / SteamDT 直达官方配置入口与更稳健的 Token 保存；账号抽屉完整接入倒余额模块。

- **v1.5 资产中控台** —— 卡片「详情」查看 Steam 市场行情（24h/7日/30日涨跌、30日区间与成交量、最高求购价、挂单/成交量、SVG 走势）；头像旁抽屉查看账号、成交台账与修复后的 Steam 历史同步；检查更新改由后台请求并支持确认后下载更新包；支持收藏、浮窗/全屏切换与更丰富的几何图形 UI；移除主界面过时的暂停按钮；倒余额参考作为独立抽屉模块接入（详见 docs/BALANCE_FLIP_MODULE.md）
- **排序与上架** —— 待售物品支持默认入库 / 价格从高到低 / 从低到高排序；单种或多选上架均在确认窗核对后逐件串行提交，可随时停止
- **完整双语** —— 面板内切换 English / 中文，弹窗、提示、日志与更新通知均已本地化
- **检查更新** —— 优先读取仓库 `version.json`（失败回退 Releases / Tags），正式版与预发行版分别明确提示

### 快速开始

1. 打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启「开发者模式」，点「加载已解压的扩展程序」并选择 `extension/` 目录
   - Firefox：`about:debugging` →「临时载入附加组件」→ 选择 `manifest.json`（MV3 `world: MAIN` 需较新版本）
2. 打开 [Steam 社区市场](https://steamcommunity.com/market/) 并登录，点击右下角方形 **S** 按钮打开面板
3. 选择游戏 / 真实库存分类 → 自动抓取库存 → 确认筛选并抓取底价 → 检查定价 → 出售选中物品或单个堆叠

> 首次加载后若面板未出现，刷新 Steam 页面即可。

### 使用流程

1. **库存** —— 打开所选分类的库存页自动分页抓取；不可售 / 不可交易物品自动隐藏并按原因统计
2. **底价** —— 同一分类 ≥8 种待抓物品会并行请求 Skinport / Market.CSGO / Waxpeer 公共批量底价（按钱包币种，多平台取最低价）；没有任何平台收录的物品（如小众卡牌）逐件用 Steam `orderbook`、再 `priceoverview` 精准抓价；失败绝不误判为「无市场价」
3. **定价** —— 压价 0 跟随市场最低价；更高压价按钱包最小货币单位降低买家挂牌价
4. **上架** —— 确认窗展示汇总并支持逐行微调；确认后逐件串行提交并随机间隔，可随时停止

### 测试

```bash
node extension/tests/engine_stress_test.js   # 74 项引擎压力 / 边界测试
node extension/tests/simulation_test.js      # 11 个真实场景模拟
node extension/tests/api_feed_test.js        # 11 项第三方价格 API 集成 / 故障容错测试
python3 extension/tests/test_update_e2e.py   # 检查更新：元数据 / 回退 / 正式版与预发行提示
# 完整 E2E 共 22 个文件：真实 Chromium 加载扩展 + mock Steam（含 UAH 钱包专项）
```

完整功能与参数见 [`extension/README.md`](extension/README.md)，工程优化记录见 [`OPTIMIZATION_REPORT.md`](OPTIMIZATION_REPORT.md)，隐私说明见 [`docs/PRIVACY.md`](docs/PRIVACY.md)。

### 安全与隐私

- 不保存或上传账号密码，仅复用浏览器已有 Steam 登录态
- 无后端、无代理、无远程代码、无 API Key；本地价格缓存 5 分钟过期；公共价格源仅收到 appid / 币种，不发送 Cookie、账号信息或物品名
- 出售不可逆：建议先用 1 件低价物品走通流程并控制频率，注意 Steam 条款与风控