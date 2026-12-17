"""堆叠 + 单种出售端到端测试：同种物品合并 ×N，逐种串行上架。

用 3 件物品（2 件同名同磨损 + 1 件不同）验证：
  - 抓库存后堆叠成 2 张卡片，第一张显示 ×2 角标
  - 计数显示「2 种 / 3 件」
  - 无多选控件、无「批量出售全部」按钮
  - 无底价时单种出售禁用；抓底价后启用
  - 逐卡点「出售本种」-> 共提交 3 次 sellitem，3 件 assetid 都在
  - 售出后堆叠网格清空
  - 无 JS 异常

运行：xvfb-run -a python3.11 extension/tests/test_stacking_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, os, tempfile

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
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(PRICE))
    if "/sellitem" in u:
        SELL_REQUESTS.append(route.request.post_data or "")
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": True}))
    if "example.invalid" in u:
        # 返回一张真实可加载的 SVG，验证缩略图成功渲染
        # （v1.0.0 起加载失败的图会被替换成占位符，不再保留破图 img）
        return route.fulfill(status=200, content_type="image/svg+xml",
                             body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"></svg>')
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def main():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    with tempfile.TemporaryDirectory(prefix="stack-ext-") as profile, sync_playwright() as p:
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
        check(host.locator("css=#sell").count() == 0, "已移除「批量出售全部」按钮")
        check(not host.locator("css=.card .sellone").first.is_enabled(), "无底价时单种出售按钮禁用")

        host.locator("css=#price").click()
        page.wait_for_timeout(2200)  # 2 种 * 600ms 节流 + 缓冲
        check(host.locator("css=.card .sellone").first.is_enabled(), "抓底价后启用单种出售按钮")
        check("出售本种 ×2" in host.locator("css=.card .sellone").first.inner_text(), "按钮标明出售本种及数量")

        # 逐种出售：先卖 AK 堆叠（2 件），再卖 AWP（1 件）
        page.on("dialog", lambda d: d.accept())
        host.locator("css=.card .sellone").first.click()
        page.wait_for_timeout(5000)  # 2 件 * ~1.5s + 缓冲
        check(len(SELL_REQUESTS) == 2, "出售第一种（AK ×2）提交 2 次 sellitem")
        host.locator("css=.card .sellone").first.click()
        page.wait_for_timeout(3000)  # 1 件 + 缓冲
        check(len(SELL_REQUESTS) == 3, "出售第二种（AWP）后共 3 次 sellitem")
        sold = " ".join(SELL_REQUESTS)
        check(all(x in sold for x in ("asset_ak1", "asset_ak2", "asset_awp")),
              "三件 assetid 全部上架（ak1/ak2/awp）")
        check("成功 1" in host.locator("css=#log").inner_text(), "第二次出售成功计数为 1")
        check(host.locator("css=.card").count() == 0, "售出后堆叠网格清空")
        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
