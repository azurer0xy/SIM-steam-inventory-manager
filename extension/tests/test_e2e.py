"""浏览器扩展端到端测试：Playwright 加载未打包扩展 + mock Steam 页面/接口。

运行：
    python extension/tests/test_e2e.py            # Windows 自动用本机 Edge
    python extension/tests/test_e2e.py            # Linux 需 xvfb-run -a
（真实 Steam 登录态无法在沙箱获得，这里用 mock 页面注入 g_* 全局变量并拦截请求。）

验证：扩展被浏览器加载 → content script(MAIN world) 注入 engine+panel →
面板按钮驱动引擎完成 抓库存/抓底价/预览/出售 全流程，并校验
manifest 最小权限/图标、引擎版本、XSS 转义、固定价模式、停止按钮与 JS 异常。
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

# 物品名故意带 HTML，验证预览面板的转义是否生效
XSS_NAME = 'AK-47 | Redline <img src=x onerror="window.__SBS_XSS__=1">'
INV = {
    "success": True,
    "descriptions": [
        {"classid": "1", "instanceid": "1", "marketable": 1,
         "market_hash_name": XSS_NAME, "market_fee": 0.10},
        {"classid": "2", "instanceid": "2", "marketable": 0, "name": "unmarketable"},
    ],
    "assets": [
        {"assetid": "a1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
        {"assetid": "a2", "classid": "2", "instanceid": "2", "appid": 730, "contextid": 2, "amount": 1},
    ],
}
PRICE = {"success": True, "lowest_price": "$1.15", "median_sale_price": "$1.20"}
SELL = {"success": True}
# 真实可用的 1x1 PNG data URI（避免占位 URL）；用于验证头像字段透传
AVATAR_DATA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAM0lEQVR4nO3OMQEAMAjEwKdiq7Oi2IsMlouBXN3XP4udzTkAAAAAAAAAAAAAAAAAAECSDAGOA1nLQxGCAAAAAElFTkSuQmCC"
PAGE = """<!DOCTYPE html><html><body>
<script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_sbsAccountName='Azurer0xy'; window.g_sbsAccountAvatar='__AVATAR__';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
  wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam Market</h1></body></html>""".replace("__AVATAR__", AVATAR_DATA)

SELL_REQUESTS = []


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
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(SELL))
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def edge_executable():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Google\Chrome\Application\chrome.exe",
              r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"):
        if Path(p).exists():
            return p
    return None


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    check(manifest["manifest_version"] == 3, "manifest MV3")
    perms = set(manifest.get("permissions", []))
    check(perms == {"storage", "alarms", "downloads", "notifications"} and "activeTab" not in perms and "scripting" not in perms,
          "manifest 最小权限（storage/alarms/downloads/notifications，无 activeTab/scripting）")
    hosts = set(manifest.get("host_permissions", []))
    check(hosts == {"*://steamcommunity.com/*", "https://api.skinport.com/*",
                    "https://market.csgo.com/*", "https://api.waxpeer.com/*",
                    "https://open.er-api.com/*", "https://api.csqaq.com/*",
                    "https://open.steamdt.com/*", "https://raw.githubusercontent.com/*",
                    "https://api.github.com/*", "https://github.com/*",
                    "https://objects.githubusercontent.com/*"},
          "host_permissions 仅 Steam + 三个公开批量价源 + 汇率 + 倒余额行情 + GitHub 更新")
    check(all((ROOT / v).exists() for v in manifest["icons"].values()), "工具栏图标 16/48/128 齐全")
    check(any(cs.get("world") == "MAIN" for cs in manifest["content_scripts"]), "content script 注入 MAIN world")

    with tempfile.TemporaryDirectory(prefix="sbs-ext-") as profile, sync_playwright() as p:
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
        page.wait_for_timeout(1800)

        host = page.locator("#__sbs_host__")
        check(host.count() == 1, "真实浏览器加载扩展并注入面板 DOM")
        check(page.evaluate("window.SteamSeller && window.SteamSeller.meta.version") == manifest["version"],
              "引擎暴露 window.SteamSeller 版本与 manifest 一致")
        check("已登录" in host.locator("css=#status").inner_text(), "登录态/钱包/手续费展示")
        check(host.locator("css=#status .nm").inner_text() == "Azurer0xy", "状态卡显示已登录账号名称")
        check("data:image/png" in (host.locator("css=#ava").get_attribute("src") or ""),
              "状态卡显示已登录账号头像")
        host.locator("css=#fab").click()
        page.wait_for_timeout(300)
        host.locator("css=#filterbtn").evaluate("el=>el.click()")  # v1.0.9：展开抽屉以操作定价/开关
        page.wait_for_timeout(120)

        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_timeout(700)
        check("抓到 1 件可售物品" in host.locator("css=#log").inner_text(), "抓库存（过滤不可售）")
        check(host.locator("css=#pickarea").is_visible(), "抓库存后显示物品堆叠网格")
        check(host.locator("css=.card").count() == 1, "堆叠网格渲染 1 张物品卡")
        check(host.locator("css=#kindcnt").inner_text() == "1", "堆叠计数：1 种")
        check(host.locator("css=#itemcnt").inner_text() == "1", "堆叠计数：1 件")
        check(not host.locator("css=.card .sellone").first.is_enabled(), "无底价时单种出售按钮禁用")
        check(host.locator("css=#sellsel").count() == 1 and host.locator("css=#sellsel").is_disabled(),
              "「一键出售选中」按钮存在且未勾选时禁用")

        host.locator("css=#price").evaluate("el=>el.click()")
        page.wait_for_timeout(1200)
        check("1/1 件有市场价" in host.locator("css=#log").inner_text(), "抓底价（$1.15→115 最小单位）")
        check(host.locator("css=.card .sellone").first.is_enabled(), "有底价后启用单种出售按钮")
        check(host.locator("css=#selall").count() == 1, "多选控件（全选）存在")
        check(host.locator("css=#under").input_value() == "0", "默认压价=0（跟随市场最低价）")
        check("跟随市场最低价" in host.locator("css=#mode option").first.inner_text(),
              "默认定价模式文案为跟随市场最低价")

        host.locator("css=#pricingbtn").click()
        page.wait_for_timeout(200)
        host.locator("css=#preview").click()
        page.wait_for_timeout(300)
        check("预览完成" in host.locator("css=#log").inner_text(), "预览定价（不提交）")
        check(page.evaluate("window.__SBS_XSS__ === undefined")
              and host.locator("css=#sum img").count() == 0, "物品名 HTML 被转义（无 XSS）")

        # 固定到手价模式
        host.locator("css=#mode").select_option("fixed")
        host.locator("css=#preview").click()
        page.wait_for_timeout(250)
        check("预览完成" in host.locator("css=#log").inner_text(), "固定到手价模式可用")
        host.locator("css=#mode").select_option("undercut")

        # v1.5：关闭出售二级面板，再点卡片出售 → 确认上架窗
        page.keyboard.press("Escape")
        page.wait_for_timeout(150)
        host.locator("css=.card .sellone").first.click()
        page.wait_for_timeout(200)
        check(host.locator("css=#cmask:not(.hidden)").count() == 1 and
              host.locator("css=#cfmok").is_enabled(), "出售前弹出确认上架窗")
        host.locator("css=#cfmok").click()
        page.wait_for_timeout(1600)
        log = host.locator("css=#log").inner_text()
        check("成功 1" in log and "失败 0" in log, "单种出售提交到 /sellitem")
        check(len(SELL_REQUESTS) == 1 and "sessionid=TESTSESSION" in SELL_REQUESTS[0],
              "提交携带有效 sessionid 且只提交 1 次")

        # UI 风格断言（Steam 视觉语言，Shadow DOM 内计算样式）
        def css(sel, prop):
            return host.locator(f"css={sel}").first.evaluate(
                "(el, p) => getComputedStyle(el)[p]", prop)
        check("linear-gradient" in css("#stop", "backgroundImage"),
              "UI: 停止按钮 Steam 渐变样式")
        check(css("#inv", "borderRadius") == "2px" and css("#inv", "backgroundColor") != "",
              "UI: 普通按钮紧凑方角样式")
        check(css(".hd2", "color") == "rgb(219, 233, 245)",
              "UI: 分区标题浅蓝正文 + 蓝色左边线")
        check(css(".panel", "borderRadius") == "3px", "UI: 面板方正小圆角")
        check("Segoe UI" in css(".panel", "fontFamily") or "PingFang SC" in css(".panel", "fontFamily"), "UI: 现代系统字体栈")
        check(css(".fab", "borderRadius") == "7px", "UI: 悬浮球小圆角方块")

        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
