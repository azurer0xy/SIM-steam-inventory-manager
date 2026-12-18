"""v1.1.2 两个 UI bug 回归：
  bug1: popup「打开库存页」按钮无反应 —— 内联脚本被 MV3 CSP 拦 + window.open 被限。
        验证 popup.js 外部脚本已绑定 click，且走 chrome.tabs.create。
  bug2: 手动进入的库存页（URL 无 #appid_ctx）不自动抓库存、网格空白。
        验证无 hash 库存页也能自动抓出卡片。

运行：python extension/tests/test_ui_fixes_e2e.py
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

    with tempfile.TemporaryDirectory(prefix="sbs-uifix-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable()
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)

        # ---- bug2: 无 hash 库存页自动抓网格 ----
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(3000)
        host = page.locator("#__sbs_host__")
        check(host.count() == 1, "扩展注入面板")
        log = host.locator("css=#log").inner_text()
        check("自动抓取库存" in log or "Auto" in log, "无 hash 库存页触发自动抓库存")
        check("抓到 1 件可售物品" in log, "无 hash 库存页抓到物品")
        check(host.locator("css=.card").count() == 1, "无 hash 库存页渲染出网格卡片")
        check(not errors, "无 hash 页无页面 JS 异常: " + str(errors[:2]))

        # ---- bug1: popup 按钮走外部脚本 + chrome.tabs.create ----
        # 读 manifest 拿真实 extension id（从已加载扩展的 service worker / popup 页面探测）
        popup_path = Path(EXT) / "popup.html"
        popup_src = popup_path.read_text(encoding="utf-8")
        check('<script src="popup.js"></script>' in popup_src and '<script>' not in popup_src,
              "popup.html 无内联脚本，改为外部 popup.js（MV3 CSP 兼容）")
        popup_js = (Path(EXT) / "popup.js").read_text(encoding="utf-8")
        check("chrome.tabs.create" in popup_js, "popup.js 使用 chrome.tabs.create 打开新标签")
        check("addEventListener('click'" in popup_js, "popup.js 绑定了按钮 click 事件")

        # 真实 popup 页面：mock chrome.tabs.create，点击 #open 验证调用
        pp = ctx.new_page()
        pp.goto(popup_path.as_uri(), wait_until="domcontentloaded", timeout=15000)
        pp.evaluate("""() => {
            window.__tabCalls = [];
            window.chrome = { tabs: { create: function (o) { window.__tabCalls.push(o); return {}; } } };
        }""")
        # 外部脚本在 goto 时已执行并绑定事件（mock 在之后注入，但事件回调内读取 chrome 是运行时的）
        pp.locator("#open").click()
        pp.wait_for_timeout(200)
        calls = pp.evaluate("window.__tabCalls")
        check(len(calls) == 1, "点击「打开库存页」触发一次 tabs.create，实际 " + str(len(calls)))
        check("#730_2" in calls[0].get("url", ""), "打开所选游戏库存 hash 正确: " + calls[0].get("url", ""))

        ctx.close()
    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
