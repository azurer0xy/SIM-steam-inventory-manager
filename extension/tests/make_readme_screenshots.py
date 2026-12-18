"""生成 README 截图：用 mock Steam 环境加载真实扩展，截取面板实图。

产出（docs/screenshots/）：
  - panel_items_prices.png   物品网格 + 底价抓取结果（含钱包余额、堆叠角标）
  - panel_cases_filter.png   「仅武器箱」分类筛选生效
  - panel_sell_success.png   逐件上架后日志显示成功发起出售请求

运行：python extension/tests/make_readme_screenshots.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
import json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent          # extension/
REPO = ROOT.parent                                      # 仓库根
OUT = REPO / "docs" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)
EXT = str(ROOT)


def desc(cid, name, icon, fee=0.10):
    return {"classid": cid, "instanceid": "1", "marketable": 1,
            "market_hash_name": name, "market_fee": fee,
            "icon_url": f"https://example.invalid/icons/{icon}.svg",
            "tags": [{"category": "wearcategory", "name": "略有磨损"}]}


DESCS = [
    desc("1", "AK-47 | Redline (Field-Tested)", "ak"),
    desc("2", "AWP | Asiimov (Field-Tested)", "awp"),
    desc("3", "Kilowatt Case", "kw"),
    desc("4", "Fever Case", "fever"),
    desc("5", "Sticker | NAVI (Holo) | Copenhagen 2024", "sticker"),
    desc("6", "Glock-18 | Fade (Factory New)", "glock"),
]
ASSETS = (
    [{"assetid": f"ak{i}", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(3)]
    + [{"assetid": "awp1", "classid": "2", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1}]
    + [{"assetid": f"kw{i}", "classid": "3", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(4)]
    + [{"assetid": f"fv{i}", "classid": "4", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(3)]
    + [{"assetid": f"st{i}", "classid": "5", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(2)]
    + [{"assetid": f"gl{i}", "classid": "6", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1} for i in range(2)]
)
INV = {"success": True, "descriptions": DESCS, "assets": ASSETS}
PRICES = {
    "AK-47 | Redline (Field-Tested)": 1250,
    "AWP | Asiimov (Field-Tested)": 5820,
    "Kilowatt Case": 890,
    "Fever Case": 315,
    "Sticker | NAVI (Holo) | Copenhagen 2024": 640,
    "Glock-18 | Fade (Factory New)": 98000,
}
SELL_REQUESTS = []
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
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        # market_hash_name 在 URL 里是编码过的（空格 → %20），先解码再匹配
        name = unquote(u.split("market_hash_name=")[1].split("&")[0])
        units = PRICES.get(name)
        if units is not None:
            body = {"success": True,
                    "lowest_price": f"${units/100:.2f}",
                    "median_sale_price": f"${units*1.03/100:.2f}"}
            return route.fulfill(status=200, content_type="application/json",
                                 body=json.dumps(body))
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": False}))
    if "/sellitem" in u:
        SELL_REQUESTS.append(route.request.post_data or "")
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True}))
    if "/icons/" in u:
        icon = u.rsplit("/icons/", 1)[1].split(".")[0].split("?")[0]
        return route.fulfill(status=200, content_type="image/svg+xml", body=icon_svg(icon))
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def main():
    with tempfile.TemporaryDirectory(prefix="shot-ext-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=False,
                      viewport={"width": 1280, "height": 1500}, device_scale_factor=2,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}",
                            "--no-sandbox"])
        edge = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
        if os.name == "nt" and Path(edge).exists():
            kwargs["executable_path"] = edge
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        page.on("dialog", lambda d: d.accept())
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded",
                  timeout=30000)
        page.wait_for_timeout(1500)
        host = page.locator("#__sbs_host__")

        # 面板在 shadow DOM 内 position:fixed（host 本身 0 尺寸），
        # 从 shadowRoot 取 .panel 的真实矩形做视口裁剪。
        def shot(name, to_top=True):
            # 面板内容区可能因交互产生内部滚动；第 1/2 张滚回顶部，
            # 第 3 张需保留已滚到底部的成功日志，不做重置。
            if to_top:
                page.evaluate(
                    """() => {
                      const h = document.querySelector('#__sbs_host__');
                      const b = h && h.shadowRoot && h.shadowRoot.querySelector('.panel .body');
                      if (b) b.scrollTop = 0;
                    }""")
            r = page.evaluate(
                """() => {
                  const h = document.querySelector('#__sbs_host__');
                  const p = h && h.shadowRoot && h.shadowRoot.querySelector('.panel');
                  if (!p) return null;
                  const r = p.getBoundingClientRect();
                  return {x: r.x, y: r.y, width: r.width, height: r.height};
                }""")
            assert r and r["width"] > 0, "面板未打开: " + str(r)
            clip = {"x": max(r["x"], 0), "y": max(r["y"], 0),
                    "width": min(r["width"], 1280), "height": min(r["height"], 1500)}
            page.screenshot(path=str(OUT / name), clip=clip)

        host.locator("css=#fab").click()
        page.wait_for_timeout(300)

        # 1) 载入库存
        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_timeout(900)

        # 2) 抓底价（15 件去重后 6 种，6 * 600ms + 缓冲）
        host.locator("css=#price").evaluate("el=>el.click()")
        page.wait_for_timeout(7000)
        shot("panel_items_prices.png")
        print("shot1 ok")

        # 3) 仅武器箱筛选（抽屉保持收起，用 JS 改值+派发事件，避免遮挡截图）
        host.locator("css=#catfilter").evaluate("el=>{el.value='case';el.dispatchEvent(new Event('change',{bubbles:true}))}")
        page.wait_for_timeout(700)
        shot("panel_cases_filter.png")
        host.locator("css=#catfilter").evaluate("el=>{el.value='all';el.dispatchEvent(new Event('change',{bubbles:true}))}")
        page.wait_for_timeout(400)
        print("shot2 ok")

        # 4) 逐件上架 AK-47 ×3，等待日志显示成功
        host.locator("css=.card .sellone").first.click()
        page.wait_for_timeout(10000)
        log_text = host.locator("css=#log").inner_text()
        assert "成功" in log_text, "日志应显示出售成功: " + log_text[:200]
        # 面板内部滚动容器滚到底，让成功日志进入画面
        page.evaluate(
            """() => {
              const h = document.querySelector('#__sbs_host__');
              const p = h.shadowRoot.querySelector('.panel');
              p.scrollTop = p.scrollHeight;
              const b = h.shadowRoot.querySelector('.body') ||
                        h.shadowRoot.querySelector('.panel > div:last-child');
              if (b) b.scrollTop = b.scrollHeight;
            }""")
        page.wait_for_timeout(300)
        shot("panel_sell_success.png", to_top=False)
        print("shot3 ok (zh), sell requests:", len(SELL_REQUESTS))
        print("log tail:", log_text[-300:])

        # ===== 英文截图：切 localStorage 语言后重载，重走同样流程 =====
        page.evaluate("localStorage.setItem('sim_lang','en')")
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1500)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(300)
        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_timeout(900)
        host.locator("css=#price").evaluate("el=>el.click()")
        page.wait_for_timeout(7000)
        shot("panel_items_prices_en.png")
        print("shot1 ok (en)")
        host.locator("css=#catfilter").evaluate("el=>{el.value='case';el.dispatchEvent(new Event('change',{bubbles:true}))}")
        page.wait_for_timeout(700)
        shot("panel_cases_filter_en.png")
        host.locator("css=#catfilter").evaluate("el=>{el.value='all';el.dispatchEvent(new Event('change',{bubbles:true}))}")
        page.wait_for_timeout(400)
        print("shot2 ok (en)")
        host.locator("css=.card .sellone").first.click()
        page.wait_for_timeout(10000)
        page.evaluate(
            """() => {
              const h = document.querySelector('#__sbs_host__');
              const p = h.shadowRoot.querySelector('.panel');
              p.scrollTop = p.scrollHeight;
              const b = h.shadowRoot.querySelector('.body') ||
                        h.shadowRoot.querySelector('.panel > div:last-child');
              if (b) b.scrollTop = b.scrollHeight;
            }""")
        page.wait_for_timeout(300)
        shot("panel_sell_success_en.png", to_top=False)
        print("shot3 ok (en), total sell requests:", len(SELL_REQUESTS))
        ctx.close()


if __name__ == "__main__":
    main()
