"""v1.5 定价与确认上架弹窗端到端测试（真实浏览器 + mock Steam）。

覆盖：
  - 主界面压价条（按主货币单位输入，同步为引擎最小单位）
  - 批量压价直接降低买家挂牌价：lowest 1.15 - 0.05 = 1.10
  - 点出售先弹自绘确认窗（非原生 confirm）：汇总种/件数、买家共付、到手约
  - 确认窗逐行改价：输入/失焦恢复/±步进/非法值禁用确认/取消不提交
  - 确认后按同一份价格快照串行提交，单独改价只影响对应行
运行：xvfb-run -a python extension/tests/test_pricing_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import parse_qs, urlparse
import json, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

DESCS = [
    {"classid": "1", "instanceid": "1", "marketable": 1, "market_hash_name": "ItemA"},
    {"classid": "2", "instanceid": "1", "marketable": 1, "market_hash_name": "ItemB"},
]
ASSETS = [
    {"assetid": "a1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "a2", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "b1", "classid": "2", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
]
INV = {"success": True, "descriptions": DESCS, "assets": ASSETS}
SELL_REQUESTS = []
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';</script><h1>Mock Steam</h1></body></html>"""


def handler(route):
    u = route.request.url
    if "/inventory/" in u and "steamcommunity.com/my/inventory" not in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/priceoverview" in u:
        name = parse_qs(urlparse(u).query).get("market_hash_name", [""])[0]
        lowest = "$2.00" if "ItemB" in name else "$1.15"
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": lowest}))
    if "/sellitem" in u:
        SELL_REQUESTS.append(route.request.post_data or "")
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": True}))
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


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

    def money(units, cur=1):
        return ("$" if cur == 1 else "") + f"{units / 100:.2f}"

    with tempfile.TemporaryDirectory(prefix="pricing-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable() if os.name == "nt" else None
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1500)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(200)

        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_timeout(700)
        host.locator("css=#price").evaluate("el=>el.click()")
        page.wait_for_timeout(2200)
        check(host.locator("css=.card").count() == 2, "2 种物品卡片渲染")

        def plan(item, opts):
            return page.evaluate("([it, o]) => window.SteamSeller.plan([it], o)[0]", [item, opts])

        itemA = {"name": "ItemA", "assetid": "a1", "amount": 1, "appid": "730", "contextid": "2", "lowest": 115}
        itemB = {"name": "ItemB", "assetid": "b1", "amount": 1, "appid": "730", "contextid": "2", "lowest": 200}

        # ---- 压价条（v1.5 已移入出售二级面板）：输入主货币单位 0.05 ----
        host.locator("css=#pricingbtn").click()
        page.wait_for_timeout(150)
        host.locator("css=#underamt").fill("0.05")
        host.locator("css=#underamt").press("Tab")
        page.wait_for_timeout(150)
        check(host.locator("css=#under").input_value() == "5", "压价条 0.05 同步为引擎 5 个最小单位")
        check(host.locator("css=#underamt").input_value() == "0.05", "压价条输入框保持 0.05")
        host.locator("css=#underinc").click()
        check(host.locator("css=#under").input_value() == "6", "压价 + 步进 1 个最小单位")
        host.locator("css=#underdec").click()
        check(host.locator("css=#under").input_value() == "5", "压价 − 步进回到 5")

        host.locator("css=#spx").click()
        page.wait_for_timeout(120)
        expA0 = plan(itemA, {"undercut": 5})
        expB0 = plan(itemB, {"undercut": 5})
        check(expA0["listing"] == 110,
              "批量压价按买家挂牌价计算：115-5=110，实际 " + str(expA0["listing"]))

        # ---- 打开确认弹窗 ----
        host.locator("css=#selall").click()
        host.locator("css=#sellsel").click()
        page.wait_for_timeout(200)
        check(host.locator("css=#cmask:not(.hidden)").count() == 1, "点出售弹出确认上架窗")
        check(host.locator("css=.crow").count() == 2, "确认窗按种列 2 行")
        s = host.locator("css=#cfmsum").inner_text()
        check("2 种 · 3 件" in s, "汇总显示 2 种 · 3 件: " + s)
        tot_buyer = expA0["listing"] * 2 + expB0["listing"]
        tot_net = expA0["received"] * 2 + expB0["received"]
        check(money(tot_buyer) in s and money(tot_net) in s,
              f"汇总金额正确 买 {money(tot_buyer)} 到手 {money(tot_net)}: {s}")
        base = host.locator("css=#cfmbase").inner_text()
        check("压价 −$0.05" in base and "未压价" not in base, "基准行显示压价 −$0.05: " + base)
        row0 = host.locator("css=.crow").nth(0)
        check(row0.locator("css=.cqty").inner_text() == "×2", "第一行数量 ×2")
        check(row0.locator("css=.cprice").input_value() == f"{expA0['listing']/100:.2f}",
              "第一行默认买家价 1.10，实际 " + row0.locator("css=.cprice").input_value())
        check(row0.locator("css=.cnet").inner_text() == money(expA0["received"]),
              "第一行到手价与引擎一致: " + row0.locator("css=.cnet").inner_text())

        # ---- 单行改价 0.99 ----
        row0.locator("css=.cprice").fill("0.99")
        row0.locator("css=.cprice").press("Enter")
        page.wait_for_timeout(150)
        expA1 = plan(itemA, {"undercut": 5, "overrides": {"a1": 99, "a2": 99}})
        check(expA1["ok"] and expA1["listing"] == 99 and expA1["overridden"] is True,
              "override 定价 99 生效: " + json.dumps(expA1))
        check(row0.locator("css=.cprice").input_value() == "0.99", "改价后输入框为 0.99")
        check(row0.locator("css=.cnet").inner_text() == money(expA1["received"]),
              "改价后到手价重算: " + row0.locator("css=.cnet").inner_text())
        check(row0.locator("css=.csub").inner_text().find("已改") >= 0, "改价行标注已改")
        base = host.locator("css=#cfmbase").inner_text()
        check("已改 1 项" in base, "基准行显示已改 1 项: " + base)
        tot_buyer = expA1["listing"] * 2 + expB0["listing"]
        tot_net = expA1["received"] * 2 + expB0["received"]
        s = host.locator("css=#cfmsum").inner_text()
        check(money(tot_buyer) in s and money(tot_net) in s, "改价后汇总同步更新: " + s)

        # ---- ± 微调 ----
        row0.locator("css=.cinc").click()
        page.wait_for_timeout(80)
        check(row0.locator("css=.cprice").input_value() == "1.00", "步进 + 后 1.00")
        row0.locator("css=.cdec").click()
        page.wait_for_timeout(80)
        check(row0.locator("css=.cprice").input_value() == "0.99", "步进 − 后回到 0.99")

        # ---- 非法输入 ----
        row0.locator("css=.cprice").fill("0")
        page.wait_for_timeout(80)
        check(host.locator("css=#cfmok").is_disabled(), "非法价 0 时禁用上架按钮")
        check("bad" in (row0.get_attribute("class") or ""), "非法价行标红")
        row0.locator("css=.cprice").press("Enter")
        page.wait_for_timeout(120)
        check(row0.locator("css=.cprice").input_value() == "0.99", "失焦/回车恢复上一次有效价 0.99")
        check(host.locator("css=#cfmok").is_enabled(), "恢复后上架按钮重新可用")

        # ---- 取消不提交，重开恢复默认价 ----
        host.locator("css=#cfmcancel").click()
        page.wait_for_timeout(150)
        check(host.locator("css=#cmask.hidden").count() == 1, "取消关闭弹窗")
        check(len(SELL_REQUESTS) == 0, "取消后零提交")
        host.locator("css=#sellsel").click()
        page.wait_for_timeout(200)
        row0 = host.locator("css=.crow").nth(0)
        check(row0.locator("css=.cprice").input_value() == f"{expA0['listing']/100:.2f}",
              "重开弹窗恢复默认价 1.10")

        # ---- 再次改价并确认提交 ----
        row0.locator("css=.cprice").fill("0.99")
        row0.locator("css=.cprice").press("Enter")
        page.wait_for_timeout(120)
        host.locator("css=#cfmok").click()
        page.wait_for_timeout(300)
        check(host.locator("css=#cmask.hidden").count() == 1, "确认后弹窗关闭")
        page.wait_for_timeout(5200)
        check(len(SELL_REQUESTS) == 3, "确认后串行提交 3 件，实际 " + str(len(SELL_REQUESTS)))
        by_id = {}
        for raw in SELL_REQUESTS:
            q = parse_qs(raw)
            by_id[q["assetid"][0]] = int(q["price"][0])
        expA1 = plan(itemA, {"undercut": 5, "overrides": {"a1": 99, "a2": 99}})
        check(by_id.get("a1") == expA1["received"] and by_id.get("a2") == expA1["received"],
              f"a1/a2 按改价后到手价提交 {expA1['received']}，实际 {by_id}")
        check(by_id.get("b1") == expB0["received"],
              f"b1 保持批量压价到手价 {expB0['received']}，实际 {by_id}")
        check(host.locator("css=.card").count() == 0, "售出后卡片移除")
        check(not errors, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
