"""乌克兰钱包（UAH, currency=18）端到端回归：
  - UAH 不受第三方批量 API 支持：不发任何 Skinport / Market.CSGO / Waxpeer 请求；
  - 自动回退 Steam orderbook 精准抓价（36 件，>=8 件仍走精准兜底）；
  - Steam UAH 市场仅整数格里夫纳挂牌：底价显示为 ₴x.00，插件不做额外取整或截断；
  - 页面无 JS 异常。
运行：Linux 需 xvfb-run -a python3 /tmp/run_e2e_headed.py extension/tests/test_uah_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, os, re, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
N = 36
NAMES = [f"Uah Unique Item {i}" for i in range(N)]
INV = {
    "success": True,
    "descriptions": [
        {"classid": str(i + 1), "instanceid": "1", "marketable": 1, "tradable": 1,
         "market_hash_name": n, "market_fee": 0.10} for i, n in enumerate(NAMES)
    ],
    "assets": [
        {"assetid": f"u{i}", "classid": str(i + 1), "instanceid": "1",
         "appid": 730, "contextid": 2, "amount": 1} for i in range(N)
    ],
}
CATALOG_JS = """
window.g_rgAppContextData = {"730":{"appid":730,"name":"Counter-Strike 2","rgContexts":{"2":{"id":"2","name":"Inventory","asset_count":36}}}};
"""
COMMON = """window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency:18, wallet_currency_code:18, wallet_currency_name:'UAH',
  wallet_balance:77131, wallet_fee_percent:0.05, wallet_publisher_fee_percent_default:0.10,
  wallet_fee_minimum:1, wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
"""
PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Steam UAH</h1><script>
""" + COMMON + CATALOG_JS + """
</script></body></html>"""

ob_calls = []
pv_calls = []
tp_calls = []


def orderbook_body(low):
    return {"success": True, "data": {"data": {
        "success": True, "amtMinSellOrder": str(low), "amtMaxBuyOrder": str(max(1, low - 100)),
        "rgCompactSellOrders": [str(low), "1"], "rgCompactBuyOrders": [str(max(1, low - 100)), "1"],
    }}}


def handler(route):
    u = route.request.url
    if re.search(r"/inventory/\d+/\d+/\d+", u):
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook/" in u:
        q = parse_qs(urlparse(u).query)
        qp = json.loads(q.get("qp", ["[]"])[0])
        name = qp[1] if len(qp) > 1 else ""
        idx = NAMES.index(name) if name in NAMES else 0
        low = 1000 + idx * 100  # Steam UAH 整数挂牌：₴10.00、₴11.00…
        ob_calls.append(name)
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(orderbook_body(low)))
    if "/market/priceoverview/" in u:
        pv_calls.append(u)
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "steamstatic.com" in u or "example.invalid" in u:
        return route.fulfill(status=200, content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"></svg>')
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def main():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)
    with tempfile.TemporaryDirectory(prefix="sbs-uah-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = None
        for cand in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                     r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                     r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
            if Path(cand).exists():
                exe = cand
                break
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        ctx.on("request", lambda r: tp_calls.append(r.url) if any(h in r.url for h in ("api.skinport.com", "market.csgo.com", "api.waxpeer.com")) else None)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function(
            "() => window.SteamSeller && window.SteamSeller.lastPriceRun"
            " && window.SteamSeller.lastPriceRun.done === 36", timeout=25000)
        page.wait_for_timeout(400)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(150)
        check(page.evaluate("window.SteamSeller.meta.currency_name") == "UAH", "钱包币种识别为 UAH")
        check(page.evaluate("window.SteamSeller.meta.price_unit") == 100, "UAH 最小货币单位为 100")
        run = page.evaluate("window.SteamSeller.lastPriceRun")
        check(run.get("priced") == 36 and run.get("failed") == 0, f"36 件全部精准取价: {run}")
        check(len(ob_calls) == 36, f"36 件均走 Steam orderbook，实际 {len(ob_calls)}")
        check(len(pv_calls) == 0, f"orderbook 成功后不回退 priceoverview，实际 {len(pv_calls)}")
        check(len(tp_calls) == 0, f"UAH 不请求第三方批量 API，实际 {tp_calls[:3]}")
        prices = host.locator("css=.card .pr").all_inner_texts()
        check(len(prices) == 36, f"36 张卡片有价格，实际 {len(prices)}")
        check(all(re.match(r"^₴\d+\.00 / 件$", x.strip()) for x in prices),
              f"UAH 底价显示为整数格里夫纳 x.00: {prices[:5]}")
        check("₴10.00" in prices[0] or any("₴10.00" in x for x in prices), f"首件价格 ₴10.00: {prices[:3]}")
        check(not errors, f"无页面 JS 异常: {errors}")
        ctx.close()
    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
