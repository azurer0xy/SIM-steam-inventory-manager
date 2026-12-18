"""v1.0.0 新功能端到端测试：真实浏览器加载扩展，mock Steam 页面。

验证：
  - 武器箱分类筛选：tags(Type=container) 与名称"武器箱"结尾均判为武器箱；
    「仅武器箱 / 排除武器箱 / 全部」三种筛选各自卡片数正确
  - 钱包余额显示：登录态卡片出现「余额 $1234.56」
  - 图标补全：相对 icon token 补全 CDN 域名并降为 96fx96f 缩略图
  - 同名去重：3 件同名物品只发 1 次 priceoverview 请求
  - 无 JS 异常

运行：python extension/tests/test_v190_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

DESCS = [
    {"classid": "1", "instanceid": "1", "marketable": 1, "tradable": 1,
     "market_hash_name": "Kilowatt Case", "market_fee": 0.10,
     "icon_url": "-9a81dlWLtokenKilo/360fx360f",
     "tags": [{"category": "Type", "internal_name": "container", "name": "武器箱"}]},
    {"classid": "2", "instanceid": "1", "marketable": 1, "tradable": 1,
     "market_hash_name": "古代武器箱", "market_fee": 0.10,
     "icon_url": "https://example.invalid/guwen.png", "tags": []},
    {"classid": "3", "instanceid": "1", "marketable": 1, "tradable": 1,
     "market_hash_name": "AK-47 | Redline (Field-Tested)", "market_fee": 0.10,
     "icon_url": "https://example.invalid/ak.png",
     "tags": [{"category": "wearcategory", "name": "略有磨损"}]},
]
ASSETS = [
    {"assetid": f"a{i}", "classid": str(i), "instanceid": "1",
     "appid": 730, "contextid": 2, "amount": 1} for i in (1, 2, 3)
]
# 同名堆叠：再给 Kilowatt Case 加 2 件 → 4 assets，同名 3 件只应发 1 次价格请求
ASSETS.append({"assetid": "a1b", "classid": "1", "instanceid": "1",
               "appid": 730, "contextid": 2, "amount": 1})
ASSETS.append({"assetid": "a1c", "classid": "1", "instanceid": "1",
               "appid": 730, "contextid": 2, "amount": 1})
INV = {"success": True, "descriptions": DESCS, "assets": ASSETS}
PRICE = {"success": True, "lowest_price": "$1.15", "median_sale_price": "$1.20"}
PRICE_CALLS = []
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_balance:123456,
wallet_fee_percent:0.05,wallet_publisher_fee_percent_default:0.10,
wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';</script><h1>Mock Steam</h1></body></html>"""


def handler(route):
    u = route.request.url
    if "/inventory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        PRICE_CALLS.append(u)
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(PRICE))
    if "example.invalid" in u or "steamstatic.com" in u:
        return route.fulfill(status=200, content_type="image/svg+xml",
                             body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"></svg>')
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def main():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    with tempfile.TemporaryDirectory(prefix="v190-ext-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=False,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        edge = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
        if os.name == "nt" and Path(edge).exists():
            kwargs["executable_path"] = edge
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1500)
        host = page.locator("#__sbs_host__")

        # 余额显示（USD, wallet_balance=123456 分）
        status_text = host.locator("css=#status").inner_text()
        check("余额 $1234.56" in status_text, f"登录态显示钱包余额（实际: {status_text!r}）")

        host.locator("css=#fab").click()
        page.wait_for_timeout(200)
        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_timeout(800)

        # 分类筛选（v1.0.8 起收在筛选抽屉内）
        host.locator("css=#filterbtn").click()
        page.wait_for_timeout(150)
        cat = host.locator("css=#catfilter")
        check(cat.count() == 1, "分类筛选下拉存在")
        check(host.locator("css=.card").count() == 3, "全部模式：3 种卡片（同名已堆叠）")
        cat.select_option("case")
        page.wait_for_timeout(300)
        names = host.locator("css=.card .nm").all_inner_texts()
        check(host.locator("css=.card").count() == 2,
              f"仅武器箱：2 张卡片（tags container + 名称武器箱）, 实际 {names}")
        cat.select_option("notcase")
        page.wait_for_timeout(300)
        check(host.locator("css=.card").count() == 1, "排除武器箱：1 张卡片（AK）")
        cat.select_option("all")
        page.wait_for_timeout(300)

        # 图标补全：Kilowatt Case 卡片缩略图应为 CDN 域名 + 96fx96f
        kilo_idx = None
        for i, n in enumerate(host.locator("css=.card .nm").all_inner_texts()):
            if "Kilowatt" in n:
                kilo_idx = i
                break
        check(kilo_idx is not None, "找到 Kilowatt Case 卡片")
        img = host.locator("css=.card").nth(kilo_idx).locator("css=.img img")
        check(img.count() == 1, "Kilowatt 卡片有缩略图 img")
        src = img.get_attribute("data-src") or img.get_attribute("src") or ""
        check("community.cloudflare.steamstatic.com/economy/image/" in src,
              f"相对 token 已补全 CDN 域名, 实际 {src}")
        check("/96fx96f" in src, f"缩略图已降为 96fx96f, 实际 {src}")

        # 同名去重：4 件 Kilowatt(同种) + 古代武器箱 + AK → 3 个唯一名称 → 3 次请求
        host.locator("css=#price").evaluate("el=>el.click()")
        page.wait_for_timeout(2600)  # 3 组 * 600ms 节流 + 缓冲
        check(len(PRICE_CALLS) == 3, f"同名去重后应只发 3 次价格请求, 实际 {len(PRICE_CALLS)}")
        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
