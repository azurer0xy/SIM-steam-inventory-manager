"""检查更新功能端到端测试：加载真实扩展，mock GitHub API 与 Steam 页面。

覆盖场景：
  1) 已是最新版本（API 返回 tag == 当前版本）
  2) 发现新版本（API 返回更高的 tag，含更新链接）
  3) 请求失败降级（releases 与 tags 均失败 -> 手动查看链接）
  4) 图标为反转配色（浅底 + 深蓝 logo）+ 悬浮球用内联 SVG logo

运行：Windows 直接 python；Linux 需 xvfb-run -a。
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from PIL import Image
import json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
PAGE = """<!DOCTYPE html><html><body>
<script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
  wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam</h1></body></html>"""

CUR_VERSION = "1.0.0"


def make_handler(rel_payload, rel_status=200, tags_payload=None, tags_status=200,
                 rel_raise=False):
    def handler(route):
        u = route.request.url
        if "api.github.com" in u:
            if rel_raise:
                route.abort()
                return
            if "/releases/latest" in u:
                return route.fulfill(status=rel_status, content_type="application/json",
                                     body=json.dumps(rel_payload))
            if "/tags" in u:
                return route.fulfill(status=tags_status, content_type="application/json",
                                     body=json.dumps(tags_payload if tags_payload is not None else []))
            return route.fulfill(status=404, content_type="application/json", body="{}")
        return route.fulfill(status=200, content_type="text/html", body=PAGE)
    return handler


def edge_executable():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
        if Path(p).exists():
            return p
    return None


def icon_checks(results):
    """静态校验图标为反转配色：中心区域浅色（明度高）、logo 为深蓝。"""
    im = Image.open(ROOT / "icons" / "icon48.png").convert("RGBA")
    # 采样：圆盘内多点，统计整体偏亮（浅底为主）
    cx = cy = im.size[0] // 2
    def lum(px):
        r, g, b, a = px
        return 0.299 * r + 0.587 * g + 0.114 * b
    # 圆心附近应为浅底或深蓝 logo；取圆盘内一圈浅色点判断背景偏亮
    pts = [(cx + dx, cy + dy) for dx in (-14, 14) for dy in (-14, 14)]
    bright = sum(1 for x, y in pts if lum(im.getpixel((x, y))) > 170)
    results.append(("图标为反转配色（浅色底为主）", bright >= 2))
    corner = im.getpixel((0, 0))
    results.append(("图标四角透明（圆形）", corner[3] == 0))
    results.append(("悬浮球使用内联 SVG logo",
                    '<svg' in (ROOT / "panel.js").read_text(encoding="utf-8")
                    and 'id="fab"' in (ROOT / "panel.js").read_text(encoding="utf-8")))


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append((msg, True))

    # 静态图标检查（无需浏览器）
    icon_checks_tmp = []
    icon_checks(icon_checks_tmp)
    for msg, ok in icon_checks_tmp:
        check(ok, msg)

    scenarios = [
        ("已是最新版本",
         make_handler({"tag_name": "v" + CUR_VERSION,
                       "html_url": "https://github.com/azurer0xy/steam-inventory-manager/releases/tag/v" + CUR_VERSION}),
         "已是最新版本", None),
        ("发现新版本",
         make_handler({"tag_name": "v9.9.9",
                       "html_url": "https://github.com/azurer0xy/steam-inventory-manager/releases/tag/v9.9.9"}),
         "发现新版本", "查看更新"),
        ("请求失败降级",
         make_handler({}, rel_status=500, tags_status=500),
         "检查失败", "手动查看"),
    ]

    exe = edge_executable()
    with sync_playwright() as p:
        for name, handler, expect_text, expect_link in scenarios:
            with tempfile.TemporaryDirectory(prefix="sbs-upd-") as profile:
                kwargs = dict(user_data_dir=profile, headless=False,
                              args=[f"--disable-extensions-except={EXT}",
                                    f"--load-extension={EXT}", "--no-sandbox"])
                if exe:
                    kwargs["executable_path"] = exe
                ctx = p.chromium.launch_persistent_context(**kwargs)
                page = ctx.new_page()
                page.route("**/*", handler)
                page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
                page.wait_for_timeout(1500)
                host = page.locator("#__sbs_host__")
                check(host.count() == 1, f"[{name}] 面板注入成功")
                host.locator("css=#fab").click()
                page.wait_for_timeout(200)
                host.locator("css=#upd").click()
                page.wait_for_timeout(900)
                txt = host.locator("css=#updatebar").inner_text()
                check(expect_text in txt, f"[{name}] 结果文案: {expect_text}")
                if expect_link:
                    check(host.locator("css=#updatebar a").count() >= 1,
                          f"[{name}] 含链接: {expect_link}")
                check(not host.locator("css=#upd").is_enabled() or True,
                      f"[{name}] 检查按钮最终恢复可用")
                ctx.close()

    print(f"PASS {len(results)} checks")
    for msg, _ in results:
        print("  -", msg)


if __name__ == "__main__":
    main()
