"""v1.3 Beta 对比 v1.2 的回归审计新增用例：
  1) 确认上架弹窗「+ / -」步进要跳过手续费取整造成的不可成交空档
     （例：0.32 后 0.33 无法映射到新到手价，必须跳到 0.34，不能卡死）；
  2) 输入合法但归一化后仍等于默认价时，不应误报「已改」/高亮 edited；
  3) 切换语言时，可见的「续抓剩余」按钮与预览汇总必须同步切换，不能残留中文。

运行：Linux 需 xvfb-run -a python3 /tmp/pwrun.py extension/tests/test_v13_audit_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse
import json, re, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

CATALOG_JS = """
window.g_rgAppContextData = {
  "730": {"appid": 730, "name": "Counter-Strike 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 1}}},
  "570": {"appid": 570, "name": "Dota 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 0}}}
};
"""
COMMON = """window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
 wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
"""
PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Inventory</h1><script>
""" + COMMON + CATALOG_JS + """
</script></body></html>"""

INV = {
    "success": True,
    "descriptions": [{"classid": "1", "instanceid": "1", "marketable": 1,
                      "market_hash_name": "GapItem", "market_fee": 0.10}],
    "assets": [{"assetid": "g1", "classid": "1", "instanceid": "1",
                "appid": 730, "contextid": 2, "amount": 1}],
}
state = {"price_fail": False}


def reset_state():
    state["price_fail"] = False


def handler(route):
    u = route.request.url
    if re.search(r"/inventory/\d+/\d+/\d+", u):
        body = INV
        if state["price_fail"]:
            # 场景 A 已把同名物品的成功价写入后台缓存；失败场景换名避免命中缓存
            body = json.loads(json.dumps(INV))
            body["descriptions"][0]["market_hash_name"] = "GapItemRetry"
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    if re.search(r"/market/search/render", u):
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/market/orderbook" in u:
        if state["price_fail"]:
            return route.fulfill(status=500, content_type="application/json", body="{}")
        # 0.32 是当前能映射到的最高挂牌价；下一档 0.33 无法对应新到手价（手续费取整空档）
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True,
                                              "data": {"data": {"success": True,
                                                                "amtMinSellOrder": "32"}}}))
    if "/priceoverview" in u:
        if state["price_fail"]:
            return route.fulfill(status=500, content_type="application/json", body="{}")
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": "$10.00"}))
    if re.search(r"/profiles/\d+/inventory/?", u) or urlparse(u).path.rstrip("/") == "/my/inventory":
        return route.fulfill(status=200, content_type="text/html", body=PAGE)
    if route.request.resource_type == "document":
        return route.fulfill(status=200, content_type="text/html", body=PAGE)
    return route.fulfill(status=200, content_type="application/json", body="{}")


INIT_RESUME = """(function () {
  var _s;
  Object.defineProperty(window, 'SteamSeller', {
    configurable: true,
    get: function () { return _s; },
    set: function (v) {
      _s = v;
      if (v && v.fetchPrices) {
        var orig = v.fetchPrices.bind(v);
        v.fetchPrices = function (items, c, p, o) {
          return orig(items, c, p, Object.assign({}, o, { resumeDelays: [80, 80, 80, 80] }));
        };
      }
    }
  });
})();"""


def open_panel(page):
    page.wait_for_function("() => !!document.querySelector('#__sbs_host__')", timeout=10000)
    host = page.locator("#__sbs_host__")
    host.locator("css=#fab").click()
    page.wait_for_timeout(250)
    return host


def wait_log(page, text, timeout=12000):
    page.wait_for_function(
        "(t) => { const h=document.querySelector('#__sbs_host__');"
        " const r=h && h.shadowRoot; const l=r && r.querySelector('#log');"
        " return !!(l && l.innerText.includes(t)); }", arg=text, timeout=timeout)


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    with tempfile.TemporaryDirectory(prefix="sbs-audit-") as profile, sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=profile, headless=True,
            args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])

        # ---------- 场景 A：弹窗步进跨空档 + 误报已改 + 预览语言 ----------
        reset_state()
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/#730_2",
                  wait_until="domcontentloaded", timeout=30000)
        host = open_panel(page)
        wait_log(page, "1/1 件有市场价", timeout=15000)
        page.wait_for_timeout(250)
        check(host.locator("css=.card .pr").first.inner_text().strip().startswith("$0.32"),
              "卡片底价应为 $0.32，实际 " + host.locator("css=.card .pr").first.inner_text())
        host.locator("css=.card .sellone").first.click()
        host.locator("css=#cmask:not(.hidden)").wait_for(state="visible", timeout=5000)
        inp = host.locator("css=#cfmlist .cprice").first
        check(inp.input_value() == "0.32", "弹窗默认价 0.32，实际 " + inp.input_value())

        # + 步进：0.33 不可成交（归一化仍为 0.32），必须跳到 0.34 而不是卡死
        host.locator("css=#cfmlist .cinc").first.click()
        page.wait_for_timeout(120)
        check(inp.input_value() == "0.34", "+ 步进应跳过空档到 0.34，实际 " + inp.input_value())
        check("已改 1 项" in host.locator("css=#cfmbase").inner_text(), "+ 后汇总显示已改 1 项")

        # - 步进回到 0.32（=默认价）：归一化后与默认一致，不应继续标「已改」
        host.locator("css=#cfmlist .cdec").first.click()
        page.wait_for_timeout(120)
        check(inp.input_value() == "0.32", "- 步进应回到 0.32，实际 " + inp.input_value())
        check(host.locator("css=#cfmlist .cprice.edited").count() == 0,
              "归一化回到默认价后不应高亮 edited")
        check("已改" not in host.locator("css=#cfmbase").inner_text(),
              "归一化回到默认价后汇总不应显示已改: " + host.locator("css=#cfmbase").inner_text())

        # 直接输入不可成交的 0.33：失焦归一化为 0.32，同样不应误报已改
        inp.fill("0.33")
        inp.press("Enter")
        page.wait_for_timeout(150)
        check(inp.input_value() == "0.32", "0.33 应归一化回 0.32，实际 " + inp.input_value())
        check(host.locator("css=#cfmlist .cprice.edited").count() == 0,
              "输入 0.33 归一化为默认价后不应高亮 edited")
        check("已改" not in host.locator("css=#cfmbase").inner_text(),
              "输入 0.33 归一化为默认价后不应显示已改")
        host.locator("css=#cfmcancel").click()
        host.locator("css=#cmask.hidden").wait_for(state="attached", timeout=5000)

        # 预览汇总在切换语言后必须同步切换（不能保留旧语言 HTML）
        host.locator("css=#pricingbtn").click()
        page.wait_for_timeout(120)
        host.locator("css=#preview").click()
        page.wait_for_timeout(150)
        sum_cn = host.locator("css=#sum").inner_text()
        check("预览" in sum_cn and "预计到手" in sum_cn, "中文预览汇总正常: " + sum_cn[:60])
        host.locator("css=#lang").evaluate("el=>el.click()")
        page.wait_for_timeout(300)
        sum_en = host.locator("css=#sum").inner_text()
        check("Preview" in sum_en and not re.search(r"[\u4e00-\u9fff]", sum_en),
              "切换英文后预览汇总应为英文且无中文残留: " + sum_en[:120])
        host.locator("css=#spx").click()
        check(len(errors) == 0, "场景 A 无页面 JS 异常: " + str(errors[:3]))
        page.close()

        # ---------- 场景 B：续抓按钮文案随语言切换 ----------
        reset_state()
        state["price_fail"] = True
        page2 = ctx.new_page()
        errors2 = []
        page2.on("pageerror", lambda e: errors2.append(str(e)))
        page2.route("**/*", handler)
        page2.add_init_script("try { localStorage.setItem('sim_lang', 'zh'); } catch (e) {}")
        page2.add_init_script(INIT_RESUME)
        page2.goto("https://steamcommunity.com/my/inventory/#730_2",
                   wait_until="domcontentloaded", timeout=30000)
        host2 = open_panel(page2)
        host2.locator("css=#resumeprice:not(.hidden)").wait_for(state="visible", timeout=25000)
        check("续抓剩余" in host2.locator("css=#resumeprice").inner_text(),
              "中文界面续抓按钮文案应为中文")
        host2.locator("css=#lang").evaluate("el=>el.click()")
        page2.wait_for_timeout(350)
        txt_en = host2.locator("css=#resumeprice").inner_text()
        check("Resume remaining" in txt_en and not re.search(r"[\u4e00-\u9fff]", txt_en),
              "切换英文后续抓按钮应为英文且无中文残留，实际 " + txt_en)
        check(not host2.locator("css=#resumeprice").evaluate("el=>el.classList.contains('hidden')"),
              "语言切换不应隐藏续抓按钮")
        check(len(errors2) == 0, "场景 B 无页面 JS 异常: " + str(errors2[:3]))
        page2.close()
        ctx.close()

    # ---------- 场景 C：popup 版本号应显示 manifest 的 version_name（Beta）----------
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        pp = browser.new_page()
        pp.add_init_script(
            "window.chrome={runtime:{getManifest:function(){"
            "return {version:'1.3', version_name:'1.3 Beta'};}}};")
        pp.goto((ROOT / "popup.html").as_uri(), wait_until="load")
        pp.wait_for_timeout(150)
        ver_txt = pp.locator("#ver").inner_text().strip()
        check(ver_txt == "v1.3 Beta", "popup 应显示 v1.3 Beta，实际 " + ver_txt)
        browser.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()