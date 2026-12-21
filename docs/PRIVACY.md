# Privacy Policy — SIM (Steam Inventory Manager)

Last updated: 2026-12-21

## 摘要（中文）

SIM 是一个开源浏览器扩展，只在 `steamcommunity.com` 范围内运行。**不收集、不存储、不传输任何个人信息给第三方**；没有账号体系、没有遥测、没有统计分析、没有广告、没有远程代码。为加速底价抓取，扩展会向 Skinport、Market.CSGO、Waxpeer 的公开价格列表接口发送只含 appid 与币种的匿名只读请求（不带 Cookie、账号信息或物品名），匹配在本地完成。倒余额（挂刀）参考模块默认只使用上述公共平台数据；只有你主动在账号抽屉的「倒余额」页填写并保存 CSQAQ ApiToken 或 SteamDT Key 时，扩展才会把对应的令牌放在请求头发送给相应平台，以获取挂刀/第三方平台报价，并通过 `open.er-api.com` 获取 CNY 汇率。这些令牌保存在浏览器扩展存储 `chrome.storage.local` 的版本化记录 `sim_secret_cfg_v1`，并镜像一份到 `chrome.storage.sync`（随浏览器账号同步）；页面脚本拿不到已保存的明文令牌，只有你显式点击「备份 Token」时才显示明文备份 JSON，可随时在抽屉中清除，不填写则不会发起任何对应平台请求。页面内价格缓存存于浏览器 `sessionStorage`（含时间戳、5 分钟过期），关闭标签页即清除；可选的 MV3 后台 Service Worker 会把你最近一次加载的物品清单（appid、物品名）、钱包币种与底价缓存存于浏览器本地 `chrome.storage.local`，仅用于下次打开面板时提前给出底价，数据不会离开本机浏览器。Steam 市场请求发往 `steamcommunity.com` 的 Steam 端点并复用浏览器已有的 Steam 登录态；扩展不读取、不导出、不上传 Cookie 或会话令牌。所有上架操作都需要你手动点击并在浏览器确认对话框中确认。

## Data collection and use

SIM does **not** collect, sell, or share personal information to any third party. There is no account system, no telemetry, no analytics, no crash reporting, and no advertising. Besides `steamcommunity.com`, the extension may send anonymous read-only requests containing only an app id and currency to public price-list endpoints (`api.skinport.com`, `market.csgo.com`, `api.waxpeer.com`). These requests use `credentials: omit`: no cookies, account data, or item names are sent.

The optional balance-flip reference module can use user-provided API credentials. These credentials are stored only in extension storage on the user's device (and mirrored to the browser's extension sync area), are sent only to the matching platform's API in request headers over HTTPS, and are never included in URLs, logs, analytics, or messages to any other destination.

## How the extension works

- Content scripts (`engine.js` and `panel.js`, Manifest V3, `world: "MAIN"`) are injected only into `steamcommunity.com` pages. They add a floating button and an optional in-page panel using a Shadow DOM. A small isolated relay (`bridge.js`) forwards explicitly typed messages between the page and the background worker; it does not read or forward cookies.
- An optional Manifest V3 background service worker (`background.js`) periodically queries Steam's `/market/orderbook/` endpoint only for items in the most recently loaded inventory category and stores the resulting lowest prices locally. It pauses automatically while the in-page panel is fetching prices, on login expiry, and after HTTP 429 rate limits. It uses the browser's existing Steam session, so no Steam API key, token, or credential is configured or stored by the extension.
- Steam endpoints used: `/inventory/...` (inventory), `/market/orderbook/` and `/market/priceoverview/` (precise per-item prices, also used as fallback for items absent from public feeds such as niche cards), `/market/pricehistory/` and market listing/history pages (market details and sales history), and `/market/sellitem/` (listing an item for sale). They rely on the browser's existing Steam session.
- Public bulk price feeds: `https://api.skinport.com/v1/items` (app id + currency), `https://market.csgo.com/api/v2/prices/{currency}.json`, and `https://api.waxpeer.com/v1/prices?game=...` (game slug). Responses are matched locally against the inventory and cached in memory for 5 minutes; no inventory, cookie, token, or account identifier is sent.
- Balance-flip optional feeds (only when the user saves the corresponding credential): `https://api.csqaq.com/api/v1/info/exchange_detail` (CSQAQ: `ApiToken` header, market-wide BUFF / YouPin quotes; results cached in memory for 10 minutes, at most 1 request per second, up to 4 pages) and `https://open.steamdt.com/open/cs2/v1/price/batch` (SteamDT: `Authorization: Bearer` header, CS2 market_hash_names from the current inventory). `https://open.er-api.com/v6/latest/CNY` is used to convert CNY reference prices to the wallet currency.
- Update checks query `raw.githubusercontent.com` / `api.github.com` and downloads of a new version package come from `github.com` / `objects.githubusercontent.com`; these requests contain no user credentials or inventory data.
- The extension never reads, copies, or exports Steam cookies, session IDs, or authentication tokens to any destination other than Steam in the course of those requests. User-provided third-party API tokens are used only for their matching platform requests described above.

## Local storage

- `sessionStorage` (`__sbs_price_cache__`): page price cache containing an item key, lowest listing price, highest buy order and timestamp. Prices expire after 5 minutes and are re-fetched so listings are never based on stale data; old entries without a timestamp are treated as expired. Scoped to the current tab and removed when the tab is closed.
- `chrome.storage.local` (background price cache): `sim_bg_inventory` (appid + item name of the latest loaded category, max 3,000 entries), `sim_bg_wallet` (currency code / price unit only), `sim_bg_prices` (`appid|name` → lowest price, timestamp, TTL), `sim_bg_cfg`, `sim_bg_state` (scheduler and rate-limit timestamps) and `sim_bg_notify` (notification de-duplication timestamps). No Steam credentials, cookies, trade URLs or personal identifiers are stored. Everything stays on the local device and can be removed by uninstalling the extension or clearing extension storage.
- `chrome.storage.local` + `chrome.storage.sync` (`sim_secret_cfg_v1`, only if the user saves a third-party token): versioned record `{v, updatedAt, fields:{csqaqToken:{v,at}, steamdtKey:{v,at}}}`. It is stored in plain text inside the browser's extension storage (not visible to page scripts), mirrored to the browser account's extension sync area so a reinstall/update does not lose it, and can be cleared per field in the drawer. The optional "Back up tokens" action exports a plaintext JSON backup at the user's explicit request for safekeeping.
- Page `localStorage` only keeps UI preferences (language, favorites, local sales ledger, and legacy balance-flip migration keys which are removed after a one-time migration). New balance-flip credentials are never written to page `localStorage`.

## Permissions

- `host_permissions`: `*://steamcommunity.com/*`, `https://api.skinport.com/*`, `https://market.csgo.com/*`, `https://api.waxpeer.com/*`, `https://open.er-api.com/*`, `https://api.csqaq.com/*`, `https://open.steamdt.com/*`, `https://raw.githubusercontent.com/*`, `https://api.github.com/*`, `https://github.com/*`, `https://objects.githubusercontent.com/*` — inject the panel, relay messages, call Steam endpoints, fetch public price lists from the background worker, query optional balance-flip APIs only when the user saved a token, convert CNY FX rates, and check/download extension updates.
- `storage` — keep the local background price cache, settings and optional versioned token record in extension storage.
- `alarms` — wake the background service worker periodically to refresh cached prices.
- `downloads` — download a new extension package to the user's Downloads folder only after the user confirms an update.
- `notifications` — show a completion notification after an update package finishes downloading (and background price/alert notices when used).
- No tabs, history, or other device capabilities are accessed.

## Remote code

The extension is Manifest V3 and contains no remotely hosted code. Every script file ships inside the extension package; no code is fetched or evaluated at runtime from a remote source. Data responses (prices, market JSON, update metadata) are parsed as data only.

## User control

No item is listed automatically. Every batch or single-item sale requires an explicit click on a SIM button followed by confirmation in a browser dialog; a Stop button aborts an in-progress operation. Listing requests are sent serially with a safety delay between items. SIM does not bypass Steam market restrictions, trade holds, cooldowns, or any Steam access control; a Steam account with Community Market access is required.

## Disclosure and third parties

No data is sold or shared with third parties; public price-list servers only receive an app id / currency or game slug, never cookies, account data, or item names. Optional third-party balance-flip APIs receive only the user's own API token in request headers and the query payload required for quotes (market-wide quote filters for CSQAQ; CS2 item market_hash_names for SteamDT). The extension is open source and its full source can be audited at https://github.com/azurer0xy/SIM-steam-inventory-manager.

## Contact

Questions or requests: open an issue at https://github.com/azurer0xy/SIM-steam-inventory-manager/issues.
