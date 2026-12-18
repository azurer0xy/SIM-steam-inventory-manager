# Privacy Policy — SIM (Steam Inventory Manager)

Last updated: 2026-12-17

## 摘要（中文）

SIM 是一个开源浏览器扩展，只在 `steamcommunity.com` 页面内运行。**不收集、不存储、不传输任何个人信息**；没有账号体系、没有遥测、没有统计分析、没有广告、没有第三方服务、没有远程代码。页面内价格缓存仅存于浏览器 `sessionStorage`（含时间戳、5 分钟过期），关闭标签页即清除。所有市场请求都是 Steam 同源请求，复用浏览器已有的 Steam 登录态；扩展不读取、不导出、不上传 Cookie 或会话令牌。所有上架操作都需要你手动点击并在浏览器确认对话框中确认。

## Data collection and use

SIM does **not** collect, read, store, or transmit personal information of any kind. There is no account system, no telemetry, no analytics, no crash reporting, no advertising, and no communication with any server other than `steamcommunity.com` itself.

## How the extension works

- A content script (`engine.js` and `panel.js`, Manifest V3, `world: "MAIN"`) is injected only into `steamcommunity.com` pages. It adds a floating button and an optional in-page panel using a Shadow DOM.
- All network requests are same-origin `fetch` calls from that page to Steam endpoints: `/inventory/...` (inventory), `/market/orderbook/` and `/market/priceoverview/` (current listing prices), and `/market/sellitem/` (listing an item for sale). They use the browser's existing Steam session, so no API key, token, or credential is configured or stored by the extension.
- The extension never reads, copies, or exports cookies, session IDs, or authentication tokens to any destination other than the same Steam origin in the course of those requests.

## Local storage

The only data written locally is a price cache in `sessionStorage` under `__sbs_price_cache__`. Each entry contains an item key, the lowest listing price, the highest buy order and a timestamp. Prices expire after 5 minutes and are re-fetched so listings are never based on stale data; old entries without a timestamp are treated as expired. Entries contain no personal information, are scoped to the current tab, and are removed when the tab is closed.

## Permissions

The only declared permission is `host_permissions: ["*://steamcommunity.com/*"]`, needed to inject the panel and call Steam's same-origin endpoints. No other origins, tabs, history, downloads, or device capabilities are accessed.

## Remote code

The extension is Manifest V3 and contains no remotely hosted code. Every script file ships inside the extension package; no code is fetched or evaluated at runtime from a remote source.

## User control

No item is listed automatically. Every batch or single-item sale requires an explicit click on a SIM button followed by confirmation in a browser dialog; a Stop button aborts an in-progress operation. Listing requests are sent serially with a safety delay between items. SIM does not bypass Steam market restrictions, trade holds, cooldowns, or any Steam access control; a Steam account with Community Market access is required.

## Disclosure and third parties

No data is sold, shared, or disclosed to third parties. The extension is open source and its full source can be audited at https://github.com/azurer0xy/SIM-steam-inventory-manager.

## Contact

Questions or requests: open an issue at https://github.com/azurer0xy/SIM-steam-inventory-manager/issues.
