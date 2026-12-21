"""自动隐藏无法出售物品 端到端测试（真实浏览器加载扩展 + mock Steam）。

覆盖：
  - 引擎层隐藏不可市场出售 / 不可交易物品，按原因计数
  - market_*_restriction 历史天数（令牌重置残留）不误杀可售物品（SEE 同款）
  - 抓底价后隐藏无市场价物品；开关关闭后重新显示
  - 隐藏开关只影响展示，不影响实际出售集合
  - 无 JS 异常

运行：python extension/tests/test_hidden_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

INV = {
    "success": True,
    "descriptions": [
        {"classid": "1", "instanceid": "1", "marketable": 1, "market_hash_name": "PRICED_ITEM"},
        {"classid": "2", "instanceid": "2", "marketable": 0, "market_hash_name": "NO_MARKET"},
        {"classid": "3", "instanceid": "3", "marketable": 1, "tradable": 0, "market_hash_name": "NO_TRADE"},
        {"classid": "4", "instanceid": "4", "marketable": 1, "tradable": 1,
         "market_marketable_restriction": 3, "market_tradable_restriction": 3,
         "market_hash_name": "RESTRICTION_STILL_SELLABLE"},
        {"classid": "5", "instanceid": "5", "marketable": 1, "market_hash_name": "NO_PRICE"},
    ],
    "assets": [
        {"assetid": "a" + n, "classid": n, "instanceid": n, "appid": 730, "contextid": 2, "amount": 1}
        for n in "12345"
    ],
}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';</script><h1>Mock Steam</h1></body></html>"""


def handler(route):
    u = route.request.url
    if "/inventory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        name = parse_qs(urlparse(u).query).get("market_hash_name", [""])[0]
        body = {"success": False} if "NO_PRICE" in name else {
            "success": True, "lowest_price": "$1.15", "median_sale_price": "$1.20"}
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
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

    with tempfile.TemporaryDirectory(prefix="hidden-ext-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable() if os.name == "nt" else None
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1500)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(200)
        host.locator("css=#filterbtn").evaluate("el=>el.click()")  # v1.0.9：展开抽屉以操作定价/开关
        page.wait_for_timeout(120)

        toggle = host.locator("css=#hideunsellable")
        price_toggle = host.locator("css=#hidepriceless")
        check(toggle.count() == 1 and toggle.is_checked() and
              price_toggle.count() == 1 and price_toggle.is_checked(),
              "两个隐藏开关（不可售 / 无底价）均存在且默认开启")

        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_timeout(800)
        log = host.locator("css=#log").inner_text()
        check("抓到 3 件可售物品" in log, "restriction 残留物品不被误杀：3 件可上架")
        check("已自动隐藏 2 件不可售物品" in log, "隐藏不可市场出售/不可交易各 1 件")
        check("不可市场出售 1" in log and "不可交易 1" in log and
              "交易/市场冷却中" not in log, "restriction 不再产生冷却中隐藏原因")
        check("历史冷却标记" in log and "无法上架" not in log,
              "冷却提示仅作说明，不再声称无法上架（真实上架 success:true）")
        check(host.locator("css=.card").count() == 3, "未抓底价前显示 3 件可售卡（避免误导）")

        host.locator("css=#price").evaluate("el=>el.click()")
        page.wait_for_timeout(3200)  # 3 件 * 600ms 节流
        log = host.locator("css=#log").inner_text()
        check("2/3 件有市场价" in log, "抓底价：2 件有价（含 restriction 物品）/ 1 件无价")
        check("已自动隐藏 1 件无市场价物品" in log, "抓底价后自动隐藏无市场价项")
        check("已自动隐藏 3 件" in host.locator("css=#hidetip").inner_text(),
              "隐藏计数 = 不可售 2 + 无底价 1")
        check(host.locator("css=.card").count() == 2, "默认只显示有底价的 2 张卡片")
        check(host.locator("css=#itemcnt").inner_text() == "2", "显示计数同步为 2 件")
        check(host.locator("css=.card .sellone").first.is_enabled(), "有底价物品的单种出售按钮可用")

        # 关闭「隐藏无底价」-> 恢复显示无价项；出售集合不应变化
        price_toggle.uncheck()
        page.wait_for_timeout(300)
        check(host.locator("css=.card").count() == 3, "关闭无底价开关后显示 3 张卡片")
        check("已自动隐藏 2 件" in host.locator("css=#hidetip").inner_text(),
              "此时只剩不可售 2 件被隐藏")
        host.locator("css=#pricingbtn").click()
        page.wait_for_timeout(120)
        host.locator("css=#preview").click()
        page.wait_for_timeout(300)
        check("预览：2 件可上架" in host.locator("css=#sum").inner_text(),
              "隐藏开关不影响出售集合（预览仍为 2 件有底价可上架）")
        host.locator("css=#spx").click()
        page.wait_for_timeout(100)
        price_toggle.check()
        page.wait_for_timeout(300)
        check(host.locator("css=.card").count() == 2, "重新开启无底价隐藏后恢复 2 张卡")

        # 两个开关都关闭 -> 灰色卡片全部重新出现，但按钮禁用且仍不进出售集合
        toggle.uncheck()
        price_toggle.uncheck()
        page.wait_for_timeout(300)
        check(host.locator("css=.card").count() == 5, "两个开关都关闭后显示 5 张卡")
        check("已自动隐藏" not in host.locator("css=#hidetip").inner_text(),
              "无隐藏项时隐藏提示清空")
        check(host.locator("css=.card.no-price").count() == 3,
              "3 张无价/不可售卡显示灰色态")
        check(host.locator("css=.card.no-price .sellone:disabled").count() == 3,
              "无价/不可售卡片的单种出售按钮禁用")
        toggle.check()
        price_toggle.check()
        page.wait_for_timeout(300)
        check(host.locator("css=.card").count() == 2, "重新开启两个隐藏开关后恢复 2 张卡")

        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
