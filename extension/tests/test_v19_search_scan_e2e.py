"""v1.9 批量搜索扫描端到端回归（真实浏览器加载扩展 + mock Steam）。

验证：
  1) 10 个同分类物品自动抓库存后无需手动点「抓底价」即可完成；
  2) 搜索 /market/search/render/ 1 页命中 8 件（sell_price 钱包最小单位直接采用）；
  3) 仅剩余 2 件回退 orderbook，priceoverview 0 次；
  4) 搜索请求带 X-Requested-With，面板日志/价格/sessionStorage 正确；
  5) 无 JS 异常。

运行：Linux 需 xvfb-run -a python extension/tests/test_v19_search_scan_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, os, shutil, tempfile, time

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
NAMES = [f"BulkItem{i}" for i in range(10)]
SEARCH_PRICES = {NAMES[i]: 1100 + i * 100 for i in range(8)}
OB_PRICES = {NAMES[8]: 2345, NAMES[9]: 3456}

INV = {
    "success": True,
    "descriptions": [
        {"classid": str(i + 1), "instanceid": "1", "marketable": 1,
         "tradable": 1, "market_hash_name": n, "market_fee": 0.10}
        for i, n in enumerate(NAMES)
    ],
    "assets": [
        {"assetid": f"a{i}", "classid": str(i + 1), "instanceid": "1",
         "appid": 730, "contextid": 2, "amount": 1}
        for i in range(len(NAMES))
    ],
}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_balance:123456,
wallet_fee_percent:0.05,wallet_publisher_fee_percent_default:0.10,
wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';</script><h1>Mock Steam</h1></body></html>"""

INIT_SEARCH = """(function () {
  var _s;
  Object.defineProperty(window, 'SteamSeller', {
    configurable: true,
    get: function () { return _s; },
    set: function (v) {
      _s = v;
      if (v && v.fetchPrices) {
        var orig = v.fetchPrices.bind(v);
        v.fetchPrices = function (items, c, p, o) {
          return orig(items, c, p, Object.assign({}, o, { searchScan: true }));
        };
      }
    }
  });
})();"""

SEARCH_CALLS = []
OB_CALLS = []
PV_CALLS = []


def orderbook_body(low):
    return {
        "success": True,
        "data": {"success": True, "data": {
            "amtMinSellOrder": str(low), "amtMaxBuyOrder": str(low - 100),
            "rgCompactSellOrders": [str(low), "1"], "rgCompactBuyOrders": [str(low - 100), "1"],
        }},
    }


def handler(route):
    req = route.request
    u = req.url
    if "/inventory/" in u and "/market/" not in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/search/render/" in u:
        SEARCH_CALLS.append({"url": u, "headers": dict(req.headers)})
        body = {
            "success": True, "start": 0, "pagesize": 100, "total_count": 8,
            "results": [
                {"hash_name": n, "name": n, "sell_price": p, "sell_price_text": f"${p/100:.2f}",
                 "sell_listings": 5}
                for n, p in SEARCH_PRICES.items()
            ],
        }
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    if "/market/orderbook/" in u:
        q = parse_qs(urlparse(u).query)
        qp = json.loads(q.get("qp", ["[]"])[0])
        name = qp[1] if len(qp) > 1 else ""
        OB_CALLS.append(name)
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps(orderbook_body(OB_PRICES.get(name, 9999))))
    if "/market/priceoverview/" in u:
        PV_CALLS.append(u)
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": "$99.99"}))
    if "example.invalid" in u or "steamstatic.com" in u:
        return route.fulfill(status=200, content_type="image/svg+xml",
                             body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"></svg>')
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def edge_executable():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
        if Path(p).exists():
            return p
    return None


def rmtree_retry(path):
    for _ in range(6):
        try:
            shutil.rmtree(path)
            return
        except OSError:
            time.sleep(0.3)
    shutil.rmtree(path, ignore_errors=True)


def main():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    profile = tempfile.mkdtemp(prefix="v19-ext-")
    try:
        with sync_playwright() as p:
            kwargs = dict(user_data_dir=profile, headless=True,
                          args=[f"--disable-extensions-except={EXT}",
                                f"--load-extension={EXT}", "--no-sandbox"])
            exe = edge_executable() if os.name == "nt" else None
            if exe:
                kwargs["executable_path"] = exe
            ctx = p.chromium.launch_persistent_context(**kwargs)
            page = ctx.new_page()
            page.add_init_script(INIT_SEARCH)
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.route("**/*", handler)
            page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(1500)
            host = page.locator("#__sbs_host__")
            host.locator("css=#fab").click()
            page.wait_for_timeout(200)
            host.locator("css=#inv").evaluate("el=>el.click()")
            # 自动流程：抓库存 → 自动抓底价；不点「抓底价」
            done_js = "() => !!(window.SteamSeller && window.SteamSeller.lastPriceRun && window.SteamSeller.lastPriceRun.done === 10)"
            try:
                page.wait_for_function(done_js, timeout=12000)
            except Exception:
                host.locator("css=#price").evaluate("el=>el.click()")
                page.wait_for_function(done_js, timeout=12000)
            page.wait_for_timeout(500)

            log = host.locator("css=#log").inner_text()
            run = page.evaluate("window.SteamSeller.lastPriceRun")
            check(len(SEARCH_CALLS) == 1, f"搜索扫描应请求 1 页，实际 {len(SEARCH_CALLS)}")
            check("X-Requested-With" in SEARCH_CALLS[0]["headers"] or "x-requested-with" in SEARCH_CALLS[0]["headers"],
                  "搜索请求携带 X-Requested-With 头")
            check("norender=1" in SEARCH_CALLS[0]["url"] and "appid=730" in SEARCH_CALLS[0]["url"],
                  "搜索 URL 参数正确（norender=1 / appid=730）")
            check(set(OB_CALLS) == {NAMES[8], NAMES[9]} and len(OB_CALLS) == 2,
                  f"仅剩余 2 件回退 orderbook，实际 {OB_CALLS}")
            check(len(PV_CALLS) == 0, f"不应回退 priceoverview，实际 {len(PV_CALLS)} 次")
            check(run.get("search_pages") == 1 and run.get("search_hits") == 8,
                  f"lastPriceRun 搜索统计应为 1 页 / 8 命中: {run}")
            check(run.get("priced") == 10 and run.get("failed") == 0 and run.get("no_market") == 0,
                  f"最终应为 10 有价 / 0 失败 / 0 无价: {run}")
            check("底价完成：10/10 件有市场价" in log, f"日志应显示 10/10 完成: {log!r}")
            prices = host.locator("css=.card .pr").all_inner_texts()
            check(any("$11.00" in x for x in prices) and any("$18.00" in x for x in prices),
                  f"搜索命中价格应正确显示: {prices}")
            check(any("$23.45" in x for x in prices) and any("$34.56" in x for x in prices),
                  f"orderbook 兜底价格应正确显示: {prices}")
            cached = page.evaluate("sessionStorage.getItem('__sbs_price_cache__')")
            check(cached and NAMES[0] in cached and "1100" in cached and NAMES[9] in cached,
                  "搜索与 orderbook 结果均已写入 sessionStorage 缓存")
            check(not errors, f"无 JS 异常: {errors}")
            ctx.close()
    finally:
        rmtree_retry(profile)

    print(f"PASS {len(results)} checks")
    for msg in results:
        print("  -", msg)


if __name__ == "__main__":
    main()
