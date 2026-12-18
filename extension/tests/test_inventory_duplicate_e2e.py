"""v1.1.1 回归：Steam 库存接口反重放 duplicate(29) HTTP 500 时，
插件必须换 buster 退避重试并成功抓到库存，网格显示、筛选后自动出底价。

这是「打开库存页后网格为空 / 筛选后无底价」的真实根因回归测试。

运行：python extension/tests/test_inventory_duplicate_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, tempfile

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
DUP = {"success": False,
       "error": "The request is a duplicate and the action has already occurred in the past, ignored this time (29)"}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
 wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam</h1></body></html>"""

state = {"inv_calls": 0, "inv_urls": []}


def handler(route):
    u = route.request.url
    rt = route.request.resource_type
    if rt == "document":
        return route.fulfill(status=200, content_type="text/html", body=PAGE)
    if "/inventory/" in u:
        state["inv_calls"] += 1
        state["inv_urls"].append(u)
        # 前两次撞 Steam duplicate 反重放，第三次成功
        if state["inv_calls"] <= 2:
            return route.fulfill(status=500, content_type="application/json", body=json.dumps(DUP))
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(PRICE))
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
    with tempfile.TemporaryDirectory(prefix="sbs-dup-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable()
        if exe: kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(3500)
        # 自动抓库存应重试到成功
        log = host.locator("css=#log").inner_text()
        check("抓到 1 件可售物品" in log or "自动抓取库存" in log, "库存页自动抓库存已触发")
        check(state["inv_calls"] >= 3, f"duplicate 后应重试, 实际请求 {state['inv_calls']} 次")
        check(len(set(state["inv_urls"])) == state["inv_calls"], "每次重试 URL(buster) 必须不同")
        check(host.locator("css=.card").count() >= 1, "库存网格应出现卡片")
        # 应用筛选 → 自动抓底价
        host.locator("css=#filterbtn").evaluate("el=>el.click()")
        host.locator("css=#filterapply").evaluate("el=>el.click()")
        page.wait_for_timeout(3500)
        log2 = host.locator("css=#log").inner_text()
        check("底价" in log2, "应用筛选后应自动抓底价")
        price_txt = host.locator("css=.card .pr").first.inner_text()
        check("$1.15" in price_txt or "¥" in price_txt, f"底价应点亮到卡片, 实际: {price_txt}")
        check(not errors, "无页面 JS 异常: " + "; ".join(errors[:2]))
        ctx.close()
    print(f"PASS {len(results)} checks")
    for r in results:
        print("  +", r)


if __name__ == "__main__":
    main()
