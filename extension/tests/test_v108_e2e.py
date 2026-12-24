"""v1.0.8 新特性端到端：语言切换 / 筛选抽屉 / 进度条 / 库存页自动抓取。

运行：python extension/tests/test_v108_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, os, tempfile, time

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
INV = {
    "success": True,
    "descriptions": [
        {"classid": "1", "instanceid": "1", "marketable": 1,
         "market_hash_name": "AK-47 | Redline", "market_fee": 0.10},
    ],
    "assets": [{"assetid": "a1", "classid": "1", "instanceid": "1",
                "appid": 730, "contextid": 2, "amount": 1}],
}
PRICE = {"success": True, "lowest_price": "$1.15"}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_sbsAccountName='Azurer0xy';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
 wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam</h1></body></html>"""


def handler(route):
    u = route.request.url
    rt = route.request.resource_type
    if rt == "document":
        return route.fulfill(status=200, content_type="text/html", body=PAGE)
    if "/inventory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(PRICE))
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def edge_executable():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
        if Path(p).exists():
            return p
    return None


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    with tempfile.TemporaryDirectory(prefix="sbs-v108-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable()
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        # 在页面内延迟 fetch（而不是阻塞 Playwright 同步 route 线程），让进度条稳定可见
        page.add_init_script("""(() => { const of = window.fetch;
          window.fetch = function (u, o) {
            if (String(u).includes('/inventory/') || String(u).includes('/market/'))
              return new Promise(r => setTimeout(r, 500)).then(() => of.call(window, u, o));
            return of.call(window, u, o);
          }; })();""")
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)

        # 1) 市场页：抽屉 / 语言切换 / 进度条
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1600)
        host = page.locator("#__sbs_host__")
        check(host.count() == 1, "扩展注入面板")
        host.locator("css=#fab").click()
        page.wait_for_timeout(150)

        check(host.locator("css=#drawer").is_hidden(), "筛选抽屉默认收起")
        host.locator("css=#filterbtn").click()
        page.wait_for_timeout(120)
        check(host.locator("css=#drawer").is_visible(), "点击筛选按钮展开二级抽屉")
        check(host.locator("css=#catfilter").is_visible(), "分类筛选在抽屉内可见")
        host.locator("css=#catfilter").select_option("case")
        host.locator("css=#filterapply").click()
        page.wait_for_timeout(120)
        check(host.locator("css=#drawer").is_hidden(), "应用筛选后抽屉自动收起")

        check(host.locator("css=#inv").text_content() == "抓库存", "默认中文界面")
        host.locator("css=#setbtn").click()
        page.wait_for_timeout(120)
        host.locator("css=#lang").click()
        page.wait_for_timeout(200)
        check(host.locator("css=#inv").text_content() == "Load inventory", "切换英文后按钮文案更新")
        check(host.locator("css=#price").text_content() == "Fetch prices", "英文：抓底价按钮")
        check("Filters" in host.locator("css=#filterbtn").inner_text(), "英文：筛选按钮")
        host.locator("css=#lang").click()
        page.wait_for_timeout(200)
        check(host.locator("css=#inv").text_content() == "抓库存", "切回中文")
        host.locator("css=#setx").click()
        page.wait_for_timeout(120)

        # 等待登录态就绪（apiReady），否则 loadInventory 直接 return 导致进度条不显示
        host.locator("css=#status.ok").wait_for(state="attached", timeout=8000)
        host.locator("css=#inv").evaluate("el=>el.click()")
        try:
            host.locator("css=#progress").wait_for(state="visible", timeout=2000)
            check(True, "抓库存时进度条显示")
        except Exception:
            check(False, "抓库存时进度条显示")
        host.locator("css=#progress").wait_for(state="hidden", timeout=10000)
        check(True, "抓库存完成后进度条隐藏")
        host.locator("css=#price").evaluate("el=>el.click()")
        try:
            host.locator("css=#progress").wait_for(state="visible", timeout=2000)
            check(True, "抓底价时进度条显示")
        except Exception:
            check(False, "抓底价时进度条显示")
        host.locator("css=#progress").wait_for(state="hidden", timeout=10000)
        check(True, "抓底价完成后进度条隐藏")

        # 2) 库存页：打开自动抓库存；点「应用筛选」后自动抓底价（hash 匹配所选游戏）
        page2 = ctx.new_page()
        page2.on("pageerror", lambda e: errors.append(str(e)))
        page2.route("**/*", handler)
        page2.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        page2.wait_for_timeout(3000)
        host2 = page2.locator("#__sbs_host__")
        log2 = host2.locator("css=#log").inner_text()
        check("自动抓取库存" in log2 or "Auto" in log2, "库存页自动抓库存")
        check("抓到 1 件可售物品" in log2, "自动抓库存拿到物品")
        check(host2.locator("css=.card").count() == 1, "自动流程渲染卡片")
        # v1.1.3：库存 + 底价一起抓，开页即自动抓底价（不再等筛选）
        check("底价完成" in log2 or "Prices done" in log2, "开页自动抓底价完成（库存+底价一起抓，v1.1.3）")
        # 展开面板 → 展开抽屉 → 应用筛选：仅渲染/收起，不重复首次抓价
        host2.locator("css=#fab").click()
        host2.locator("css=#filterbtn").click()
        host2.locator("css=#filterapply").click()
        page2.wait_for_timeout(1200)
        log2 = host2.locator("css=#log").inner_text()
        check("筛选已应用" in log2, "应用筛选正常收起抽屉并渲染")
        check(not errors, "无页面 JS 异常: " + str(errors))

        ctx.close()
    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
