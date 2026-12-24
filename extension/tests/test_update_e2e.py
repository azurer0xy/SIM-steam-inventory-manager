"""检查更新功能端到端测试：加载真实扩展，mock GitHub API / version.json 与 Steam 页面。

覆盖场景：
  1) 当前为 1.4 正式版：模拟线上 version.json 仍为旧版 v1.3，判定当前高于已发布版本
  1b) 发现更高正式版 / 更高预发行版：分别显示更新链接与预发行警告
  3) version.json 失败 -> Releases 列表兜底（包含预发行版并正确比较语义版本）
  4) version.json + Releases 均失败（API 403 限流）-> Tags 兜底并选出最高版本
  5) 全部失败 -> 手动查看链接，按钮恢复可用
  6) 英文界面预发行提示完整本地化，无残留中文
  7) 静态图标体系校验
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from PIL import Image
import json, os, re, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
PAGE = """<!DOCTYPE html><html><body>
<script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
  wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam</h1></body></html>"""
MANIFEST = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
VERSION_META = json.loads((ROOT.parent / "version.json").read_text(encoding="utf-8"))
CUR_VERSION = MANIFEST["version"]
CJK = re.compile(r"[\u4e00-\u9fff]")


def make_handler(raw=None, raw_status=200, releases=None, rel_status=200,
                 tags=None, tags_status=200, seen=None):
    def handler(route):
        u = route.request.url
        if seen is not None:
            seen.append(u)
        if "raw.githubusercontent.com" in u:
            if raw_status != 200:
                return route.fulfill(status=raw_status, content_type="application/json", body="{}")
            return route.fulfill(status=200, content_type="application/json",
                                 body=json.dumps(raw if raw is not None else {}))
        if "api.github.com" in u and "/releases" in u:
            if rel_status != 200:
                return route.fulfill(status=rel_status, content_type="application/json", body="{}")
            return route.fulfill(status=200, content_type="application/json",
                                 body=json.dumps(releases if releases is not None else []))
        if "api.github.com" in u and "/tags" in u:
            if tags_status != 200:
                return route.fulfill(status=tags_status, content_type="application/json", body="{}")
            return route.fulfill(status=200, content_type="application/json",
                                 body=json.dumps(tags if tags is not None else []))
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
    sizes = (16, 32, 48, 64, 128, 256)
    ok_all = all((ROOT / "icons" / f"icon{s}.png").exists() for s in sizes)
    results.append(("icons/ 全套尺寸图标存在（16~256）", ok_all))
    im = Image.open(ROOT / "icons" / "icon128.png").convert("RGBA")
    results.append(("icon128 为正方形位图", im.size[0] == im.size[1] and im.size[0] == 128))
    refs = json.dumps(MANIFEST.get("icons", {})) + json.dumps(
        (MANIFEST.get("action") or {}).get("default_icon", {}))
    results.append(("manifest 引用 icons/ 图标",
                    all(f"icons/icon{s}.png" in refs for s in (16, 48, 128))))
    src = (ROOT / "panel.js").read_text(encoding="utf-8")
    results.append(("悬浮球使用提取图标（base64 PNG data URI）",
                    'class="fab"' in src and 'data:image/png;base64,' in src))


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append((msg, True))

    # 静态检查
    check(CUR_VERSION == "1.5.2", "manifest 版本为 1.5.2: " + CUR_VERSION)
    check(MANIFEST.get("version_name") == "1.5.2", "manifest version_name 为 1.5.2")
    check(VERSION_META.get("version") == "1.5.2" and VERSION_META.get("tag") == "v1.5.2"
          and VERSION_META.get("prerelease") is False
          and (VERSION_META.get("stable") or {}).get("tag") == "v1.5.2",
          "version.json 指向 v1.5.2 正式版")
    panel_src = (ROOT / "panel.js").read_text(encoding="utf-8")
    bg_src = (ROOT / "background.js").read_text(encoding="utf-8")
    check("sim:check-update" in panel_src and "sim:download-update" in panel_src,
          "检查更新/下载更新通过 background 消息")
    check("raw.githubusercontent.com/" in bg_src and "azurer0xy/SIM-steam-inventory-manager" in bg_src
          and "api.github.com/repos/" in bg_src,
          "background 使用 raw version.json + GitHub Releases/Tags 兜底")
    check("UPDATE_META_URL" not in panel_src and "/releases/latest" not in panel_src and "/releases/latest" not in bg_src,
          "面板不再直接 fetch version.json，也不使用忽略预发行版的 releases/latest")
    icon_tmp = []
    icon_checks(icon_tmp)
    for msg, ok in icon_tmp:
        check(ok, msg)

    meta_cur = {
        "version": "1.3", "tag": "v1.3", "prerelease": False,
        "url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.3",
        "stable": {"tag": "v1.3",
                   "url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.3"},
    }
    meta_new = {
        "version": "1.6", "tag": "v1.6", "prerelease": False,
        "url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.6",
        "stable": {"tag": "v1.6",
                   "url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.6"},
    }
    meta_same = {
        "version": "1.5.2", "tag": "v1.5.2", "prerelease": False,
        "url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.5.2",
        "stable": {"tag": "v1.5.2",
                   "url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.5.2"},
    }
    meta_new_pre = {
        "tag": "v1.6-beta", "prerelease": True,
        "url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.6-beta",
        "stable": {"tag": "v1.3",
                   "url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.3"},
    }
    releases_payload = [
        {"tag_name": "v1.3", "prerelease": False, "draft": False,
         "html_url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.3"},
        {"tag_name": "v1.6-beta", "prerelease": True, "draft": False,
         "html_url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v1.6-beta"},
        {"tag_name": "v9.9.9", "prerelease": False, "draft": True,
         "html_url": "https://github.com/azurer0xy/SIM-steam-inventory-manager/releases/tag/v9.9.9"},
    ]
    tags_payload = [{"name": "v1.9.9"}, {"name": "v1.10.0"}, {"name": "v1.3"}, {"name": "v1.1.4"}]

    scenarios = [
        # name, handler, lang, expects(list str in text), absent(list), expect_link, extra(fn(seen,text))
        ("当前正式版 1.5.2 高于已发布 v1.3", make_handler(raw=meta_cur), "zh",
         ["当前 v1.5.2 高于已发布版本", "v1.3"], ["已是最新"], False),
        ("当前正式版与最新发布一致", make_handler(raw=meta_same), "zh",
         ["已是最新版本", "v1.5.2"], [], False),
        ("发现更高正式版 1.6", make_handler(raw=meta_new), "zh",
         ["发现新版本", "v1.6", "查看更新"], ["预发行"], True),
        ("发现更高预发行版 v1.6-beta", make_handler(raw=meta_new_pre), "zh",
         ["发现预发行版", "v1.6-beta", "可能不稳定", "v1.3", "查看 →"], [], True),
        ("version.json失败→Releases兜底", make_handler(raw_status=404, releases=releases_payload), "zh",
         ["发现预发行版", "v1.6-beta", "v1.3"], ["已是最新", "v9.9.9"], True),
        ("Releases 403→Tags兜底选最高版本", make_handler(raw_status=404, rel_status=403, tags=tags_payload), "zh",
         ["发现新版本", "v1.10.0", "查看更新"], ["v1.9.9", "HTTP 403"], True),
        ("全部失败降级", make_handler(raw_status=500, rel_status=500, tags_status=500), "zh",
         ["检查失败", "手动查看"], [], True),
        ("英文预发行提示无残留中文", make_handler(raw=meta_new_pre), "en",
         ["Pre-release", "v1.6-beta", "may be unstable", "stable v1.3", "View →"], ["正式版"], True),
        ("英文当前正式版无残留中文", make_handler(raw=meta_cur), "en",
         ["Current v1.5.2 is ahead of published", "v1.3"], ["正式版"], False),
    ]

    exe = edge_executable()
    with sync_playwright() as p:
        for name, handler, lang, expects, absent, expect_link in scenarios:
            seen = []
            real_handler = handler
            def routing(route):
                # record URL before delegating
                seen.append(route.request.url)
                real_handler(route)
            with tempfile.TemporaryDirectory(prefix="sbs-upd-") as profile:
                kwargs = dict(user_data_dir=profile, headless=True,
                              args=[f"--disable-extensions-except={EXT}",
                                    f"--load-extension={EXT}", "--no-sandbox"])
                if exe:
                    kwargs["executable_path"] = exe
                ctx = p.chromium.launch_persistent_context(**kwargs)
                page = ctx.new_page()
                ctx.route("**/*", routing)
                if lang == "en":
                    page.add_init_script("try{localStorage.setItem('sim_lang','en')}catch(e){}")
                page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
                page.wait_for_timeout(1200)
                host = page.locator("#__sbs_host__")
                check(host.count() == 1, f"[{name}] 面板注入成功")
                ver_txt = host.locator("css=#ver").inner_text()
                check(ver_txt.strip() == "v1.5.2",
                      f"[{name}] 顶栏版本标识应为 v1.5.2，实际: {ver_txt!r}")
                host.locator("css=#fab").click()
                page.wait_for_timeout(200)
                host.locator("css=#setbtn").click()
                page.wait_for_timeout(120)
                host.locator("css=#upd").click()
                page.wait_for_function(
                    "() => { const b=document.querySelector('#__sbs_host__').shadowRoot.querySelector('#updatebar');"
                    " if(!b) return false; const t=b.innerText||'';"
                    " return t.length>0 && !t.includes('正在检查') && !t.includes('Checking'); }",
                    timeout=15000)
                txt = host.locator("css=#updatebar").inner_text()
                for exp in expects:
                    check(exp in txt, f"[{name}] 更新栏应包含 {exp!r}，实际: {txt!r}")
                for bad in absent:
                    check(bad not in txt, f"[{name}] 更新栏不应包含 {bad!r}，实际: {txt!r}")
                if expect_link:
                    check(host.locator("css=#updatebar a").count() >= 1,
                          f"[{name}] 更新栏包含链接")
                check(host.locator("css=#upd").is_enabled(),
                      f"[{name}] 检查按钮最终恢复可用")
                check(any("raw.githubusercontent.com/azurer0xy/SIM-steam-inventory-manager/main/version.json" in u
                          for u in seen), f"[{name}] 请求真实仓库的 version.json")
                if name.startswith("英文"):
                    log_txt = host.locator("css=#log").inner_text()
                    check(not CJK.search(txt), f"[{name}] 更新栏无中文: {txt!r}")
                    check(not CJK.search(log_txt), f"[{name}] 日志无中文: {log_txt!r}")
                if "Releases兜底" in name:
                    check(any("api.github.com/repos/azurer0xy/SIM-steam-inventory-manager/releases?per_page=100" in u
                              for u in seen), f"[{name}] Releases 列表端点使用真实仓库")
                if "Tags兜底" in name:
                    check(any("api.github.com/repos/azurer0xy/SIM-steam-inventory-manager/tags?per_page=100" in u
                              for u in seen), f"[{name}] Tags 兜底端点使用真实仓库")
                ctx.close()

    print(f"PASS {len(results)} checks")
    for msg, _ in results:
        print("  -", msg)


if __name__ == "__main__":
    main()