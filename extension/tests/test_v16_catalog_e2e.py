"""v1.6 端到端回归：自动发现真实库存分类 + 切换立即刷新 + 清理无用游戏选项。

场景：
  1) 库存页 g_rgAppContextData 含 730_2(3)、753_6(2)、570_2(0)：
     下拉只显示 730_2 / 753_6，无 Dota、TF2、自定义；
  2) 面板内选择 Steam 卡牌：自动抓 753/6 库存并抓底价、刷新网格与地址 hash；
  3) 再切回 CS2：再次刷新库存与底价；
  4) URL hash 指向不存在的 570_2：自动切到真实第一个分类 730_2，不请求 570/2；
  5) 英文界面：Steam 卡牌显示 Steam Cards；
  6) 市场页通过同源抓库存页 HTML 解析分类，选择游戏同样刷新库存+底价；
  7) popup 源码使用同一 g_rgAppContextData 解析逻辑。

运行：Linux 需 xvfb-run -a python extension/tests/test_v16_catalog_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, re, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

CATALOG_JS = """
window.g_rgAppContextData = {
  "730": {"appid": 730, "name": "Counter-Strike 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 3}}},
  "753": {"appid": 753, "name": "Steam",
          "rgContexts": {"6": {"id": "6", "name": "Cards", "asset_count": 2}}},
  "570": {"appid": 570, "name": "Dota 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 0}}},
  "440": {"appid": 440, "name": "Team Fortress 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 0}}}
};
"""
COMMON = """window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
 wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
"""
PAGE_INV = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Inventory</h1><script>
""" + COMMON + CATALOG_JS + """
</script></body></html>"""
PAGE_MARKET = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Market</h1><script>
""" + COMMON + """
</script></body></html>"""

INV_730 = {
    "success": True,
    "descriptions": [{"classid": "1", "instanceid": "1", "marketable": 1,
                      "market_hash_name": "ItemA", "market_fee": 0.10}],
    "assets": [{"assetid": "a1", "classid": "1", "instanceid": "1",
                "appid": 730, "contextid": 2, "amount": 1}],
}
INV_753 = {
    "success": True,
    "descriptions": [{"classid": "2", "instanceid": "2", "marketable": 1,
                      "market_hash_name": "CardX", "market_fee": 0.10}],
    "assets": [{"assetid": "c1", "classid": "2", "instanceid": "2",
                "appid": 753, "contextid": 6, "amount": 1}],
}
INV_570 = {
    "success": True,
    "descriptions": [{"classid": "3", "instanceid": "3", "marketable": 1,
                      "market_hash_name": "DotaItem", "market_fee": 0.10}],
    "assets": [{"assetid": "d1", "classid": "3", "instanceid": "3",
                "appid": 570, "contextid": 2, "amount": 1}],
}

state = {"inv_urls": [], "ob_calls": 0, "pv_calls": 0}


def reset_state():
    state["inv_urls"] = []
    state["ob_calls"] = 0
    state["pv_calls"] = 0


def handler(route):
    u = route.request.url
    if re.search(r"/inventory/\d+/\d+/\d+", u):
        state["inv_urls"].append(u)
        if "/753/" in u:
            body = INV_753
        elif "/570/" in u:
            body = INV_570
        else:
            body = INV_730
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    if "/market/orderbook" in u:
        state["ob_calls"] += 1
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True,
                                              "data": {"data": {"success": True,
                                                                "amtMinSellOrder": "1000"}}}))
    if "/priceoverview" in u:
        state["pv_calls"] += 1
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": "$99.99"}))
    if re.search(r"/profiles/\d+/inventory/?", u):
        return route.fulfill(status=200, content_type="text/html", body=PAGE_INV)
    if urlparse(u).path.rstrip("/") == "/market":
        return route.fulfill(status=200, content_type="text/html", body=PAGE_MARKET)
    return route.fulfill(status=200, content_type="text/html", body=PAGE_INV)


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

    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    popup_js = (ROOT / "popup.js").read_text(encoding="utf-8")
    check("g_rgAppContextData" in popup_js and "parseCatalog" in popup_js,
          "popup 使用 g_rgAppContextData 动态解析库存分类")
    check("asset_count" in popup_js, "popup 按 asset_count 过滤空分类")
    check(manifest["version"] == "1.5.3", "manifest 版本为 1.5.3: " + manifest["version"])

    with tempfile.TemporaryDirectory(prefix="sbs-v16-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}",
                            f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable() if os.name == "nt" else None
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        errors = []
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/#730_2",
                  wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function(
            "window.SteamSeller && window.SteamSeller.lastPriceRun"
            " && window.SteamSeller.lastPriceRun.done === 1",
            timeout=15000)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        opts = host.locator("css=#game option")
        vals = [opts.nth(i).get_attribute("value") for i in range(opts.count())]
        texts = opts.all_inner_texts()
        check(vals == ["730_2", "753_6"], "只显示真实非空分类 730_2/753_6，实际 " + str(vals))
        check(all("570" not in v and "440" not in v and v != "custom" for v in vals),
              "无 Dota / TF2 / 自定义空选项")
        check("Dota" not in " ".join(texts), "下拉文案不含 Dota")
        check(any("CS2" in t for t in texts) and any("Steam 卡牌" in t for t in texts),
              "分类名称正确: " + str(texts))

        # ---- 切到 Steam 卡牌：自动抓库存 + 抓底价 + 刷新网格/地址 ----
        host.locator("css=#game").select_option("753_6")
        page.wait_for_function(
            "() => { const r=document.querySelector('#__sbs_host__')?.shadowRoot;"
            " const p=r?.querySelector('.card .pr');"
            " return r && r.querySelector('#grid').innerText.includes('CardX')"
            " && p && p.innerText.includes('$10.00'); }", timeout=15000)
        check(any("/753/6" in u for u in state["inv_urls"]), "选择卡牌后请求 753/6 库存")
        check(page.evaluate("location.hash") == "#753_6", "地址 hash 同步为 #753_6")
        check(host.locator("css=.card .nm").inner_text() == "CardX", "网格刷新为卡牌物品 CardX")
        check("$10.00" in host.locator("css=.card .pr").inner_text(), "卡牌底价已抓取并显示")
        log1 = host.locator("css=#log").inner_text()
        check("切换库存" in log1 and "Steam 卡牌" in log1, "日志记录切换库存分类")

        # ---- 再切回 CS2 ----
        host.locator("css=#game").select_option("730_2")
        page.wait_for_function(
            "() => { const r=document.querySelector('#__sbs_host__')?.shadowRoot;"
            " const p=r?.querySelector('.card .pr');"
            " return r && r.querySelector('#grid').innerText.includes('ItemA')"
            " && p && p.innerText.includes('$10.00'); }", timeout=15000)
        check(state["inv_urls"][-1].find("/730/2") != -1, "切回 CS2 重新请求 730/2 库存")
        check(page.evaluate("location.hash") == "#730_2", "地址 hash 同步回 #730_2")
        check("$10.00" in host.locator("css=.card .pr").inner_text(), "CS2 底价刷新并显示")
        check(host.locator("css=#customrow").is_hidden(), "自定义行保持隐藏")
        check(len(errors) == 0, "切换过程无 JS 异常: " + str(errors[:2]))

        # ---- 场景 4：不存在的 hash（无 Dota 库存的 570_2）自动切到真实分类 ----
        reset_state()
        page2 = ctx.new_page()
        err2 = []
        page2.on("pageerror", lambda e: err2.append(str(e)))
        page2.route("**/*", handler)
        page2.goto("https://steamcommunity.com/my/inventory/#570_2",
                   wait_until="domcontentloaded", timeout=30000)
        page2.wait_for_function(
            "window.SteamSeller && window.SteamSeller.lastPriceRun"
            " && window.SteamSeller.lastPriceRun.done === 1"
            " && document.querySelector('#__sbs_host__').shadowRoot.querySelector('#grid')"
            ".innerText.includes('ItemA')", timeout=15000)
        host2 = page2.locator("#__sbs_host__")
        check(host2.locator("css=#game").input_value() == "730_2",
              "无 570 库存时下拉自动切到真实首个分类 730_2")
        check(page2.evaluate("location.hash") == "#730_2", "地址 hash 改写为 #730_2")
        check(not any("/570/2" in u for u in state["inv_urls"]),
              "不请求不存在的 570/2 库存，实际 " + str(state["inv_urls"]))
        check("ItemA" in host2.locator("css=#grid").inner_text(), "显示真实 CS2 库存")
        log2 = host2.locator("css=#log").inner_text()
        check("未发现 570/2 库存" in log2, "日志说明已切换到真实分类")

        # ---- 场景 5：英文界面标签 ----
        host2.locator("css=#fab").click()
        host2.locator("css=#setbtn").click()
        page2.wait_for_timeout(150)
        host2.locator("css=#lang").click()
        page2.wait_for_timeout(300)
        opts2 = host2.locator("css=#game option")
        texts2 = opts2.all_inner_texts()
        check(any("Steam Cards" in t for t in texts2), "英文界面显示 Steam Cards: " + str(texts2))
        check(not any("卡牌" in t for t in texts2), "英文界面不露出中文卡牌文案")
        check(len(err2) == 0, "无 hash 处理无 JS 异常: " + str(err2[:2]))

        # ---- 场景 6：市场页无全局变量，通过抓 HTML 发现真实分类 ----
        reset_state()
        page3 = ctx.new_page()
        err3 = []
        page3.on("pageerror", lambda e: err3.append(str(e)))
        page3.route("**/*", handler)
        page3.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page3.wait_for_function(
            "document.querySelector('#__sbs_host__') &&"
            " document.querySelector('#__sbs_host__').shadowRoot.querySelector('#game')"
            ".options.length === 2", timeout=15000)
        host3 = page3.locator("#__sbs_host__")
        vals3 = [host3.locator("css=#game option").nth(i).get_attribute("value")
                 for i in range(host3.locator("css=#game option").count())]
        check(vals3 == ["730_2", "753_6"], "市场页同源抓 HTML 解析真实分类: " + str(vals3))
        host3.locator("css=#fab").click()
        host3.locator("css=#game").select_option("753_6")
        page3.wait_for_function(
            "() => { const r=document.querySelector('#__sbs_host__')?.shadowRoot;"
            " const p=r?.querySelector('.card .pr');"
            " return r && r.querySelector('#grid').innerText.includes('CardX')"
            " && p && p.innerText.includes('$10.00'); }", timeout=15000)
        check(any("/753/6" in u for u in state["inv_urls"]), "市场页选择分类也自动抓库存")
        check("$10.00" in host3.locator("css=.card .pr").inner_text(), "市场页选择分类也抓底价")
        check(len(err3) == 0, "市场页无 JS 异常: " + str(err3[:2]))

        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
