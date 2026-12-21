"""v1.8 代码审计修复回归：
  1) 筛选隐藏全部卡片时计数清零；恢复筛选后恢复；
  2) 筛选只影响展示，已勾选出售集合保持（隐藏项仍计入已选/可售）；
  3) 确认弹窗未编辑行输入非法值回退默认规则，不产生隐式 override；
  4) 已改价行输入非法值回退上次有效改价；
  5) 重新抓库存失败时旧「续抓剩余」按钮必须隐藏、计数清零。

运行：Linux 需 xvfb-run -a python extension/tests/test_v18_fixes_e2e.py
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
                      "market_hash_name": "AK-47 | Redline", "market_fee": 0.10}],
    "assets": [{"assetid": "a1", "classid": "1", "instanceid": "1",
                "appid": 730, "contextid": 2, "amount": 1}],
}
state = {"price_fail": False, "inv_fail": False}


def reset_state():
    state["price_fail"] = False
    state["inv_fail"] = False


def handler(route):
    u = route.request.url
    rt = route.request.resource_type
    if re.search(r"/inventory/\d+/\d+/\d+", u):
        if state["inv_fail"]:
            return route.fulfill(status=500, content_type="application/json", body="{}")
        body = INV
        if state["price_fail"]:
            # 场景 A 已把同名物品的成功价写入后台缓存；失败场景换名避免命中缓存
            body = json.loads(json.dumps(INV))
            body["descriptions"][0]["market_hash_name"] = "AK-47 | Redline Retry"
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    if "/market/orderbook" in u:
        if state["price_fail"]:
            return route.fulfill(status=500, content_type="application/json", body="{}")
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True,
                                              "data": {"data": {"success": True,
                                                                "amtMinSellOrder": "1000"}}}))
    if "/priceoverview" in u:
        if state["price_fail"]:
            return route.fulfill(status=500, content_type="application/json", body="{}")
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": "$10.00"}))
    if re.search(r"/profiles/\d+/inventory/?", u) or urlparse(u).path.rstrip("/") == "/my/inventory":
        return route.fulfill(status=200, content_type="text/html", body=PAGE)
    if rt == "document":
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


def edge_executable():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"):
        if Path(p).exists():
            return p
    return None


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
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    assert manifest.get("version") == "1.5.4", "manifest 版本应为 1.5.4: " + str(manifest.get("version"))
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)
    with tempfile.TemporaryDirectory(prefix="sbs-v18-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable()
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)

        # ---------- 场景 A：筛选/计数/勾选/确认弹窗 ----------
        reset_state()
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        host = open_panel(page)
        wait_log(page, "1/1 件有市场价", timeout=15000)
        page.wait_for_timeout(300)
        check(host.locator("css=.card").count() == 1, "初始 1 张卡片")
        check(host.locator("css=#kindcnt").inner_text().strip() == "1", "初始种数 1")
        check(host.locator("css=#itemcnt").inner_text().strip() == "1", "初始件数 1")

        # 筛选到不存在的分类 case：卡片清空但计数必须归零
        host.locator("css=#filterbtn").evaluate("el=>el.click()")
        host.locator("css=#catfilter").select_option("case")
        host.locator("css=#filterapply").evaluate("el=>el.click()")
        page.wait_for_timeout(200)
        check(host.locator("css=.card").count() == 0, "筛选 case 后无卡片")
        check(host.locator("css=#kindcnt").inner_text().strip() == "0", "筛选无结果时种数归零")
        check(host.locator("css=#itemcnt").inner_text().strip() == "0", "筛选无结果时件数归零")
        check(not host.locator("css=#pickarea").evaluate("el=>el.classList.contains('hidden')"),
              "仍有库存时区域不隐藏（显示 0 种 0 件）")

        # 恢复全部：勾选 AK；再筛选隐藏它，勾选应保留且仍可出售
        host.locator("css=#filterbtn").evaluate("el=>el.click()")
        host.locator("css=#catfilter").select_option("all")
        host.locator("css=#filterapply").evaluate("el=>el.click()")
        page.wait_for_timeout(200)
        check(host.locator("css=#kindcnt").inner_text().strip() == "1", "恢复筛选后种数 1")
        host.locator("css=.card .chk").first.click()
        check(host.locator("css=#selcnt").inner_text().strip() == "1", "勾选 1 件")
        host.locator("css=#filterbtn").evaluate("el=>el.click()")
        host.locator("css=#catfilter").select_option("case")
        host.locator("css=#filterapply").evaluate("el=>el.click()")
        page.wait_for_timeout(200)
        check(host.locator("css=.card").count() == 0, "再次筛选 case 无可见卡片")
        check(host.locator("css=#selcnt").inner_text().strip() == "1", "隐藏项的勾选未被清掉")
        check(not host.locator("css=#sellsel").is_disabled(), "隐藏已选项仍可一键出售")

        host.locator("css=#sellsel").click()
        host.locator("css=#cmask:not(.hidden)").wait_for(state="visible", timeout=5000)
        check(host.locator("css=#cfmlist .crow").count() == 1, "确认弹窗包含隐藏的已选项")
        inp = host.locator("css=#cfmlist .cprice").first
        check(inp.input_value() == "10.00", "默认买家价 10.00，实际 " + inp.input_value())
        check("已改" not in host.locator("css=#cfmbase").inner_text(), "初始无改价标记")

        # 未编辑行输入非法值：回车后回退默认规则，不能偷偷变成 override
        inp.fill("0")
        inp.press("Enter")
        page.wait_for_timeout(150)
        check(inp.input_value() == "10.00", "未编辑行非法输入回退默认 10.00，实际 " + inp.input_value())
        check(host.locator("css=#cfmlist .cprice.edited").count() == 0, "非法输入不产生 edited 标记")
        check("已改" not in host.locator("css=#cfmbase").inner_text(), "非法输入不产生改价计数")
        check(not host.locator("css=#cfmok").is_disabled(), "回退后允许上架")

        # 先改成有效 9.00，再输入 0：应回退上次有效改价 9.00 且保持已改
        inp.fill("9.00")
        inp.press("Enter")
        page.wait_for_timeout(150)
        check(inp.input_value() == "9.00", "有效改价 9.00，实际 " + inp.input_value())
        check(host.locator("css=#cfmlist .cprice.edited").count() == 1, "有效改价出现 edited")
        check("已改 1 项" in host.locator("css=#cfmbase").inner_text(), "汇总显示已改 1 项")
        inp.fill("0")
        inp.press("Enter")
        page.wait_for_timeout(150)
        check(inp.input_value() == "9.00", "已改行非法输入回退上次有效价 9.00，实际 " + inp.input_value())
        check(host.locator("css=#cfmlist .cprice.edited").count() == 1, "回退后仍保持已改状态")
        check("已改 1 项" in host.locator("css=#cfmbase").inner_text(), "回退后汇总仍显示已改 1 项")
        host.locator("css=#cfmcancel").click()
        host.locator("css=#cmask.hidden").wait_for(state="attached", timeout=5000)
        check(len(errors) == 0, "场景 A 无页面 JS 异常: " + str(errors[:2]))
        page.close()

        # ---------- 场景 B：价格失败→续抓按钮出现；新库存失败→按钮隐藏+计数清零 ----------
        reset_state()
        state["price_fail"] = True
        page2 = ctx.new_page()
        errors2 = []
        page2.on("pageerror", lambda e: errors2.append(str(e)))
        page2.route("**/*", handler)
        page2.add_init_script(INIT_RESUME)
        page2.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        host2 = open_panel(page2)
        host2.locator("css=#resumeprice:not(.hidden)").wait_for(state="visible", timeout=25000)
        check(not host2.locator("css=#resumeprice").is_disabled(), "失败后出现可点续抓按钮")
        check(host2.locator("css=.card").count() == 1, "失败件保持可见可重试")
        # 语言切换会 renderGrid + refreshCardButtons：失败件文案不能被误刷成「无底价」
        host2.locator("css=#lang").evaluate("el=>el.click()")
        page2.wait_for_timeout(250)
        en_label = host2.locator("css=.card .sellone").first.inner_text()
        check("Price missing" in en_label and "No price" not in en_label,
              "失败件英文按钮应保持 Price missing，实际 " + en_label)
        host2.locator("css=#lang").evaluate("el=>el.click()")
        page2.wait_for_timeout(250)
        cn_label = host2.locator("css=.card .sellone").first.inner_text()
        check("未取到价" in cn_label and "无底价" not in cn_label,
              "失败件中文按钮应保持未取到价，实际 " + cn_label)

        state["inv_fail"] = True
        host2.locator("css=#inv").evaluate("el=>el.click()")
        wait_log(page2, "库存失败", timeout=8000)
        page2.wait_for_timeout(300)
        check(host2.locator("css=.card").count() == 0, "新库存失败后卡片清空")
        check(host2.locator("css=#kindcnt").inner_text().strip() == "0", "新库存失败后种数归零")
        check(host2.locator("css=#itemcnt").inner_text().strip() == "0", "新库存失败后件数归零")
        check(host2.locator("css=#resumeprice").evaluate("el=>el.classList.contains('hidden')"),
              "新库存失败后旧续抓按钮隐藏")
        check(len(errors2) == 0, "场景 B 无页面 JS 异常: " + str(errors2[:2]))
        page2.close()
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
