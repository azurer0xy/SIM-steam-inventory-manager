"""生成 README 界面截图：真实扩展 + mock Steam 数据，输出紧凑宽度（480px）。

产出（docs/screenshots/）：
  - panel_main.png / panel_main_en.png          主面板：状态卡、物品网格、定价条
  - panel_filter.png / panel_filter_en.png      筛选与定价抽屉
  - panel_confirm.png / panel_confirm_en.png    确认上架弹窗（逐行改价）

运行：xvfb-run -a python3 /tmp/pwrun.py extension/tests/make_readme_screenshots.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from PIL import Image
import json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
REPO = ROOT.parent
OUT = REPO / "docs" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)
EXT = str(ROOT)
TARGET_W = 520


def desc(cid, name, icon, wear=None, fee=0.10):
    return {"classid": cid, "instanceid": "1", "marketable": 1,
            "market_hash_name": name, "market_fee": fee,
            "icon_url": f"https://example.invalid/icons/{icon}.svg",
            "tags": ([{"category": "wearcategory", "name": wear}] if wear else [])}


def make_descs(lang):
    ft = "Field-Tested" if lang == "en" else "略有磨损"
    fn = "Factory New" if lang == "en" else "崭新出厂"
    return [
        desc("1", "AK-47 | Redline (Field-Tested)", "ak", ft),
        desc("2", "AWP | Asiimov (Field-Tested)", "awp", ft),
        desc("3", "Kilowatt Case", "kw"),
        desc("4", "Fever Case", "fever"),
        desc("5", "Sticker | NAVI (Holo) | Copenhagen 2024", "sticker"),
        desc("6", "Glock-18 | Fade (Factory New)", "glock", fn),
    ]
ASSETS = (
    [{"assetid": f"ak{i}", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(3)]
    + [{"assetid": "awp1", "classid": "2", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1}]
    + [{"assetid": f"kw{i}", "classid": "3", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(4)]
    + [{"assetid": f"fv{i}", "classid": "4", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(3)]
    + [{"assetid": f"st{i}", "classid": "5", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(2)]
    + [{"assetid": f"gl{i}", "classid": "6", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(2)]
)
INV = {"success": True, "descriptions": make_descs("zh"), "assets": ASSETS}
PRICES = {
    "AK-47 | Redline (Field-Tested)": 1250,
    "AWP | Asiimov (Field-Tested)": 5820,
    "Kilowatt Case": 890,
    "Fever Case": 315,
    "Sticker | NAVI (Holo) | Copenhagen 2024": 640,
    "Glock-18 | Fade (Factory New)": 98000,
}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0,
wallet_balance:23756};
document.cookie='sessionid=TESTSESSION';</script>
<h1 style="font-family:sans-serif;color:#8f98a0">Steam Community Market (demo)</h1></body></html>"""

ICON_COLORS = {
    "ak": ("#d94126", "#7a1f10"), "awp": ("#3b7bd4", "#16325f"),
    "kw": ("#e8c14a", "#8a6a12"), "fever": ("#d4549a", "#6d1f4d"),
    "sticker": ("#54b86a", "#1f5c30"), "glock": ("#a86ad4", "#4d1f6d"),
}


def icon_svg(icon):
    c1, c2 = ICON_COLORS.get(icon, ("#666", "#333"))
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">'
            f'<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
            f'<stop offset="0" stop-color="{c1}"/><stop offset="1" stop-color="{c2}"/>'
            f'</linearGradient></defs>'
            f'<rect width="96" height="96" rx="10" fill="url(#g)"/>'
            f'<rect x="14" y="30" width="68" height="16" rx="4" fill="#ffffff" opacity="0.85"/>'
            f'<rect x="22" y="54" width="52" height="10" rx="3" fill="#ffffff" opacity="0.55"/>'
            f'</svg>')


def handler(route):
    from urllib.parse import unquote
    u = route.request.url
    if "/inventory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        name = unquote(u.split("market_hash_name=")[1].split("&")[0])
        units = PRICES.get(name)
        if units is not None:
            body = {"success": True, "lowest_price": f"${units/100:.2f}"}
            return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/icons/" in u:
        icon = u.rsplit("/icons/", 1)[1].split(".")[0].split("?")[0]
        return route.fulfill(status=200, content_type="image/svg+xml", body=icon_svg(icon))
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def compact_save(src, dst, max_w=TARGET_W):
    dst = Path(str(dst) + ".png") if not Path(dst).suffix else Path(dst)
    im = Image.open(src)
    if im.width > max_w:
        h = round(im.height * max_w / im.width)
        im = im.resize((max_w, h), Image.LANCZOS)
    im.save(dst, optimize=True)
    src.unlink()


def run_language(ctx, lang):
    INV["descriptions"] = make_descs(lang)
    page = ctx.new_page()
    page.route("**/*", handler)
    if lang == "en":
        page.add_init_script("try{localStorage.setItem('sim_lang','en')}catch(e){}")
    page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
    page.wait_for_timeout(1500)
    host = page.locator("#__sbs_host__")
    host.locator("css=#fab").click()
    page.wait_for_timeout(300)

    def scroll_panel(top=True):
        page.evaluate("""(top) => {
          const h = document.querySelector('#__sbs_host__');
          const b = h && h.shadowRoot && h.shadowRoot.querySelector('.panel .body');
          if (b) b.scrollTop = top ? 0 : b.scrollHeight;
        }""", top)

    def shot_panel(name, top=True):
        scroll_panel(top)
        page.wait_for_timeout(200)
        r = page.evaluate("""() => {
          const h = document.querySelector('#__sbs_host__');
          const p = h && h.shadowRoot && h.shadowRoot.querySelector('.panel');
          if (!p) return null;
          const r = p.getBoundingClientRect();
          return {x:r.x, y:r.y, width:r.width, height:r.height};
        }""")
        assert r and r["width"] > 0, "面板未打开: " + str(r)
        clip = {"x": max(r["x"], 0), "y": max(r["y"], 0),
                "width": min(r["width"], 1280), "height": min(r["height"], 900)}
        tmp = OUT / (".tmp-" + name + ".png")
        page.screenshot(path=str(tmp), clip=clip)
        compact_save(tmp, OUT / name)

    def shot_el(selector, name):
        tmp = OUT / (".tmp-" + name + ".png")
        host.locator(selector).screenshot(path=str(tmp))
        compact_save(tmp, OUT / name)

    suffix = "_en" if lang == "en" else ""
    # 自动流程：打开库存页 -> 抓库存 -> 抓底价
    host.locator("css=#inv").evaluate("el=>el.click()")
    page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.card').length >= 6", timeout=12000)
    host.locator("css=#price").evaluate("el=>el.click()")
    page.wait_for_function(
        "() => { const h=document.querySelector('#__sbs_host__').shadowRoot;"
        " const els=[...h.querySelectorAll('.card .pr')];"
        " return els.length >= 6 && els.every(e => /\\$/.test(e.innerText)); }",
        timeout=15000)
    page.wait_for_timeout(300)

    # 1) 主面板
    shot_panel("panel_main" + suffix)
    print("shot main", lang)

    # 2) 筛选与定价抽屉
    host.locator("css=#filterbtn").click()
    page.wait_for_timeout(200)
    host.locator("css=#catfilter").evaluate(
        "el=>{el.value='case';el.dispatchEvent(new Event('change',{bubbles:true}))}")
    page.wait_for_timeout(300)
    shot_panel("panel_filter" + suffix)
    print("shot filter", lang)

    # 3) 确认上架弹窗（显示批量压价与逐行改价）
    host.locator("css=#catfilter").evaluate(
        "el=>{el.value='all';el.dispatchEvent(new Event('change',{bubbles:true}))}")
    page.wait_for_timeout(200)
    host.locator("css=#drawerclose").click()
    page.wait_for_timeout(150)
    host.locator("css=#underamt").fill("0.05")
    host.locator("css=#underamt").press("Tab")
    page.wait_for_timeout(150)
    host.locator("css=#selall").click()
    host.locator("css=#sellsel").click()
    page.wait_for_timeout(250)
    assert host.locator("css=#cmask:not(.hidden)").count() == 1, "确认弹窗未打开"
    shot_el("css=#cmask .cbox", "panel_confirm" + suffix)
    print("shot confirm", lang)
    host.locator("css=#cfmcancel").click()
    page.close()


POPUP_CATALOG = """<script>window.g_rgAppContextData = {
  "730": {"appid": 730, "name": "Counter-Strike 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 15}}},
  "753": {"appid": 753, "name": "Steam Trading Cards",
          "rgContexts": {"6": {"id": "6", "name": "Steam Trading Cards", "asset_count": 6}}}
};</script>"""


def shot_popup(lang):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        pg = browser.new_page(viewport={"width": 330, "height": 300}, device_scale_factor=2)
        locale_js = "zh-CN" if lang == "zh" else "en-US"
        pg.add_init_script(f"""(() => {{
          Object.defineProperty(navigator, 'language', {{ get: () => '{locale_js}' }});
          window.chrome = {{ runtime: {{ getManifest: () => ({{version:'1.3', version_name:'1.3 Beta'}}) }} }};
          window.fetch = () => Promise.resolve({{
            ok: true,
            text: () => Promise.resolve(`{POPUP_CATALOG}`)
          }});
        }})();""")
        pg.goto((ROOT / "popup.html").as_uri(), wait_until="load")
        pg.wait_for_timeout(300)
        tmp = OUT / (".tmp-popup-" + lang + ".png")
        pg.screenshot(path=str(tmp), full_page=True)
        compact_save(tmp, OUT / ("popup" + ("" if lang == "zh" else "_en") + ".png"), max_w=330)
        print("shot popup", lang)
        browser.close()


def main():
    with sync_playwright() as p:
        for lang in ("zh", "en"):
            with tempfile.TemporaryDirectory(prefix="shot-ext-") as profile:
                ctx = p.chromium.launch_persistent_context(
                    user_data_dir=profile, headless=True,
                    viewport={"width": 1280, "height": 900}, device_scale_factor=2,
                    args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}",
                          "--no-sandbox"])
                run_language(ctx, lang)
                ctx.close()
    shot_popup("zh")
    shot_popup("en")


if __name__ == "__main__":
    main()