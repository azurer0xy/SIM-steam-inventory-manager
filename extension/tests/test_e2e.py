"""浏览器扩展端到端测试：用 Playwright 加载未打包扩展 + mock Steam 页面/接口。

运行：xvfb-run -a python3.11 extension/tests/test_e2e.py
（真实 Steam 登录态无法在沙箱获得，这里用 mock 页面注入 g_* 全局变量并拦截请求。）

验证：扩展被 Chrome 加载 → content script(MAIN world) 注入 engine+panel →
面板按钮驱动引擎完成 抓库存/抓底价/预览/出售 全流程。
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

INV = {
    "success": True,
    "descriptions": [
        {"classid": "1", "instanceid": "1", "marketable": 1,
         "market_hash_name": "AK-47 | Redline", "market_fee": 0.10},
        {"classid": "2", "instanceid": "2", "marketable": 0, "name": "unmarketable"},
    ],
    "assets": [
        {"assetid": "a1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
        {"assetid": "a2", "classid": "2", "instanceid": "2", "appid": 730, "contextid": 2, "amount": 1},
    ],
}
PRICE = {"success": True, "lowest_price": "$1.15", "median_sale_price": "$1.20"}
SELL = {"success": True}
PAGE = """<!DOCTYPE html><html><body>
<script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
  wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam Market</h1></body></html>"""


def handler(route):
    u = route.request.url
    if "/inventory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/priceoverview" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(PRICE))
    if "/sellitem" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(SELL))
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    with tempfile.TemporaryDirectory(prefix="sbs-ext-") as profile, sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=profile, headless=False,
            args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"],
        )
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=20000)
        page.wait_for_timeout(1500)

        host = page.locator("#__sbs_host__")
        check(host.count() == 1, "面板注入到页面 DOM")
        host.locator("css=#fab").click()
        page.wait_for_timeout(300)

        host.locator("css=#inv").click()
        page.wait_for_timeout(700)
        check("抓到 1 件可售物品" in host.locator("css=#log").inner_text(), "抓库存（过滤不可售）")

        host.locator("css=#price").click()
        page.wait_for_timeout(900)
        check("1/1 件有市场价" in host.locator("css=#log").inner_text(), "抓底价（$1.15→115分）")

        host.locator("css=#preview").click()
        page.wait_for_timeout(300)
        check("预览完成" in host.locator("css=#log").inner_text(), "预览定价（不提交）")

        page.on("dialog", lambda d: d.accept())
        host.locator("css=#sell").click()
        page.wait_for_timeout(1200)
        log = host.locator("css=#log").inner_text()
        check("成功 1" in log and "失败 0" in log, "批量出售提交到 /sellitem")

        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
