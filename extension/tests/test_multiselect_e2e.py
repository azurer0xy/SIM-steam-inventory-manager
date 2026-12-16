"""多选交互端到端测试：物品卡片网格 点击多选 / 全选 / 清空 / 一键出售选中项。

用 3 件可售物品，验证：
  - 抓库存后渲染 3 张卡片，默认未选（无底价）
  - 抓底价后默认全选 3 件
  - 清空 -> 已选 0，出售按钮禁用
  - 点击其中 2 张卡片 -> 已选 2，出售按钮启用
  - 一键出售 -> 只提交 2 次 sellitem，且只卖被选中的 assetid
  - 售出后卡片网格移除对应物品

运行：xvfb-run -a python3.11 extension/tests/test_multiselect_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

DESCS = [
    {"classid": "1", "instanceid": "1", "marketable": 1,
     "market_hash_name": "AK-47 | Redline (Field-Tested)", "market_fee": 0.10,
     "icon_url": "https://example.invalid/ak.png",
     "tags": [{"category": "wearcategory", "name": "略有磨损"}]},
    {"classid": "2", "instanceid": "1", "marketable": 1,
     "market_hash_name": "AWP | Dragon Lore (Factory New)", "market_fee": 0.10,
     "icon_url": "https://example.invalid/awp.png",
     "tags": [{"category": "wearcategory", "name": "崭新出厂"}]},
    {"classid": "3", "instanceid": "1", "marketable": 1,
     "market_hash_name": "MP9 | Sand Dashed (Minimal Wear)", "market_fee": 0.10,
     "icon_url": "https://example.invalid/mp9.png",
     "tags": [{"category": "wearcategory", "name": "久经沙场"}]},
]
ASSETS = [
    {"assetid": "asset_ak", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "asset_awp", "classid": "2", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "asset_mp9", "classid": "3", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
]
INV = {"success": True, "descriptions": DESCS, "assets": ASSETS}
PRICE = {"success": True, "lowest_price": "$1.15", "median_sale_price": "$1.20"}
SELL_REQUESTS = []
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';</script><h1>Mock Steam</h1></body></html>"""


def handler(route):
    u = route.request.url
    if "/inventory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/priceoverview" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(PRICE))
    if "/sellitem" in u:
        SELL_REQUESTS.append(route.request.post_data or "")
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": True}))
    if "example.invalid" in u:
        return route.fulfill(status=404, content_type="image/png", body=b"")
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def main():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    with tempfile.TemporaryDirectory(prefix="ms-ext-") as profile, sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=profile, headless=False,
            args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1500)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(200)

        host.locator("css=#inv").click()
        page.wait_for_timeout(700)
        check(host.locator("css=.card").count() == 3, "抓库存渲染 3 张卡片")
        check(host.locator("css=.card .wear").count() == 3, "3 张卡片显示磨损标签")
        check(host.locator("css=.card .img img").count() == 3, "3 张卡片显示物品缩略图")

        host.locator("css=#price").click()
        page.wait_for_timeout(2800)  # 3 件 * 800ms 节流
        check(host.locator("css=#selcount").inner_text() == "3", "抓底价后默认全选 3 件")

        # 清空 -> 0 选中，出售禁用
        host.locator("css=#selnone").click()
        page.wait_for_timeout(150)
        check(host.locator("css=#selcount").inner_text() == "0", "清空后已选 0 件")
        check(not host.locator("css=#sell").is_enabled(), "清空后出售按钮禁用")

        # 点选第 1、3 张卡片
        cards = host.locator("css=.card")
        cards.nth(0).click()
        cards.nth(2).click()
        page.wait_for_timeout(150)
        check(host.locator("css=#selcount").inner_text() == "2", "点选 2 张卡片后已选 2 件")
        check(host.locator("css=.card.sel").count() == 2, "2 张卡片呈选中态")
        check(host.locator("css=#sell").is_enabled(), "选中后出售按钮启用")

        # 一键出售
        page.on("dialog", lambda d: d.accept())
        host.locator("css=#sell").click()
        page.wait_for_timeout(1800)
        check(len(SELL_REQUESTS) == 2, "只提交 2 次 sellitem（选中项）")
        sold = " ".join(SELL_REQUESTS)
        check("asset_ak" in sold and "asset_mp9" in sold and "asset_awp" not in sold,
              "只出售被选中的 asset_ak / asset_mp9，未卖 asset_awp")
        check(host.locator("css=.card").count() == 1, "售出后卡片网格移除已售 2 件，剩 1 件")
        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
