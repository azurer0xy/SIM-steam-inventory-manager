"""堆叠 + 批量出售端到端测试：同种物品合并 ×N，一键串行上架全部。

用 3 件物品（2 件同名同磨损 + 1 件不同）验证：
  - 抓库存后堆叠成 2 张卡片，第一张显示 ×2 角标
  - 计数显示「2 种 / 3 件」
  - 无多选控件（全选/清空/勾选框均已移除）
  - 无底价时出售禁用；抓底价后启用
  - 批量出售 -> 提交 3 次 sellitem（全部串行），3 件 assetid 都在
  - 售出后堆叠网格清空
  - 无 JS 异常

运行：xvfb-run -a python3.11 extension/tests/test_stacking_e2e.py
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
]
ASSETS = [
    {"assetid": "asset_ak1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "asset_ak2", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "asset_awp", "classid": "2", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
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

    with tempfile.TemporaryDirectory(prefix="stack-ext-") as profile, sync_playwright() as p:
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
        check(host.locator("css=.card").count() == 2, "3 件物品堆叠成 2 张卡片")
        check(host.locator("css=#kindcnt").inner_text() == "2", "堆叠计数：2 种")
        check(host.locator("css=#itemcnt").inner_text() == "3", "堆叠计数：3 件")
        check(host.locator("css=.card .stack").count() == 1, "同名同磨损的堆叠显示 1 个 ×N 角标")
        check(host.locator("css=.card .stack").first.inner_text() == "×2", "堆叠角标为 ×2")
        check(host.locator("css=.card .img img").count() == 2, "卡片显示物品缩略图")
        check(host.locator("css=.card .wear").count() == 2, "卡片显示磨损标签")
        check(host.locator("css=#selall").count() == 0 and host.locator("css=#selnone").count() == 0,
              "多选控件（全选/清空）已移除")
        check(host.locator("css=.card .chk").count() == 0, "勾选框已移除")
        check(not host.locator("css=#sell").is_enabled(), "无底价时出售按钮禁用")

        host.locator("css=#price").click()
        page.wait_for_timeout(2800)  # 3 件 * 800ms 节流
        check(host.locator("css=#sell").is_enabled(), "抓底价后启用批量出售按钮")
        check("批量出售全部" in host.locator("css=#sell").inner_text(), "出售按钮为批量出售全部")

        # 批量出售：全部 3 件串行上架
        page.on("dialog", lambda d: d.accept())
        host.locator("css=#sell").click()
        page.wait_for_timeout(6500)  # 3 件 * ~1.5s 随机间隔 + 缓冲
        check(len(SELL_REQUESTS) == 3, "批量出售提交 3 次 sellitem（全部 3 件）")
        sold = " ".join(SELL_REQUESTS)
        check(all(x in sold for x in ("asset_ak1", "asset_ak2", "asset_awp")),
              "三件 assetid 全部上架（ak1/ak2/awp）")
        check("成功 3" in host.locator("css=#log").inner_text(), "出售成功计数为 3")
        check(host.locator("css=.card").count() == 0, "售出后堆叠网格清空")
        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
