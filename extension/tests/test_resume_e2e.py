"""v1.1.0 回归：自动化隐藏手动按钮后，底价续抓用尽轮次仍有失败件时，
点「应用筛选」必须能补抓未取到的物品（否则失败件永久无入口重试）。

运行：python extension/tests/test_resume_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, tempfile, time

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
INV = {
    "success": True,
    "descriptions": [{"classid": "1", "instanceid": "1", "marketable": 1,
                      "market_hash_name": "AK-47 | Redline", "market_fee": 0.10}],
    "assets": [{"assetid": "a1", "classid": "1", "instanceid": "1",
                "appid": 730, "contextid": 2, "amount": 1}],
}
PRICE = {"success": True, "lowest_price": "$1.15"}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
 wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam</h1></body></html>"""

state = {"price_ok": False, "price_calls": 0}


def handler(route):
    u = route.request.url
    rt = route.request.resource_type
    if rt == "document":
        return route.fulfill(status=200, content_type="text/html", body=PAGE)
    if "/inventory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        if not state["price_ok"]:
            return route.fulfill(status=500, content_type="application/json", body="{}")
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        state["price_calls"] += 1
        if state["price_ok"]:
            return route.fulfill(status=200, content_type="application/json", body=json.dumps(PRICE))
        return route.fulfill(status=500, content_type="application/json", body="{}")
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def edge_executable():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"):
        if Path(p).exists():
            return p
    return None


def main():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)
    with tempfile.TemporaryDirectory(prefix="sbs-resume-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=False,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable()
        if exe: kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(2500)
        # 把续抓冷却压到 100ms×4，避免测试等 60s（仅测试内包装，不改产品代码）
        page.evaluate("""() => {
          const s = window.SteamSeller;
          const orig = s.fetchPrices.bind(s);
          s.fetchPrices = (items, concurrent, onProgress, opts) =>
            orig(items, concurrent, onProgress, Object.assign({}, opts, {resumeDelays:[100,100,100,100]}));
        }""")
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(300)
        # 开库存页自动抓库存
        check("抓到 1 件可售物品" in host.locator("css=#log").inner_text(), "自动抓库存")
        # 应用筛选 → 自动抓底价（首轮全部失败）
        host.locator("css=#filterbtn").evaluate("el=>el.click()")
        host.locator("css=#filterapply").evaluate("el=>el.click()")
        host.locator("css=#log").wait_for(state="attached")
        page.wait_for_timeout(5000)
        log = host.locator("css=#log").inner_text()
        check("仍未取到" in log or "底价结束" in log, "续抓轮次用尽后日志提示失败件")
        check(host.locator("css=.card .sellone").first.is_disabled(), "失败件出售按钮禁用")
        # 关键：再点「应用筛选」应能补抓（按钮已隐藏，这是唯一入口）
        before = state["price_calls"]
        state["price_ok"] = True
        host.locator("css=#filterbtn").evaluate("el=>el.click()")
        host.locator("css=#filterapply").evaluate("el=>el.click()")
        page.wait_for_timeout(1500)
        log2 = host.locator("css=#log").inner_text()
        check("补抓未取到的底价" in log2, "再点应用筛选触发补抓")
        check(state["price_calls"] > before, "补抓实际发起价格请求")
        check("1/1 件有市场价" in log2 or host.locator("css=.card .sellone").first.is_enabled(),
              "补抓成功后卡片可出售")
        check(not errors, "无页面 JS 异常: " + str(errors))
        ctx.close()
    print(f"PASS {len(results)} checks")
    for r in results: print("  -", r)


if __name__ == "__main__":
    main()
