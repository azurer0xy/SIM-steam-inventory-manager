"""v1.5.2 正式版端到端回归：动态筛选条 + 账号入口新图标 + 市场涨跌修复。

场景：
  1) CS2：保留武器箱筛选，同时按标签生成「物品类型」；按类型筛选正确。
  2) Dota 2：不再出现武器箱筛选，按稀有度（至宝/不朽）筛选正确。
  3) Steam 卡牌：不出现武器箱筛选，提供普通卡/闪卡筛选；闪卡识别正确。
  4) 顶栏账号按钮位于设置图标旁，使用新 SVG 图标（不再用 ▤），点击打开账号抽屉。
  5) UAH 历史价格 "2,167₴" 按 2.167 解析（不再放大 1000 倍），详情 24h/30日涨跌与区间合理。

运行：PLAYWRIGHT_BROWSERS_PATH=/tmp/pw/ms-playwright python3 extension/tests/test_v153_filter_ui_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse
import json, os, re, tempfile, time

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

CATALOG_JS = """
window.g_rgAppContextData = {
  "730": {"appid": 730, "name": "Counter-Strike 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 4}}},
  "570": {"appid": 570, "name": "Dota 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 3}}},
  "753": {"appid": 753, "name": "Steam",
          "rgContexts": {"6": {"id": "6", "name": "Cards", "asset_count": 2}}}
};
"""
COMMON = """window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency:18, wallet_currency_code:18, wallet_balance:339924,
 wallet_fee_percent:0.05, wallet_publisher_fee_percent_default:0.10,
 wallet_fee_minimum:1, wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
"""
PAGE_INV = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Inventory</h1><script>
""" + COMMON + CATALOG_JS + """
</script></body></html>"""
PAGE_MARKET = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Market</h1><script>
""" + COMMON + """
</script></body></html>"""


def item(cls, name, tags=None):
    return {"classid": str(cls), "instanceid": "1", "marketable": 1, "tradable": 1,
            "market_hash_name": name, "market_fee": 0.10, "tags": tags or []}


def asset(aid, cls, appid, ctx):
    return {"assetid": aid, "classid": str(cls), "instanceid": "1",
            "appid": appid, "contextid": ctx, "amount": 1}


INV_730 = {
    "success": True,
    "descriptions": [
        item(1, "Kilowatt Case", [{"category": "Type", "internal_name": "container", "localized_tag_name": "武器箱"}]),
        item(2, "AK-47 | Redline", [
            {"category": "Type", "internal_name": "CSGO_Type_Rifle", "localized_tag_name": "步枪"},
            {"category": "Rarity", "internal_name": "Rarity_Ancient_Weapon", "localized_tag_name": "隐秘"}]),
        item(3, "Sticker | Crown", [
            {"category": "Type", "internal_name": "CSGO_Type_Sticker", "localized_tag_name": "印花"},
            {"category": "Rarity", "internal_name": "Rarity_Legendary_Weapon", "localized_tag_name": "保密"}]),
        item(4, "AWP | Asiimov", [
            {"category": "Type", "internal_name": "CSGO_Type_SniperRifle", "localized_tag_name": "狙击步枪"},
            {"category": "Rarity", "internal_name": "Rarity_Ancient_Weapon", "localized_tag_name": "隐秘"}]),
    ],
    "assets": [asset("a1", 1, 730, 2), asset("a2", 2, 730, 2),
               asset("a3", 3, 730, 2), asset("a4", 4, 730, 2)],
}
INV_570 = {
    "success": True,
    "descriptions": [
        item(11, "DotaItemA", [
            {"category": "Type", "internal_name": "bundle", "localized_tag_name": "套装"},
            {"category": "Rarity", "internal_name": "arcana", "localized_tag_name": "至宝"}]),
        item(12, "DotaItemB", [
            {"category": "Type", "internal_name": "wearable", "localized_tag_name": "饰品"},
            {"category": "Rarity", "internal_name": "immortal", "localized_tag_name": "不朽"}]),
        item(13, "DotaItemC", [
            {"category": "Type", "internal_name": "wearable", "localized_tag_name": "饰品"},
            {"category": "Rarity", "internal_name": "arcana", "localized_tag_name": "至宝"}]),
    ],
    "assets": [asset("d1", 11, 570, 2), asset("d2", 12, 570, 2), asset("d3", 13, 570, 2)],
}
INV_753 = {
    "success": True,
    "descriptions": [
        item(21, "730-Anarchist", [
            {"category": "Card Border", "internal_name": "card_border_normal", "localized_tag_name": "普通边框"}]),
        item(22, "730-Anarchist (Foil)", [
            {"category": "Card Border", "internal_name": "card_border_foil", "localized_tag_name": "闪亮"}]),
    ],
    "assets": [asset("c1", 21, 753, 6), asset("c2", 22, 753, 6)],
}


def history_rows():
    now = int(time.time() * 1000)
    # UAH 历史价：2.167 / 2.120 / 1.880 格里夫纳（逗号 3 位小数，旧解析会误当千分位放大 1000 倍）
    pts = [(30, "1,880₴"), (7, "2,000₴"), (2, "2,167₴"), (1, "2,120₴"), (0, "2,167₴")]
    out = []
    for days, price in pts:
        ts = now - days * 24 * 3600 * 1000
        out.append([time.strftime("%b %d %Y %H: +0", time.gmtime(ts / 1000)), price, "5"])
    return out


PRICEHISTORY = history_rows()


def handler(route):
    u = route.request.url
    if re.search(r"/inventory/\d+/\d+/\d+", u):
        if "/753/" in u:
            body = INV_753
        elif "/570/" in u:
            body = INV_570
        else:
            body = INV_730
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({
            "success": True, "data": {"data": {"success": True,
                "amtMinSellOrder": "400", "amtMaxBuyOrder": "300",
                "amtMinSellOrderCount": "5", "amtMaxBuyOrderCount": "3"}}}))
    if "/priceoverview" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({
            "success": True, "lowest_price": "₴10,00", "median_price": "₴2,00", "volume": "9400"}))
    if "/market/pricehistory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({
            "success": True, "prices": PRICEHISTORY}))
    if "/market/listings/" in u:
        return route.fulfill(status=200, content_type="text/html",
                             body='<div class="market_listing_num_listings_qty">123</div>')
    if re.search(r"/profiles/\d+/inventory/?", u):
        return route.fulfill(status=200, content_type="text/html", body=PAGE_INV)
    if urlparse(u).path.rstrip("/") == "/market":
        return route.fulfill(status=200, content_type="text/html", body=PAGE_MARKET)
    return route.fulfill(status=200, content_type="text/html", body=PAGE_INV)


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    with tempfile.TemporaryDirectory(prefix="v153-ext-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function(
            "() => { const r=document.querySelector('#__sbs_host__');"
            " const run=window.SteamSeller&&window.SteamSeller.lastPriceRun;"
            " return r && r.shadowRoot.querySelectorAll('.card').length===4 && run && run.done>=4; }",
            timeout=20000)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(250)

        # 1) 账号按钮：顶栏设置旁 + 新 SVG 图标
        check(host.locator("css=#panel .hd #acctbtn").count() == 1, "账号按钮位于顶栏")
        check(host.locator("css=#panel .hd #acctbtn + #setbtn").count() == 1, "账号按钮紧邻设置图标")
        check(host.locator("css=#panel .hd #acctbtn svg").count() == 1, "账号按钮使用新的 SVG 图标")
        check(host.locator("css=#panel .hd #acctbtn").inner_text().strip() == "", "账号按钮不再显示 ▤ 文字图标")
        check(host.locator("css=#status #acctbtn").count() == 0, "头像状态卡中不再保留旧账号按钮")
        host.locator("css=#acctbtn").click(); page.wait_for_timeout(250)
        check(host.locator("css=#side.open").count() == 1, "点击顶栏账号按钮打开账号抽屉")
        host.locator("css=#sx").click(); page.wait_for_timeout(120)

        # 2) CS2：武器箱 + 动态物品类型
        host.locator("css=#filterbtn").click(); page.wait_for_timeout(150)
        cat = host.locator("css=#catfilter")
        opts = cat.locator("option")
        vals = [opts.nth(i).get_attribute("value") for i in range(opts.count())]
        texts = opts.all_inner_texts()
        check("case" in vals and "notcase" in vals, "CS2 保留仅武器箱/排除武器箱选项")
        type_opts = [(vals[i], texts[i]) for i in range(len(vals)) if vals[i].startswith("type:")]
        check(any("步枪" in t for _, t in type_opts) and any("印花" in t for _, t in type_opts),
              "CS2 按标签生成物品类型选项: " + str(type_opts))
        rifle_val = [v for v, t in type_opts if "步枪" in t][0]
        cat.select_option(rifle_val); page.wait_for_timeout(200)
        check(host.locator("css=.card").count() == 1 and "AK-47" in host.locator("css=.card .nm").inner_text(),
              "按物品类型「步枪」筛选只显示 AK-47")

        # 3) Dota 2：无武器箱筛选，有稀有度筛选
        host.locator("css=#game").select_option("570_2")
        page.wait_for_function(
            "() => { const r=document.querySelector('#__sbs_host__')?.shadowRoot;"
            " return r && r.querySelectorAll('.card').length===3"
            " && r.querySelector('#grid').innerText.includes('DotaItemA'); }", timeout=20000)
        page.wait_for_timeout(200)
        opts = cat.locator("option")
        vals = [opts.nth(i).get_attribute("value") for i in range(opts.count())]
        texts = opts.all_inner_texts()
        check("case" not in vals and "notcase" not in vals, "Dota 2 不显示武器箱筛选: " + str(vals))
        check(all("武器箱" not in t for t in texts), "Dota 2 筛选文案不含武器箱")
        check(any("至宝" in t for t in texts) and any("不朽" in t for t in texts),
              "Dota 2 按稀有度生成至宝/不朽筛选: " + str(texts))
        arcana_val = vals[texts.index([t for t in texts if "至宝" in t][0])]
        cat.select_option(arcana_val); page.wait_for_timeout(200)
        names = host.locator("css=.card .nm").all_inner_texts()
        check(len(names) == 2 and all("DotaItem" in n and "ItemB" not in n for n in names),
              "按稀有度「至宝」筛选只剩 2 件: " + str(names))

        # 4) Steam 卡牌：无武器箱，普通卡/闪卡
        host.locator("css=#game").select_option("753_6")
        page.wait_for_function(
            "() => { const r=document.querySelector('#__sbs_host__')?.shadowRoot;"
            " return r && r.querySelectorAll('.card').length===2"
            " && r.querySelector('#grid').innerText.includes('730-Anarchist'); }", timeout=20000)
        page.wait_for_timeout(200)
        opts = cat.locator("option")
        vals = [opts.nth(i).get_attribute("value") for i in range(opts.count())]
        texts = opts.all_inner_texts()
        check("case" not in vals and "notcase" not in vals, "Steam 卡牌不显示武器箱筛选: " + str(vals))
        check("foil" in vals and "normal" in vals and all("武器箱" not in t for t in texts),
              "Steam 卡牌提供普通卡/闪卡筛选: " + str(texts))
        check(cat.input_value() == "all", "切换库存分类后筛选自动回到全部")
        cat.select_option("foil"); page.wait_for_timeout(200)
        names = host.locator("css=.card .nm").all_inner_texts()
        check(len(names) == 1 and "Foil" in names[0], "闪卡筛选只显示 Foil 卡: " + str(names))
        cat.select_option("normal"); page.wait_for_timeout(200)
        names = host.locator("css=.card .nm").all_inner_texts()
        check(len(names) == 1 and "Foil" not in names[0], "普通卡筛选排除 Foil 卡: " + str(names))

        # 5) 市场详情：切回 CS2，打开 AK 的详情
        host.locator("css=#game").select_option("730_2")
        page.wait_for_function(
            "() => { const r=document.querySelector('#__sbs_host__')?.shadowRoot;"
            " return r && r.querySelectorAll('.card').length===4"
            " && r.querySelector('#grid').innerText.includes('AK-47'); }", timeout=20000)
        page.wait_for_timeout(200)
        ak = host.locator("css=.card", has_text="AK-47").first
        ak.locator("css=.detailbtn").click()
        page.wait_for_function(
            "() => { const r=document.querySelector('#__sbs_host__')?.shadowRoot;"
            " const d=r&&r.querySelector('#dbody');"
            " return d && d.innerText.includes('30日涨跌') && !d.innerText.includes('正在读取'); }", timeout=15000)
        page.wait_for_timeout(150)
        dbody = host.locator("css=#dbody").inner_text()
        check("+88.68%" in dbody, "24h 涨跌按当前价 vs 前一日计算（+88.68%）: " + dbody[:220])
        check("+112.77%" in dbody, "30日涨跌正常（+112.77%）: " + dbody[:260])
        check("127291" not in dbody and "98505" not in dbody, "详情不再出现十万级异常涨跌")
        check("₴1.88" in dbody and "₴2.17" in dbody, "历史区间按 UAH 小数解析为 ₴1.88~₴2.17: " + dbody[:300])
        check("322.40" not in dbody and "21" not in host.locator("css=#dprice").inner_text() if host.locator("css=#dprice").count() else True,
              "历史区间未出现千倍放大值")
        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
