"""生成 v1.6 各界面与二级窗口截图（mock Steam，真实 Chromium）。
输出：screenshots/v1.6/*.png
运行：xvfb-run -a python extension/tests/make_v15_screenshots.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import parse_qs, urlparse
import json, tempfile, io
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent.parent
EXT = str(ROOT / "extension")
OUT = ROOT / "screenshots" / "v1.6"
OUT.mkdir(parents=True, exist_ok=True)

ITEMS = [
    # name, count, lowest (CNY cents)
    ("Winter Sale 2026 · Fir Friends", 2, 115),
    ("Winter Sale 2026 · Flurry Friends", 1, 79),
    ("Winter Sale 2026 · Frosty Fellows", 3, 115),
    ("Winter Sale 2026 · Snow Dragon", 2, 79),
    ("Winter Sale 2026 · Snow Pines", 1, 104),
]
PALETTE = [
    ("#2c5f8a", "#66c0f4", "❄"), ("#4a3f7a", "#b9a7ff", "✦"),
    ("#1f6b66", "#7fe0d4", "✧"), ("#6b3f58", "#ffb3d1", "★"),
    ("#3c6a35", "#a4d007", "◆"),
]
DESCS, ASSETS = [], []
for i, (name, cnt, _) in enumerate(ITEMS):
    DESCS.append({"classid": str(i + 1), "instanceid": "1", "marketable": 1,
                  "market_hash_name": name, "icon_url": f"ICON{i}"})
    for j in range(cnt):
        ASSETS.append({"assetid": f"as{i}_{j}", "classid": str(i + 1), "instanceid": "1",
                       "appid": 730, "contextid": 2, "amount": 1})
INV = {"success": True, "descriptions": DESCS, "assets": ASSETS}
SELL_LOG = []
PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#0f1922;color:#c7d5e0;font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
header{height:72px;background:linear-gradient(to right,#171a21,#1b2838 55%,#2a475e);display:flex;align-items:center;padding:0 34px;gap:26px;color:#c6d4df;font-size:15px}
header b{font-size:19px;color:#fff;letter-spacing:.6px}
main{padding:40px 46px;max-width:820px}
h1{font-size:25px;color:#fff;margin:0 0 8px;font-weight:400}
p{color:#8f98a0;line-height:1.75;font-size:14px}
.card-row{display:flex;gap:18px;margin-top:26px}
.box{background:#16202b;border:1px solid #2a475e;border-radius:4px;padding:18px 20px;width:230px}
.box h3{margin:0 0 8px;color:#66c0f4;font-size:14px}
.box span{font-size:12px;color:#8f98a0}
</style></head><body>
<header><b>STEAM COMMUNITY</b><span>商店</span><span>库</span><span>社区</span><span>库存</span></header>
<main><h1>Steam 库存</h1><p>这是截图用的模拟 Steam 库存页，右侧浮动按钮属于 SIM 扩展。</p>
<div class="card-row"><div class="box"><h3>我的库存</h3><span>730 / Context 2</span></div>
<div class="box"><h3>市场</h3><span>社区市场</span></div>
<div class="box"><h3>交易</h3><span>交易报价</span></div></div></main>
<script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency:22,wallet_fee_percent:0.05,
wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
window.g_rgAppContextData={
 "730":{"appid":730,"name":"Counter-Strike 2","rgContexts":{"2":{"id":"2","name":"Inventory","asset_count":9}}},
 "753":{"appid":753,"name":"Steam","rgContexts":{"6":{"id":"6","name":"Cards","asset_count":4}}},
 "570":{"appid":570,"name":"Dota 2","rgContexts":{"2":{"id":"2","name":"Inventory","asset_count":0}}}
};
document.cookie='sessionid=TESTSESSION';
</script></body></html>"""

def _hex(c):
    c = c.lstrip('#')
    return tuple(int(c[i:i + 2], 16) for i in (0, 2, 4))

def icon_png(i):
    """用 PIL 画 96x96 礼盒图标（PNG 字节），避免 SVG 在无字体环境渲染失败。"""
    bg, fg, _ = PALETTE[i % len(PALETTE)]
    bg1, bg2, acc = _hex(bg), _hex('#101820'), _hex(fg)
    im = Image.new('RGB', (96, 96))
    px = im.load()
    for y in range(96):
        for x in range(96):
            t = (x + y) / 190.0
            px[x, y] = tuple(int(bg1[k] * (1 - t) + bg2[k] * t) for k in range(3))
    d = ImageDraw.Draw(im)
    # 礼盒盒身 + 盒盖 + 十字丝带，五种配色轮换
    d.rounded_rectangle((22, 38, 74, 80), radius=5, fill=(24, 36, 48), outline=acc, width=3)
    d.rounded_rectangle((17, 28, 79, 42), radius=4, fill=(32, 48, 64), outline=acc, width=3)
    d.rectangle((44, 28, 52, 80), fill=acc)
    d.rectangle((17, 34, 79, 40), fill=acc)
    d.ellipse((40, 14, 48, 28), outline=acc, width=3)
    d.ellipse((48, 14, 56, 28), outline=acc, width=3)
    buf = io.BytesIO()
    im.save(buf, 'PNG')
    return buf.getvalue()

def handler(route):
    u = route.request.url
    if "/inventory/" in u and "steamcommunity.com/my/inventory" not in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        name = parse_qs(urlparse(u).query).get("qp", ["[]"])[0]
        val = 115
        for n, _, lowest in ITEMS:
            if n in name:
                val = lowest
                break
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "data": {"success": True,
                                                                         "data": {"success": True, "amtMinSellOrder": val}}}))
    if "/priceoverview" in u:
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": "¥1.15"}))
    if "/sellitem" in u:
        SELL_LOG.append(route.request.post_data or "")
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": True}))
    if "steamstatic.com/economy/image/ICON" in u:
        idx = int(u.split("ICON")[1].split("/")[0].split("?")[0])
        return route.fulfill(status=200, content_type="image/png", body=icon_png(idx))
    if u.rstrip("/").endswith("/my/inventory"):
        return route.fulfill(status=200, content_type="text/html", body=PAGE)
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def main():
    with sync_playwright() as p, tempfile.TemporaryDirectory(prefix="sim-shots-") as profile:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=profile, headless=True, viewport={"width": 1440, "height": 1400},
            locale="zh-CN", device_scale_factor=1,
            args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox", "--lang=zh-CN"])
        page = ctx.new_page()
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1200)
        host = page.locator("#__sbs_host__")

        # 01 悬浮球（面板收起）
        page.screenshot(path=str(OUT / "01-fab-home.png"))

        # 打开面板 → 抓库存 → 抓底价
        host.locator("css=#fab").click()
        page.wait_for_timeout(200)
        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_timeout(800)
        host.locator("css=#price").evaluate("el=>el.click()")
        page.wait_for_function("document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.card .pr').length === 5 && [...document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.card .pr')].every(e => e.textContent.includes('¥'))", timeout=15000)
        page.wait_for_timeout(500)
        host.locator("css=#underamt").fill("0.05")
        host.locator("css=#underamt").press("Tab")
        page.wait_for_timeout(400)
        page.screenshot(path=str(OUT / "02-main-panel-page.png"))
        host.locator("css=#panel").screenshot(path=str(OUT / "02-main-panel.png"))

        # 03 筛选与定价抽屉
        host.locator("css=#filterbtn").click()
        page.wait_for_timeout(250)
        host.locator("css=#panel").screenshot(path=str(OUT / "03-drawer.png"))
        host.locator("css=#drawerclose").click()
        page.wait_for_timeout(200)

        # 04 确认上架弹窗（默认批量压价）
        host.locator("css=#selall").click()
        page.wait_for_timeout(150)
        host.locator("css=#sellsel").click()
        page.wait_for_timeout(400)
        host.locator("css=#cbox").screenshot(path=str(OUT / "04-confirm-default.png"))

        # 05 单行改价后（第一行微调）
        row0 = host.locator("css=.crow").nth(0)
        row0.locator("css=.cprice").fill("1.01")
        row0.locator("css=.cprice").press("Enter")
        page.wait_for_timeout(350)
        host.locator("css=#cbox").screenshot(path=str(OUT / "05-confirm-edited.png"))
        host.locator("css=#cfmcancel").click()
        ctx.close()

        # 06 popup 页面（扩展工具栏弹窗）
        with tempfile.TemporaryDirectory(prefix="sim-popup-") as prof2:
            ctx2 = p.chromium.launch_persistent_context(
                user_data_dir=prof2, headless=True, viewport={"width": 360, "height": 350},
                locale="zh-CN", device_scale_factor=1, args=["--no-sandbox", "--lang=zh-CN"])
            pg = ctx2.new_page()
            pg.goto((ROOT / "extension" / "popup.html").as_uri(), wait_until="load")
            pg.wait_for_timeout(250)
            pg.evaluate("""() => {
                document.getElementById('ver').textContent='v1.6';
                const s=document.getElementById('game');
                s.innerHTML='';
                [['730_2','CS2 (9)'],['753_6','Steam 卡牌 (4)']].forEach(([v,t])=>{
                  const o=document.createElement('option'); o.value=v; o.textContent=t; s.appendChild(o);
                });
            }""")
            pg.screenshot(path=str(OUT / "06-popup.png"), full_page=True)
            ctx2.close()
    print("screenshots saved to", OUT)
    for f in sorted(OUT.glob("*.png")):
        print(" ", f.name, f.stat().st_size)

if __name__ == "__main__":
    main()
