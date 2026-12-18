"""已登录账号展示端到端测试：名称 + 头像 + 加载失败降级 + DOM 提取兜底。

运行：Windows 直接 python；Linux 需 xvfb-run -a。
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
AVATAR_DATA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAM0lEQVR4nO3OMQEAMAjEwKdiq7Oi2IsMlouBXN3XP4udzTkAAAAAAAAAAAAAAAAAAECSDAGOA1nLQxGCAAAAAElFTkSuQmCC"

# 场景1：全局变量注入（正常头像）
PAGE_INJECT = f"""<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_sbsAccountName='Azurer0xy'; window.g_sbsAccountAvatar='{AVATAR_DATA}';
window.g_rgWalletInfo={{wallet_currency_code:1,wallet_fee_percent:0.05,
  wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0}};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock</h1></body></html>"""

# 场景2：注入一个必然加载失败的头像 URL -> 应降级首字母占位
PAGE_FAIL = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_sbsAccountName='FallbackUser'; window.g_sbsAccountAvatar='https://127.0.0.1:9/none.png';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
  wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock</h1></body></html>"""

# 场景3：无全局注入，从 Steam 顶部导航 DOM 提取头像与名称
PAGE_DOM = """<!DOCTYPE html><html><body>
<div class="user_avatar"><img src="https://avatars.example.com/me.jpg"><span class="username">DomUser</span></div>
<script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
  wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock</h1></body></html>"""


def make_handler(page_html):
    def handler(route):
        u = route.request.url
        if "/inventory/" in u or "/priceoverview" in u or "/sellitem" in u:
            return route.fulfill(status=200, content_type="application/json", body="{}")
        return route.fulfill(status=200, content_type="text/html", body=page_html)
    return handler


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    scenarios = [
        # (名称, html, 期望名称, 头像img是否可见, 是否期望首字母占位可见)
        ("全局注入-正常头像", PAGE_INJECT, "Azurer0xy", True, False),
        ("头像加载失败降级", PAGE_FAIL, "FallbackUser", False, True),
        ("DOM 兜底提取", PAGE_DOM, "DomUser", False, True),
    ]

    with sync_playwright() as p:
        for name, html, expect_name, has_img, expect_fallback in scenarios:
            with tempfile.TemporaryDirectory(prefix="sbs-acct-") as profile:
                kwargs = dict(user_data_dir=profile, headless=True,
                              args=[f"--disable-extensions-except={EXT}",
                                    f"--load-extension={EXT}", "--no-sandbox"])
                edge = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
                if os.name == "nt" and Path(edge).exists():
                    kwargs["executable_path"] = edge
                ctx = p.chromium.launch_persistent_context(**kwargs)
                page = ctx.new_page()
                page.route("**/*", make_handler(html))
                page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
                page.wait_for_timeout(1500)
                host = page.locator("#__sbs_host__")
                nm = host.locator("css=#status .nm").inner_text()
                check(nm == expect_name, f"[{name}] 账号名称: {expect_name} (实际 {nm})")
                img = host.locator("css=#ava")
                img_hidden = (img.count() == 1 and
                              img.evaluate("(e)=>e.style.display") == "none")
                check((not img_hidden) == has_img, f"[{name}] 头像 img 显示状态符合预期")
                fb = host.locator("css=#avafb")
                fb_shown = fb.count() == 1 and fb.evaluate("(e)=>getComputedStyle(e).display") == "flex"
                check(fb_shown == expect_fallback, f"[{name}] 首字母占位显示状态符合预期")
                ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
