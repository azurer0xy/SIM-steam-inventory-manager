"""乌克兰钱包（UAH, currency=18）端到端回归：
  - UAH 不受第三方批量 API 支持：不发任何 Skinport / Market.CSGO / Waxpeer 请求；
  - 自动回退 Steam orderbook 精准抓价（36 件，>=8 件仍走精准兜底）；
  - Steam UAH 市场仅整数格里夫纳挂牌：底价显示为 ₴x.00，插件不做额外取整或截断；
  - 页面无 JS 异常。
运行：Linux 需 xvfb-run -a python3 /tmp/run_e2e_headed.py extension/tests/test_uah_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, os, re, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
N = 36
NAMES = [f"Uah Unique Item {i}" for i in range(N)]
INV = {
    "success": True,
    "descriptions": [
        {"classid": str(i + 1), "instanceid": "1", "marketable": 1, "tradable": 1,
         "market_hash_name": n, "market_fee": 0.10} for i, n in enumerate(NAMES)
    ],
    "assets": [
        {"assetid": f"u{i}", "classid": str(i + 1), "instanceid": "1",
         "appid": 730, "contextid": 2, "amount": 1} for i in range(N)
    ],
}
CATALOG_JS = """
window.g_rgAppContextData = {"730":{"appid":730,"name":"Counter-Strike 2","rgContexts":{"2":{"id":"2","name":"Inventory","asset_count":36}}}};
"""
COMMON = """window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency:18, wallet_currency_code:18, wallet_currency_name:'UAH',
  wallet_balance:77131, wallet_fee_percent:0.05, wallet_publisher_fee_percent_default:0.10,
  wallet_fee_minimum:1, wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
"""
PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Steam UAH</h1><script>
""" + COMMON + CATALOG_JS + """
</script></body></html>"""

ob_calls = []
pv_calls = []
tp_calls = []


def orderbook_body(low):
    return {"success": True, "data": {"data": {
        "success": True, "amtMinSellOrder": str(low), "amtMaxBuyOrder": str(max(1, low - 100)),
        "rgCompactSellOrders": [str(low), "1"], "rgCompactBuyOrders": [str(max(1, low - 100)), "1"],
    }}}


def handler(route):
    u = route.request.url
    if re.search(r"/inventory/\d+/\d+/\d+", u):
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook/" in u:
        q = parse_qs(urlparse(u).query)
        qp = json.loads(q.get("qp", ["[]"])[0])
        name = qp[1] if len(qp) > 1 else ""
        idx = NAMES.index(name) if name in NAMES else 0
        low = 1000 + idx * 100  # Steam UAH 整数挂牌：₴10.00、₴11.00…
        ob_calls.append(name)
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(orderbook_body(low)))
    if "/market/priceoverview/" in u:
        pv_calls.append(u)
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "open.er-api.com/v6/latest/CNY" in u:
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"result": "success", "base_code": "CNY",
                                              "rates": {"CNY": 1, "USD": 0.14, "UAH": 5.8}}))
    if "steamstatic.com" in u or "example.invalid" in u:
        return route.fulfill(status=200, content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"></svg>')
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def main():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)
    with tempfile.TemporaryDirectory(prefix="sbs-uah-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        exe = None
        for cand in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                     r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                     r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
            if Path(cand).exists():
                exe = cand
                break
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        ctx.on("request", lambda r: tp_calls.append(r.url) if any(h in r.url for h in ("api.skinport.com", "market.csgo.com", "api.waxpeer.com")) else None)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.add_init_script(
            "try{localStorage.setItem('sim_cny_fx_v1', JSON.stringify({currency:'UAH',rate:5.8,"
            "rates:{CNY:1,USD:0.14,UAH:5.8},at:Date.now(),source:'test'}))}catch(e){}")
        page.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function(
            "() => window.SteamSeller && window.SteamSeller.lastPriceRun"
            " && window.SteamSeller.lastPriceRun.done === 36", timeout=25000)
        page.wait_for_timeout(400)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(150)
        check(page.evaluate("window.SteamSeller.meta.currency_name") == "UAH", "钱包币种识别为 UAH")
        check(page.evaluate("window.SteamSeller.meta.price_unit") == 100, "UAH 最小货币单位为 100")
        run = page.evaluate("window.SteamSeller.lastPriceRun")
        check(run.get("priced") == 36 and run.get("failed") == 0, f"36 件全部精准取价: {run}")
        check(len(ob_calls) == 36, f"36 件均走 Steam orderbook，实际 {len(ob_calls)}")
        check(len(pv_calls) == 0, f"orderbook 成功后不回退 priceoverview，实际 {len(pv_calls)}")
        check(len(tp_calls) == 0, f"UAH 不请求第三方批量 API，实际 {tp_calls[:3]}")
        prices = host.locator("css=.card .pr").all_inner_texts()
        check(len(prices) == 36, f"36 张卡片有价格，实际 {len(prices)}")
        check(all(re.match(r"^₴\d+\.00 / 件$", x.strip()) for x in prices),
              f"UAH 底价显示为整数格里夫纳 x.00: {prices[:5]}")
        check("₴10.00" in prices[0] or any("₴10.00" in x for x in prices), f"首件价格 ₴10.00: {prices[:3]}")
        # 默认钱包原币 + 人民币参考小字
        page.wait_for_function(
            "() => { const c=document.querySelector('#__sbs_host__').shadowRoot.querySelector('.card .cardcny');"
            " return c && c.textContent.includes('¥'); }", timeout=8000)
        ref0 = host.locator("css=.card .cardcny").first.inner_text()
        check("≈ ¥1.72" in ref0, f"默认钱包原币下方显示人民币参考 ≈ ¥1.72: {ref0!r}")
        # 顶栏保留账号、设置与关闭（v1.5.3：账号入口移到设置旁）；定价入口移入底部出售抽屉
        hd = host.locator("css=#panel .hd .hdacts button")
        check(hd.count() == 3 and host.locator("css=#panel .hd #acctbtn").count() == 1
              and host.locator("css=#panel .hd #setbtn").count() == 1
              and host.locator("css=#panel .hd #x").count() == 1, "顶栏保留账号/设置/关闭按钮")
        check(host.locator("css=#panel .hd #acctbtn + #setbtn").count() == 1
              and host.locator("css=#panel .hd #acctbtn svg").count() == 1,
              "账号按钮紧邻设置图标并使用新 SVG 图标")
        check(host.locator("css=#panel .hd #modebtn").count() == 0
              and host.locator("css=#panel .hd #lang").count() == 0
              and host.locator("css=#panel .hd #upd").count() == 0, "全屏/语言/更新已移出顶栏")
        check(host.locator("css=#sellzone #pricingbtn").count() == 1, "定价详情入口位于底部出售抽屉")
        check(host.locator("css=#quick #pricingbtn").count() == 0, "快捷栏不再保留旧定价按钮")
        # 统一设置抽屉
        host.locator("css=#setbtn").click()
        page.wait_for_timeout(150)
        check(host.locator("css=#setdrawer.open").count() == 1, "设置按钮打开统一的设置抽屉")
        sd = host.locator("css=#setdrawer").inner_text()
        for k in ("价格显示单位", "窗口模式", "界面语言", "检查更新"):
            check(k in sd, f"设置抽屉包含 {k}")
        check(host.locator("css=#setdrawer #modebtn").count() == 1
              and host.locator("css=#setdrawer #lang").count() == 1
              and host.locator("css=#setdrawer #upd").count() == 1,
              "全屏/语言/更新控件统一收进设置抽屉")
        check(host.locator("css=#setdrawer #updatebar").count() == 1, "更新栏位于设置抽屉内")
        # 预设显示货币：人民币 CNY（1 UAH = 1/5.8 CNY，10 UAH -> ¥1.72）
        host.locator("css=#cursel").select_option("22")
        page.wait_for_function(
            "() => { const p=document.querySelector('#__sbs_host__').shadowRoot.querySelector('.card .pr');"
            " return p && p.textContent.includes('¥1.72'); }", timeout=8000)
        page.wait_for_timeout(150)
        disp_prices = host.locator("css=.card .pr").all_inner_texts()
        check(all(re.match(r"^¥\d+\.\d{2} / 件$", x.strip()) for x in disp_prices),
              f"预设人民币后全部卡片按 CNY 显示: {disp_prices[:4]}")
        check(disp_prices[0].strip() == "¥1.72 / 件", f"10 UAH 换算为 ¥1.72: {disp_prices[0]!r}")
        native_sub = host.locator("css=.card .cardcny").first.inner_text()
        check("₴10.00" in native_sub, f"显示换算后卡片小字回显钱包原币 ₴10.00: {native_sub!r}")
        check("on" in (host.locator("css=#setbtn").get_attribute("class") or ""), "非原币显示时设置按钮高亮提示")
        set_tip = host.locator("css=#setbtn").get_attribute("title") or ""
        check("显示单位" in set_tip and "CNY" in set_tip, f"设置按钮提示当前显示单位: {set_tip!r}")
        # 自定义显示单位：1 UAH = 7 积分，10 UAH -> 70.00 积分
        host.locator("css=#cursel").select_option("__custom__")
        page.wait_for_timeout(120)
        check(host.locator("css=#curcustom").is_visible(), "选择自定义单位后展开符号与汇率输入")
        host.locator("css=#cursym").fill("积分")
        host.locator("css=#curratein").fill("7")
        host.locator("css=#curapply").click()
        page.wait_for_function(
            "() => { const p=document.querySelector('#__sbs_host__').shadowRoot.querySelector('.card .pr');"
            " return p && p.textContent.includes('70.00 积分'); }", timeout=5000)
        custom_prices = host.locator("css=.card .pr").all_inner_texts()
        check(all("积分" in x for x in custom_prices) and custom_prices[0].strip() == "70.00 积分 / 件",
              f"自定义单位按 1 UAH=7 积分显示: {custom_prices[:3]}")
        custom_sub = host.locator("css=.card .cardcny").first.inner_text()
        check("₴10.00" in custom_sub, f"自定义单位下仍回显钱包原币: {custom_sub!r}")
        # 恢复钱包原币
        host.locator("css=#curreset").click()
        page.wait_for_timeout(250)
        restored = host.locator("css=.card .pr").all_inner_texts()
        check(all(re.match(r"^₴\d+\.00 / 件$", x.strip()) for x in restored),
              f"恢复钱包原币后回到 ₴x.00: {restored[:3]}")
        check(host.locator("css=#curcustom").is_hidden(), "恢复原币后自定义输入区收起")
        host.locator("css=#setx").click()
        page.wait_for_timeout(100)
        check(host.locator("css=#setdrawer.open").count() == 0, "设置抽屉可关闭")
        # 定价面板：主金额按显示币种，费用小字回显钱包原币，压价输入仍标明钱包币种
        host.locator("css=#setbtn").click()
        page.wait_for_timeout(120)
        host.locator("css=#cursel").select_option("22")
        page.wait_for_timeout(250)
        host.locator("css=#setx").click()
        page.wait_for_timeout(100)
        host.locator("css=#pricingbtn").click()
        page.wait_for_timeout(250)
        check(host.locator("css=#sellmask:not(.hidden)").count() == 1, "底部定价栏打开定价面板")
        check("UAH" in host.locator("css=#pbcur").inner_text(), "压价输入币种仍标明钱包币种 UAH")
        fee = host.locator("css=#feePreview").inner_text()
        check("¥" in fee and "实际钱包" in fee and "₴" in fee, f"费用明细按 CNY 显示并附钱包原币: {fee[:160]!r}")
        sample = host.locator("css=#feeSample").inner_text()
        check("¥1.72" in sample and "₴10.00" in sample, f"单件示例同时显示 CNY 与钱包原币: {sample[:160]!r}")
        host.locator("css=#spx").click()
        page.wait_for_timeout(100)
        check(not errors, f"无页面 JS 异常: {errors}")
        ctx.close()
    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
