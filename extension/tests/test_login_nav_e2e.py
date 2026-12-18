"""登录/库存跳转端到端测试：真实浏览器加载扩展，mock Steam 页面。

通过劫持 window.open 捕获按钮传给新标签的 URL，验证：
  - 未登录（g_steamID=0）→ 打开 /login/home/?goto=<库存绝对URL>（登录后回跳库存）
  - 已登录 → 打开 /my/inventory/#<appid>_<contextid>
  - 切换游戏后库存锚点随所选 appid/contextid 变化
  - 用新标签打开（与用户自己打开路径一致），当前页不导航
  - 无 JS 异常

运行：python extension/tests/test_login_nav_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import os, tempfile, time

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)


def page_html(logged_in):
    sid = "76561198000000000" if logged_in else "0"
    return f"""<!DOCTYPE html><html><body><script>
window.g_steamID='{sid}';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={{wallet_currency_code:1,wallet_fee_percent:0.05,
wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0}};
document.cookie='sessionid=TESTSESSION';</script><h1>Mock Steam</h1></body></html>"""


def edge_executable():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
        if Path(p).exists():
            return p
    return None


def run_case(p, logged_in, appid="730", ctx="2"):
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    profile = tempfile.mkdtemp(prefix="login-ext-")
    context = None
    try:
        kwargs = dict(user_data_dir=profile, headless=False,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable() if os.name == "nt" else None
        if exe:
            kwargs["executable_path"] = exe
        context = p.chromium.launch_persistent_context(**kwargs)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        body = page_html(logged_in)
        page.route("**/*", lambda r: r.fulfill(status=200, content_type="text/html", body=body))
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1500)
        # 劫持 window.open：捕获按钮传给新标签的 URL，避免真实弹窗/路由干扰
        page.evaluate("""() => {
            window.__sbsOpenArgs = [];
            window.open = function (url, target, features) {
                window.__sbsOpenArgs.push({ url: url, target: target, features: features });
                return null;
            };
        }""")
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(200)
        btn = host.locator("css=#loginbtn")

        label = "打开所选游戏的库存页" if logged_in else "去 Steam 登录"
        check(btn.count() == 1 and label in btn.text_content(), f"按钮文案随登录态变化：{label}")

        if appid != "730" or ctx != "2":
            host.locator("css=#filterbtn").click()  # v1.0.8 自定义字段在筛选抽屉内
            page.wait_for_timeout(150)
            host.locator("css=#game").select_option("custom")
            host.locator("css=#appid").fill(appid)
            host.locator("css=#ctx").fill(ctx)

        original_url = page.url
        btn.evaluate("el=>el.click()")
        page.wait_for_timeout(400)
        opens = page.evaluate("window.__sbsOpenArgs")
        check(len(opens) == 1, f"应恰好打开一个新标签, 实际 {len(opens)}")
        url = opens[0]["url"]
        check(opens[0]["target"] == "_blank", "用 _blank 新标签打开（与用户自己打开一致）")
        inv_url = f"https://steamcommunity.com/my/inventory/#{appid}_{ctx}"

        if logged_in:
            check(url == inv_url, f"已登录 → 打开库存 {inv_url}, 实际 {url}")
        else:
            check("/login/home/" in url, f"未登录 → 打开 Steam 登录页, 实际 {url}")
            goto = parse_qs(urlparse(url).query).get("goto", [""])[0]
            check(goto == inv_url, f"登录页 goto 回跳库存绝对 URL 正确：{goto}")
        check(page.url == original_url, "当前页面保持不动（新标签打开，不销毁原页面）")
        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
    finally:
        if context:
            try:
                context.close()
            except Exception:
                pass
        # Windows 上浏览器进程释放文件句柄需要一点时间，清理失败不影响测试结论
        for _ in range(10):
            try:
                import shutil
                shutil.rmtree(profile)
                break
            except Exception:
                time.sleep(0.3)
    return results


def main():
    all_results = []
    with sync_playwright() as p:
        all_results += run_case(p, logged_in=True)
        all_results += run_case(p, logged_in=False)
        all_results += run_case(p, logged_in=True, appid="570", ctx="2")
    print(f"PASS {len(all_results)} checks")
    for r in all_results:
        print("  -", r)


if __name__ == "__main__":
    main()
