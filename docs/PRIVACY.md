# Privacy Policy — SIM (Steam Inventory Manager)

Last updated: 2026-12-19

## 摘要（中文）

SIM 是一个开源浏览器扩展，只在 `steamcommunity.com` 范围内运行。**不收集、不存储、不传输任何个人信息给第三方**；没有账号体系、没有遥测、没有统计分析、没有广告、没有第三方服务、没有远程代码。页面内价格缓存存于浏览器 `sessionStorage`（含时间戳、5 分钟过期），关闭标签页即清除；可选的 MV3 后台 Service Worker 会把你最近一次加载的物品清单（appid、物品名）、钱包币种与底价缓存存于浏览器本地 `chrome.storage.local`，仅用于下次打开面板时提前给出底价，数据不会离开本机浏览器。所有市场请求都发往 `steamcommunity.com` 的 Steam 端点，复用浏览器已有的 Steam 登录态；扩展不读取、不导出、不上传 Cookie 或会话令牌。所有上架操作都需要你手动点击并在浏览器确认对话框中确认。

## Data collection and use

SIM does **not** collect, read, store, or transmit personal information to any third party. There is no account system, no telemetry, no analytics, no crash reporting, no advertising, and no communication with any server other than `steamcommunity.com` itself.

## How the extension works

- Content scripts (`engine.js` and `panel.js`, Manifest V3, `world: "MAIN"`) are injected only into `steamcommunity.com` inventory pages. They add a floating button and an optional in-page panel using a Shadow DOM. A small isolated relay (`bridge.js`) forwards explicitly typed messages between the page and the background worker; it does not read or forward cookies.
- An optional Manifest V3 background service worker (`background.js`, using `price-search-batch.js`) periodically queries Steam's `/market/orderbook/` endpoint only for items in the most recently loaded inventory category and stores the resulting lowest prices locally. It pauses automatically while the in-page panel is fetching prices, on login expiry, and after HTTP 429 rate limits. It uses the browser's existing Steam session, so no API key, token, or credential is configured or stored by the extension.
- All network requests are Steam endpoint requests: `/inventory/...` (inventory), `/market/orderbook/` and `/market/priceoverview/` (current listing prices), and `/market/sellitem/` (listing an item for sale). They rely on the browser's existing Steam session.
- The extension never reads, copies, or exports cookies, session IDs, or authentication tokens to any destination other than Steam in the course of those requests.

## Local storage

- `sessionStorage` (`__sbs_price_cache__`): page price cache containing an item key, lowest listing price, highest buy order and timestamp. Prices expire after 5 minutes and are re-fetched so listings are never based on stale data; old entries without a timestamp are treated as expired. Scoped to the current tab and removed when the tab is closed.
- `chrome.storage.local` (background price cache): `sim_bg_inventory` (appid + item name of the latest loaded category, max 3,000 entries), `sim_bg_wallet` (currency code / price unit only), `sim_bg_prices` (`appid|name` → lowest price, timestamp, TTL), `sim_bg_cfg`, `sim_bg_state` (scheduler and rate-limit timestamps) and `sim_bg_notify` (notification de-duplication timestamps). No Steam credentials, cookies, trade URLs or personal identifiers are stored. Everything stays on the local device and can be removed by uninstalling the extension or clearing extension storage.

## Permissions

- `host_permissions: ["*://steamcommunity.com/*"]` — inject the panel, relay messages, and call Steam endpoints from the page and background worker.
- `storage` — keep the local background price cache and settings in `chrome.storage.local`.
- `alarms` — wake the background service worker periodically to refresh cached prices.
- No other origins, tabs, history, downloads, or device capabilities are accessed.

## Remote code

The extension is Manifest V3 and contains no remotely hosted code. Every script file ships inside the extension package; no code is fetched or evaluated at runtime from a remote source.

## User control

No item is listed automatically. Every batch or single-item sale requires an explicit click on a SIM button followed by confirmation in a browser dialog; a Stop button aborts an in-progress operation. Listing requests are sent serially with a safety delay between items. SIM does not bypass Steam market restrictions, trade holds, cooldowns, or any Steam access control; a Steam account with Community Market access is required.

## Disclosure and third parties

No data is sold, shared, or disclosed to third parties. The extension is open source and its full source can be audited at https://github.com/azurer0xy/SIM-steam-inventory-manager.

## Contact

Questions or requests: open an issue at https://github.com/azurer0xy/SIM-steam-inventory-manager/issues.
