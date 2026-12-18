"""单种出售 + 卡片图片懒加载端到端测试（真实浏览器 + mock Steam）。

  - 同种 2 件堆叠为一张卡，点「出售本种」只提交该 2 件，另一种不提交
  - 出售后卡片移除，剩余种类仍可单种出售
  - 卡片图片请求 96px 缩略图而非 360px 大图；用占位 src + IntersectionObserver 懒加载
  - 无 JS 异常

运行：python extension/tests/test_card_actions_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import parse_qs
import base64, json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
ICON = "https://example.invalid/economy/image/TESTHASH/360fx360f"
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==")

DESCS = [
    {"classid": "1", "instanceid": "1", "marketable": 1,
     "market_hash_name": "AK-47 | Card Test", "icon_url": ICON, "icon_url_large": ICON},
    {"classid": "2", "instanceid": "1", "marketable": 1, "market_hash_name": "AWP | Other"},
]
ASSETS = [
    {"assetid": "a1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "a2", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "a3", "classid": "2", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
]
INV = {"success": True, "descriptions": DESCS, "assets": ASSETS}
PRICE = {"success": True, "lowest_price": "$1.15", "median_sale_price": "$1.20"}
SELL_REQUESTS = []
IMG_REQS = []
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
        IMG_REQS.append(u)
        return route.fulfill(status=200, content_type="image/png", body=PNG)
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

    with tempfile.TemporaryDirectory(prefix="card-ext-") as profile, sync_playwright() as p:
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

        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_timeout(700)
        check(host.locator("css=.card").count() == 2, "3 件物品堆叠为 2 张卡片")
        check(host.locator("css=.card .stack").first.inner_text() == "×2", "第一张卡显示 ×2")
        check(host.locator("css=.card .sellone").count() == 2, "每张卡片都有独立出售按钮")
        check("本种无底价" in host.locator("css=.card .sellone").first.inner_text(),
              "抓底价前单种出售按钮禁用并显示无底价")

        host.locator("css=#price").evaluate("el=>el.click()")
        page.wait_for_timeout(2600)
        check(host.locator("css=#sellsel").is_disabled(), "未勾选时「一键出售选中」禁用")
        check(host.locator("css=.card .sellone").first.is_enabled(), "抓底价后单种出售按钮启用")
        check("出售本种 ×2" in host.locator("css=.card .sellone").first.inner_text(),
              "抓底价后按钮文案标明只卖本种及数量")

        # 图片懒加载：首屏卡片应把 360px 大图替换为 96px 缩略图后才请求
        page.wait_for_timeout(500)
        first_img = host.locator("css=.card").first.locator("css=img.lazyimg")
        check(first_img.count() == 1, "卡片使用懒加载图片节点")
        src = first_img.get_attribute("src") or ""
        data_src = first_img.get_attribute("data-src") or ""
        # 首屏卡片进入视口后 Observer 会把 data-src 提升为 src 并清除 data-src，
        # 因此两种状态都视为正确；关键是真实 URL 必须是 96px 缩略图。
        check("/96fx96f" in (data_src or src), "真实图片 URL 为 96px 缩略图")
        check(first_img.get_attribute("decoding") == "async", "图片使用异步解码")
        check(first_img.get_attribute("loading") in ("lazy", "eager"),
              "图片使用原生懒加载属性（首屏 8 张为 eager 提速）")
        check(IMG_REQS and all("/96fx96f" in u for u in IMG_REQS),
              "实际只请求 96px 缩略图，无 360fx360f 大图: " + str(IMG_REQS[:2]))

        # 单种出售：只提交第一张卡（同名 2 件）；v1.5 先确认弹窗再上架
        host.locator("css=.card").first.locator("css=.sellone").click()
        page.wait_for_timeout(200)
        host.locator("css=#cfmok").click()
        page.wait_for_timeout(4200)
        check(len(SELL_REQUESTS) == 2, "单种出售只提交 2 次（本种 2 件）")
        ids = [parse_qs(r).get("assetid", [""])[0] for r in SELL_REQUESTS]
        check(set(ids) == {"a1", "a2"}, "只提交本种 assetid a1/a2，另一种 a3 未提交: " + str(ids))
        check(host.locator("css=.card").count() == 1, "售出后本种卡片移除，剩 1 张")
        check(host.locator("css=.card .sellone").first.is_enabled(), "剩余种类仍可单种出售")

        # 再卖另一种：处理剩余 a3
        host.locator("css=.card .sellone").first.click()
        page.wait_for_timeout(200)
        host.locator("css=#cfmok").click()
        page.wait_for_timeout(2200)
        check(len(SELL_REQUESTS) == 3, "出售另一种再提交剩余 1 件")
        check(parse_qs(SELL_REQUESTS[-1]).get("assetid", [""])[0] == "a3",
              "剩余 a3 被正确上架")
        check(host.locator("css=.card").count() == 0, "全部售出后网格清空")

        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
