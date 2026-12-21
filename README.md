# SIM — Steam Inventory Manager

> Price and bulk-sell your Steam inventory from a compact panel inside `steamcommunity.com`.
> Steam requests reuse your browser login — **no backend, no proxy, no API key, no desktop app**.
>
> **中文简介：** 在 Steam 社区市场页面内抓取库存底价、批量出售库存的浏览器扩展；真实库存分类、后台静默抓价、费用明细与市场行情详情、本地成交台账与收藏，完整中英双语，无后端、无 API Key。

**Install from Microsoft Edge Add-ons:** [English](https://microsoftedge.microsoft.com/addons/detail/lhpdegggfikmhhimiecllojedddpldbf?hl=en-US) · [简体中文](https://microsoftedge.microsoft.com/addons/detail/lhpdegggfikmhhimiecllojedddpldbf?hl=zh-CN)

![version](https://img.shields.io/badge/version-1.5.4--beta-orange)
![platform](https://img.shields.io/badge/platform-Chrome%20%7C%20Edge%20%7C%20Firefox-7289da)
![manifest](https://img.shields.io/badge/manifest-V3-orange)

**English** · [简体中文](#简体中文)

> **v1.5.4 Beta — CSQAQ-aligned balance flip** — align columns and ratio with CSQAQ (Steam bid → net balance, ratio = buy price ÷ net balance, lower is better), fetch all CSQAQ pages progressively in the background (fixes missing weapon cases and other truncated items), and show a persistent-key hint before API tokens are filled.
> **v1.5.3 Beta — Balance-flip filters** — add item search, ratio floor, max buy price, custom minimum volume, sort options (ratio / volume / buy price / net), and one-click reset to the balance-flip filter bar.
>
> **v1.5.2 Beta — Balance-flip fixes** — CSQAQ / SteamDT links now open the official token guide / API settings directly; token saves are serialized, bounded by storage timeouts, and succeed locally even when Chrome sync is unavailable, with explicit error reporting if local storage really fails.
>
> **v1.5.1 Beta — Steam asset control desk (balance-flip complete)** — sell secondary panel with initial price / Steam fee / publisher fee / net breakdown, market-detail modal (24h / 7d / 30d change, 30d range & volume, highest buy order, active listings, daily volume, SVG chart), account drawer (account stats, local sales ledger + fixed Steam history sync), favorites, floating/fullscreen modes, geometric UI accents, background update download, removal of the obsolete main pause button, and a standalone balance-flip reference module (public providers work keyless; optional CSQAQ / SteamDT token stored once locally + synced, see docs/BALANCE_FLIP_MODULE.md).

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
- **v1.5.4 Beta** — align balance-flip UI and ratio with the CSQAQ reference: columns item thumbnail / 平台售价 / Steam求购价 / 到手Steam余额 / 成交量 / 比例; use round(Steam highest buy-order price × 0.87, 3) for net balance; ratio = buy price ÷ net balance (lower is better), filter ratio ≤ X; progressive full CSQAQ pagination (up to 120 pages, 1.1s/page, first page shown first, background polling) fixes missing weapon cases and other truncated items; add a hint before tokens are configured that one-time save persists across restarts/updates.
- **v1.5.3 Beta** — balance-flip filter bar: item keyword search, custom min volume (any number), min ratio %, max buy price (wallet currency), sorting by ratio / volume / buy price / net, row volume display, and reset.
- **v1.5.2 Beta** — balance-flip token save fix & direct API entry links: CSQAQ opens the official ApiToken/IP-binding guide (plus sign-in link), SteamDT opens `/my/setting?type=api`; `storage.sync` hangs/failures no longer block or time out local saves (bounded sync mirror, serialized writes, explicit local failure reporting).
- **v1.5.1 Beta** — balance-flip reference module is fully integrated in the account drawer: three-layer quotes (CSQAQ market-wide, optional SteamDT for inventory CS2 items, keyless Skinport / Market.CSGO / Waxpeer), BUFF / UU / C5 platform and minimum-volume filters, CNY → wallet-currency conversion (including UAH), versioned per-field-timestamp token storage (`chrome.storage.local` + `storage.sync` mirror) with one-time migration, explicit clear, plaintext backup/restore, CSQAQ pagination/rate-limit/cache, concurrent-refresh deduplication, fully localized English/Chinese UI, and regression tests + real-browser E2E.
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

> **v1.5.4 Beta —— 倒余额 CSQAQ 口径对齐 / 全量分页修复**：界面按 CSQAQ 倒余额页展示「物品缩略图 / 平台售价 / Steam求购价 / 到手Steam余额 / 成交量 / 比例」，到手余额按 `round(Steam求购价 × 0.87, 3)` 计算，比例改为「平台售价 ÷ 到手Steam余额」（越低越划算），筛选改为「比例 ≤」；CSQAQ 后台按 1.1 秒/页全量分页（首屏先出、最多 120 页、10 分钟缓存），修复武器箱等排名靠后物品被截断遗漏；Token/Key 未填写前显示“一次填写并保存即可长期使用”提示。

> **v1.5.3 Beta —— 倒余额筛选增强版**：筛选栏新增物品搜索、自定义成交量、比例下限、平台价上限、排序（比例 / 成交量 / 平台价 / 到手）与一键重置；列表每次显示成交量。
>
> **v1.5.2 Beta —— 倒余额修复版**：CSQAQ / SteamDT 入口改为直达官方 Token 指南 / API 管理页；修复填完 Key 保存提示“浏览器存储不可写”的问题——同步存储镜像改为有超时保护且不阻塞本地保存，密钥读改写串行化，本地确实失败时显式报错。
>
> **v1.5.1 Beta —— Steam 资产中控台 · 倒余额模块完整版**：出售二级面板（初始价 / Steam 手续费 / 发行商费 / 到手价明细）、物品市场详情（24h/7日/30日涨跌、30日区间与成交量、最高求购价、挂单数、日成交量、SVG 走势）、头像旁账号抽屉（账号数据、本地成交台账 + 修复后的 Steam 历史同步）、收藏、浮窗/全屏模式与几何图形 UI；检查更新改走后台并支持确认后下载更新包；移除已无意义的主界面暂停按钮；倒余额参考以独立模块重新接入账号抽屉（公共平台免 Key，可选 CSQAQ / SteamDT Token 一次填写、本地 + 同步保存，详见 docs/BALANCE_FLIP_MODULE.md）。

---

### 界面一览

三个主要界面，点击图片可查看原图。

| 主面板 | 筛选与定价 | 确认上架 |
|:---:|:---:|:---:|
| <img src="docs/screenshots/panel_main.png" width="260" alt="SIM 主面板"> | <img src="docs/screenshots/panel_filter.png" width="260" alt="SIM 筛选与定价抽屉"> | <img src="docs/screenshots/panel_confirm.png" width="260" alt="SIM 确认上架弹窗"> |
| **账号与库存** —— 状态卡、钱包余额、真实库存分类选择、压价条、`×N` 堆叠卡片与实时最低价。 | **筛选与定价** —— 全部 / 仅武器箱 / 排除武器箱，隐藏不可售或无底价物品，选择定价模式并预览、应用。 | **上架前核对** —— 买家共付与预计到手、逐行买家价与 ± 微调，取消或确认后串行上架。 |

**工具栏弹窗**：选择游戏分类并一键打开库存页，面板随后自动抓取库存与底价。

<img src="docs/screenshots/popup.png" width="170" alt="SIM 工具栏弹窗">

### 核心功能

- **真实库存分类** —— 只列出你实际拥有的分类；切换分类自动重抓库存与底价，并立即中断上一轮底价抓取
- **更快抓价** —— 大库存先并行拉取 **Skinport / Market.CSGO / Waxpeer** 公共批量价格表（多平台取最低价，缓存 5 分钟）；批量表没有的物品（含小众卡牌）逐件走 Steam `orderbook` → `priceoverview` 精准抓价（并发 6、间隔 150→70ms 自适应）；价格逐件实时刷新到卡片
- **多标签与后台** —— 可见标签页租约避免多个库存页同时抓价；MV3 后台静默刷新已记录库存，打开新的库存页直接复用缓存价
- **流程不阻塞** —— 底价未到 100% 时也可勾选、确认并上架已有底价的物品；确认出售会自动中止未完成抓价
- **价格不丢不旧** —— 底价实时写入 `sessionStorage`（5 分钟 TTL），未抓完自动短冷却续抓
- **灵活定价** —— 在最低价基础上压价、确认窗逐行改价与 ± 微调，或设置最低到手价；出售二级面板统一展示初始最低价、上架挂牌价、Steam 手续费、发行商费与卖家到手价
- **v1.5.4 Beta** —— 倒余额对齐 CSQAQ：平台售价、Steam求购价、到手Steam余额、成交量、比例（成本/余额，越低越划算）；CSQAQ 全量后台分页抓取修复武器箱等物品遗漏；API 未填写前提示一次填写即可长期使用。
- **v1.5.3 Beta** —— 倒余额筛选栏升级：物品搜索、自定义最小成交量（任意数值）、比例 ≥ X%、平台价 ≤ X（当前钱包币种）、按比例/成交量/平台价/到手排序、重置；行内显示成交量。
- **v1.5.2 Beta** —— 倒余额修复：CSQAQ 直达官方令牌/绑定 IP 指南并保留登录入口，SteamDT 直达 API 管理页；修复保存 Key 时同步存储异常导致超时报“浏览器存储不可写”的问题，保存仅依赖本地写入成功，sync 仅作带超时的镜像，并修复并发读改写覆盖与失败误报成功。
- **v1.5.1 Beta** —— 账号抽屉完整接入倒余额（挂刀）参考模块：CSQAQ 全市场行情（分页 / 限速 / 10 分钟缓存）+ 可选 SteamDT + 公共免 Key 平台三路报价合并，支持 BUFF / UU / C5 / Skinport / Market.CSGO / Waxpeer 与成交量筛选，CNY 汇率换算钱包币种（含 UAH）；Token 版本化本地 + 同步存储、旧配置一次性迁移、清除不被旧值复活、备份/恢复，并发刷新去重；补全英文界面并新增单元测试与真实浏览器 E2E。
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