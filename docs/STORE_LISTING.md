# Microsoft Edge Add-ons 提交信息速查（SIM v1.0.7）

依据：<https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension>  
入口：<https://partner.microsoft.com/dashboard/microsoftedge/public/login?ref=dd>  
（免费注册；支持用 GitHub 账号登录 Partner Center，认证最多 7 个工作日）

提交包：`steam-batch-seller-v1.0.7.zip`（zip 根目录直接是 `manifest.json`、脚本与 `icons/`，**不要**外面再套一层文件夹）。

---

## Step 0 注册发布者账号（Partner Center）

入口：<https://partner.microsoft.com/dashboard/microsoftedge/public/login?ref=dd>

1. 选「用 GitHub 账号登录」→ 授权 `azurer0xy`（已有 GitHub 登录态）。
2. 进入 Edge 仪表板后，若提示注册加入 Microsoft Edge program：点 **Enroll now / Register**，免费发布者账号。
3. 地区：`Hong Kong SAR`（中国香港）；账号类型：`Individual / 个人开发者`。
4. 发布者信息（用户 2026-12-17 提供，确认）：

| 字段                                      | 填写值                    |
| --------------------------------------- | ---------------------- |
| Publisher display name                  | `Azurer0xy`            |
| Developer name / 联系人                    | `洛琪希`                  |
| Address / City / Province / Postal code | 按实际情况填写（用户指示「编一个」即可通过） |
| Phone                                   | `+86 17770562451`      |
| Email                                   | `azurer0xy@icloud.com` |

> 若 `enrollnow` 页面空白：换 Edge InPrivate / Chrome Incognito，或清缓存后重试；表单是异步渲染，等字段出现后再填。

## Step 1~3 创建扩展并上传包

1. Partner Center 左上角 **Home** → Workspaces 区点 **Edge** 卡 → **Overview** → **Create new extension**。
2. 到 **Upload package (.zip file)** 页，拖入或浏览选 `steam-batch-seller-v1.0.7.zip`。
3. 等待验证；有错误先修复再重传。左侧 **Extension overview** 核对信息、**Packages** 返回上传页。
4. 点 **Continue** → 进入 **Availability**。
5. manifest 字段自动带入且只读：`name` → Extension name；`description` → Description 起始文案 / Short description。要改需改 manifest 重新打包上传。

## Step 4 Availability

- Visibility: `Public`
- Markets: 默认全部市场

## Step 5 Properties

- Category: `Shopping`（如无该分类则选 `Productivity`）
- Website: <https://github.com/azurer0xy/SIM-steam-inventory-manager>
- Support contact: <https://github.com/azurer0xy/SIM-steam-inventory-manager/issues>
- Mature content: 不勾选

## Step 6 Privacy

**Single Purpose Description**

> To let a Steam user list multiple items from their own Steam Community Market inventory for sale in one controlled batch, using current market prices, inside the steamcommunity.com page, with optional public bulk price feeds and no backend or account.

**Permission justification**

> `*://steamcommunity.com/*` injects the panel, relays messages, and calls Steam endpoints (/inventory, /market/orderbook, /market/priceoverview, /market/sellitem) using the browser's existing session. `https://api.skinport.com/*`, `https://market.csgo.com/*`, and `https://api.waxpeer.com/*` allow the background worker to fetch public bulk price lists (requests contain only app id / game slug and currency, never cookies or item names). `storage` keeps the local background price cache and settings in chrome.storage.local; `alarms` periodically refreshes cached lowest prices. No other origins, tabs, history, downloads or device capabilities are accessed.

**Are you using remote code?**

> No, I am not using remote code. (Manifest V3; all JS ships inside the package.)

**Data usage**

> 不勾选任何「collect user data」类型；勾选"I certify…"的合规声明（不收集/不传输/不外发任何个人数据，符合 limited-use）。

**Privacy Policy URL**

> <https://github.com/azurer0xy/SIM-steam-inventory-manager/blob/main/docs/PRIVACY.md>

## Step 7 Store listings（en-US / zh-CN；Description 至少 250 字符）

**中文可选的前提**：`manifest.json` 用 `__MSG_extensionName__` / `__MSG_extensionDescription__` + `default_locale: "en"`，包内带 `_locales/en/messages.json` 与 `_locales/zh_CN/messages.json`。v1.0.7 已改造完成 → Partner Center 的 Add a language 下拉会出现 `Chinese (Simplified) / zh-CN`；若只看到英文，说明上传的是旧包（v1.0.6 或无 `_locales` 的包），重新上传 v1.0.7 即可。

- zh-CN 行的 Extension name 与 Short description 由 `_locales/zh_CN/messages.json` 自动带入（只读）；改文案需改 messages.json 并重新打包上传。
- zh-CN 行 Description 用下方「中文版 Description」；Logo / 截图可在 en-US 行用 **Duplicate this logo / screenshots for all languages** 复制。

**Description（英文，复制到 Description 框）**

```
SIM - Steam Inventory Manager is a lightweight, open-source browser extension that helps you list many Steam Community Market items in a few clicks, right from your own inventory page.

Instead of a separate backend or bridge application, SIM injects a compact in-page panel into steamcommunity.com. Steam requests are same-origin fetches from the page, so your existing Steam session is used - no API keys, no tokens, no credentials to configure. Public bulk price lists are optional anonymous GETs with credentials omitted (app id / game slug and currency only).

What it does:
- Load and group your inventory by item name, with stack counts, thumbnails, category filters (cases only / exclude cases / all), wallet balance and login status.
- Fetch current lowest listing prices via Steam's orderbook endpoint with a priceoverview fallback. Identical items share one request, prices have a 5-minute TTL so you never sell on stale data, and rate limits are handled with adaptive throttling and automatic resume rounds.
- Price with a market-following offset or a fixed price, preview the computed listing prices, and choose exactly how many of each stack to sell.
- Select multiple cards and list them in one batch, or sell a single stack from its card. Listings are submitted serially with a safety delay between items; a confirmation dialog and a Stop button keep you in control.
- Progressive rendering: prices light up card by card as they arrive, with a progress counter and a plain-text log.

SIM only activates on steamcommunity.com. It contains no remote code, no analytics, no telemetry and no advertising. Page prices are cached locally in sessionStorage for at most five minutes; an optional background worker keeps a local chrome.storage.local cache of item names and lowest prices for the most recently loaded category so prices can appear instantly next time. Everything stays on your device. See the privacy policy for full details.

Source code and issue tracker: https://github.com/azurer0xy/SIM-steam-inventory-manager

Note: listing items on the Steam Community Market requires a Steam account with Community Market access enabled. SIM does not bypass any Steam restriction, trade hold or cooldown, and never lists an item without your click and confirmation.
```

**Description（中文，可选添加 zh-CN 语言时使用）**

```
SIM（Steam Inventory Manager）是一个轻量、开源的浏览器扩展，帮助你在自己的 Steam 库存页里一次性批量上架多件社区市场物品。

SIM 不需要后端或桥接程序：面板直接注入 steamcommunity.com 页面，Steam 请求都是页面同源 fetch，自动复用浏览器已有的 Steam 登录态——无需配置 API Key、令牌或账号密码。公共批量价格表只发送 appid/游戏标识与币种，不带 Cookie 或物品名。

主要功能：
- 抓取并同名归并库存，显示堆叠数量、缩略图、钱包余额、登录状态，支持「仅武器箱 / 排除武器箱 / 全部」分类筛选。
- 通过 Steam orderbook 接口抓取当前最低挂单价（priceoverview 兜底）。同名物品共享一次请求；价格缓存带 5 分钟 TTL，过期自动重抓，避免用旧价上架；遇到限流会自适应降速并自动冷却续抓剩余物品。
- 支持「跟随市场最低价」偏移定价或固定价定价，可预览计算结果，并为每种堆叠单独选择出售数量。
- 多选卡片一键批量出售，或从卡片单独出售某一种；上架请求逐件串行发送、每件有安全间隔，浏览器确认对话框与「停止」按钮随时可控。
- 渐进渲染：价格逐件到手就实时点亮卡片，按钮显示进度，日志逐行播报结果。

SIM 仅在 steamcommunity.com 生效，不含远程代码、统计、遥测或广告。页面价格缓存存在 sessionStorage 中，最长 5 分钟；可选后台会把你最近加载分类的物品名与最低价缓存在本地 chrome.storage.local，方便下次打开时快速出价，数据不会离开本机。

源码与问题反馈：https://github.com/azurer0xy/SIM-steam-inventory-manager
注意：上架需要已开通社区市场权限的 Steam 账号；SIM 不会绕过任何 Steam 限制、交易暂挂或冷却，所有出售都需你点击并确认。
```

**Extension logo**：`docs/store-assets/store-logo-300.png`（300x300，1:1）  
**Screenshots（可选，1280x800）**：`docs/store-assets/screenshot-*.png`  
**Search terms**（≤7 条，每条 ≤30 字符）

```
steam inventory
steam market

bulk listing
market price
cs2
trading
```

## Step 8 Notes for certification（复制到 Notes for certification）

```
Thank you for reviewing SIM - Steam Inventory Manager (v1.0.7, Manifest V3, open source).

How to test (a Steam account with Community Market access is required; we cannot supply test credentials because the extension uses the tester's own Steam session):
1. Sign in to https://steamcommunity.com in Microsoft Edge.
2. Open https://steamcommunity.com/my/inventory (or /my/inventory/#730_2 for CS2). A round SIM button appears at the bottom right; click it to open the in-page panel.
3. Click "Load Inventory" (抓库存) to load and group items; verify cards, stack counts, wallet balance and category filter.
4. Click "Fetch Prices" (抓底价) to read current lowest listing prices. Progress is shown on the button and prices light up card by card. Steam may rate-limit; the extension throttles and automatically resumes remaining items.
5. Choose a pricing mode and quantity, then use a card's "Sell This Stack" (出售本种) button or multi-select cards and "Sell Selected" (一键出售选中). A browser confirmation dialog appears before any listing request; click OK to actually submit. "Stop" aborts the batch.
6. The log shows per-item results and a final success/failure/skipped summary.

Scope and safety notes:
- The extension activates only on steamcommunity.com; Steam requests use the browser's existing session. Public price feeds receive only app id / currency (no API keys, tokens, credentials, cookies, item names or personal data are sent).
- There is no remotely hosted code: all JS is inside the package (Manifest V3). No analytics, telemetry or advertising.
- Page prices are cached locally in sessionStorage with a 5-minute TTL (cleared when the tab closes). The optional background service worker stores the latest loaded item names, wallet currency and lowest prices in chrome.storage.local so prices can appear instantly; it pauses during manual fetches, on login expiry and after rate limits. Nothing leaves the local device.
- Nothing is listed automatically: every sale needs an explicit click plus confirmation. Listing requests are serial with a safety delay. The extension does not bypass Steam market restrictions, trade holds or cooldowns.
- Source, changelog, privacy policy and issue tracker: https://github.com/azurer0xy/SIM-steam-inventory-manager ; https://github.com/azurer0xy/SIM-steam-inventory-manager/blob/main/docs/PRIVACY.md
- Verified with 74 engine stress tests, 11 simulation scenarios, real-browser e2e suites, and real listings on a live Steam account.
```
