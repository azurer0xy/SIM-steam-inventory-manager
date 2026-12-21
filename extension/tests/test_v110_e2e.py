"""v1.10 端到端回归：抓价直播、非阻塞选择/提交、切换游戏中断、价格排序。

场景：
  1) 底价未抓完时：已取到价的卡片立即刷新、可勾选、可打开确认弹窗；取消后完成全量抓价，
     再验证价格高低 / 默认入库排序；
  2) 底价抓取中切换库存分类：下拉框不被禁用；切换后旧抓价中止并加载新游戏库存/底价；
  3) 底价未完成时直接勾选已取到价物品并确认上架：抓价自动中止、出售成功且无 JS 异常。
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, os, re, shutil, tempfile, time

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
CATALOG_JS = """
window.g_rgAppContextData = {
  "730": {"appid": 730, "name": "Counter-Strike 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 4}}},
  "570": {"appid": 570, "name": "Dota 2",
          "rgContexts": {"2": {"id": "2", "name": "Inventory", "asset_count": 3}}}
};
"""
COMMON = """window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_balance:123456,
wallet_fee_percent:0.05,wallet_publisher_fee_percent_default:0.10,
wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
"""

MARKET_JS = """window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_balance:123456,
wallet_fee_percent:0.05,wallet_publisher_fee_percent_default:0.10,
wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
"""
PAGE_MARKET = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Market</h1><script>""" + MARKET_JS + CATALOG_JS + """</script></body></html>"""
PAGE_INV = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Inventory</h1><script>""" + COMMON + CATALOG_JS + """</script></body></html>"""


def inv_body(names, appid=730, ctx=2, prefix="a"):
    return {
        "success": True,
        "descriptions": [
            {"classid": str(i + 1), "instanceid": str(ctx), "marketable": 1, "tradable": 1,
             "market_hash_name": n, "market_fee": 0.10}
            for i, n in enumerate(names)
        ],
        "assets": [
            {"assetid": f"{prefix}{i}", "classid": str(i + 1), "instanceid": str(ctx),
             "appid": appid, "contextid": ctx, "amount": 1}
            for i in range(len(names))
        ],
    }


def ob_body(low):
    return {"success": True, "data": {"data": {"success": True,
            "amtMinSellOrder": str(low), "amtMaxBuyOrder": str(max(1, low - 50)),
            "rgCompactSellOrders": [str(low), "1"], "rgCompactBuyOrders": ["1", "1"]}}}


def edge_executable():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
        if Path(p).exists():
            return p
    return None


def rmtree_retry(path):
    for _ in range(6):
        try:
            shutil.rmtree(path); return
        except OSError:
            time.sleep(0.3)
    shutil.rmtree(path, ignore_errors=True)



def add_fetch_delay(page, delay_ms, pred_js):
    """在页面内异步延迟 orderbook 响应（不阻塞 Playwright 事件循环）。"""
    js = """((delayMs, predSrc) => {
      const pred = new Function('name', 'return (' + predSrc + ')(name);');
      const orig = window.fetch;
      window.fetch = async function(url, opts) {
        const u = String(url || '');
        if (u.indexOf('/market/orderbook/') !== -1) {
          let name = '';
          try {
            const q = new URL(u, location.origin).searchParams;
            const qp = JSON.parse(q.get('qp') || '[]');
            name = qp[1] || '';
          } catch (e) {}
          if (pred(name)) await new Promise(r => setTimeout(r, delayMs));
        }
        return orig.call(this, url, opts);
      };
    })(%d, %s);""" % (delay_ms, json.dumps(pred_js))
    page.add_init_script(js)

def new_context(p, profile):
    kwargs = dict(user_data_dir=profile, headless=True,
                  args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
    exe = edge_executable() if os.name == "nt" else None
    if exe:
        kwargs["executable_path"] = exe
    return p.chromium.launch_persistent_context(**kwargs)


def scenario_partial_sort_submit():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)
    profile = tempfile.mkdtemp(prefix="v110-a-")
    names = ["ItemA", "ItemB", "ItemC", "ItemD"]
    prices = {"ItemA": 1000, "ItemB": 4000, "ItemC": 2000, "ItemD": 3000}
    sells = []
    try:
        with sync_playwright() as p:
            ctx = new_context(p, profile)
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            add_fetch_delay(page, 750, "name => name !== 'ItemA'")

            def handler(route):
                u = route.request.url
                if "/inventory/" in u and "/market/" not in u:
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps(inv_body(names)))
                if "/market/search/render/" in u:
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps({"success": False}))
                if "/market/orderbook/" in u:
                    q = parse_qs(urlparse(u).query)
                    qp = json.loads(q.get("qp", ["[]"])[0])
                    nm = qp[1] if len(qp) > 1 else ""
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps(ob_body(prices.get(nm, 1000))))
                if "/market/sellitem/" in u:
                    body = route.request.post_data or ""
                    sells.append(body)
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps({"success": True}))
                if "steamstatic.com" in u or "example.invalid" in u:
                    return route.fulfill(status=200, content_type="image/svg+xml",
                                         body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"></svg>')
                return route.fulfill(status=200, content_type="text/html", body=PAGE_MARKET)

            page.route("**/*", handler)
            page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(1200)
            host = page.locator("#__sbs_host__")
            host.locator("css=#fab").click()
            page.wait_for_timeout(150)
            host.locator("css=#inv").evaluate("el=>el.click()")
            page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.card').length === 4", timeout=8000)
            host.locator("css=#price").evaluate("el=>el.click()")
            # 应已有首件价格直播刷新，同时整体尚未完成
            page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelector('.card .pr')?.innerText.includes('$10.00')", timeout=5000)
            lab = host.locator("css=#progresslab").inner_text()
            check("4/4" not in lab and "100%" not in lab, f"应处于部分完成状态，实际进度: {lab!r}")
            # 勾选首个已取价卡片应可勾选、一键出售按钮可用
            first_card = host.locator("css=.card").first
            check(first_card.locator("css=.chk").is_enabled(), "抓价中已取价卡片复选框应可用")
            first_card.locator("css=.chk").check()
            check(host.locator("css=#sellsel").is_enabled(), "抓价中选中有价物品后出售按钮应可用")
            host.locator("css=#sellsel").evaluate("el=>el.click()")
            page.wait_for_timeout(200)
            check(host.locator("css=#cmask").evaluate("el=>!el.classList.contains('hidden')"), "抓价中应可打开确认弹窗")
            check(host.locator("css=#cfmok").is_enabled(), "抓价中确认上架按钮应可用")
            host.locator("css=#cfmcancel").evaluate("el=>el.click()")
            page.wait_for_function("() => window.SteamSeller.lastPriceRun && window.SteamSeller.lastPriceRun.done === 4", timeout=10000)
            page.wait_for_timeout(400)
            # 价格排序
            def card_names():
                return host.locator("css=.card .nm").all_inner_texts()
            host.locator("css=#sortby").select_option("price_desc")
            page.wait_for_timeout(150)
            check(card_names() == ["ItemB", "ItemD", "ItemC", "ItemA"], f"价格降序不正确: {card_names()}")
            host.locator("css=#sortby").select_option("price_asc")
            page.wait_for_timeout(150)
            check(card_names() == ["ItemA", "ItemC", "ItemD", "ItemB"], f"价格升序不正确: {card_names()}")
            host.locator("css=#sortby").select_option("default")
            page.wait_for_timeout(150)
            check(card_names() == names, f"默认入库排序不正确: {card_names()}")
            check(not errors, f"无 JS 异常: {errors}")
            ctx.close()
    finally:
        rmtree_retry(profile)
    return results


def scenario_switch_game():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)
    profile = tempfile.mkdtemp(prefix="v110-b-")
    old_calls = []
    new_calls = []
    try:
        with sync_playwright() as p:
            ctx = new_context(p, profile)
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            add_fetch_delay(page, 350, "name => name.startsWith('Slow')")

            def handler(route):
                u = route.request.url
                if re.search(r"/inventory/\d+/\d+/\d+", u):
                    if "/570/" in u:
                        body = inv_body(["DotaA", "DotaB", "DotaC"], appid=570, prefix="d")
                    else:
                        body = inv_body([f"Slow{i}" for i in range(20)], appid=730)
                    return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
                if "/market/search/render/" in u:
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps({"success": False}))
                if "/market/orderbook/" in u:
                    q = parse_qs(urlparse(u).query)
                    qp = json.loads(q.get("qp", ["[]"])[0])
                    nm = qp[1] if len(qp) > 1 else ""
                    if nm.startswith("Slow"):
                        old_calls.append(nm)
                        low = 1000
                    else:
                        new_calls.append(nm)
                        low = 1234
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps(ob_body(low)))
                if "/priceoverview/" in u:
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps({"success": True, "lowest_price": "$99.99"}))
                if "/profiles/" in u and "/inventory" in u:
                    return route.fulfill(status=200, content_type="text/html", body=PAGE_INV)
                if urlparse(u).path.rstrip("/") == "/market":
                    return route.fulfill(status=200, content_type="text/html", body=PAGE_MARKET)
                return route.fulfill(status=200, content_type="text/html", body=PAGE_INV)

            page.route("**/*", handler)
            page.goto("https://steamcommunity.com/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(800)
            host = page.locator("#__sbs_host__")
            host.locator("css=#fab").click()
            # 自动流程开始抓 CS2 底价
            page.wait_for_function("() => window.SteamSeller && window.SteamSeller.lastPriceRun && window.SteamSeller.lastPriceRun.rounds >= 1", timeout=8000)
            page.wait_for_timeout(200)
            check(host.locator("css=#game").is_enabled(), "抓价中库存分类下拉框不应被禁用")
            check(host.locator("css=#game").evaluate("el=>el.value") == '730_2', "初始分类应为 730_2")
            old_before = len(old_calls)
            host.locator("css=#game").select_option("570_2")
            page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.card').length === 3 && [...document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.card .nm')].every(x=>x.innerText.startsWith('Dota'))", timeout=10000)
            page.wait_for_function("() => window.SteamSeller.lastPriceRun && window.SteamSeller.lastPriceRun.total === 3 && window.SteamSeller.lastPriceRun.done === 3", timeout=10000)
            page.wait_for_timeout(300)
            names = host.locator("css=.card .nm").all_inner_texts()
            prices = host.locator("css=.card .pr").all_inner_texts()
            check(names == ["DotaA", "DotaB", "DotaC"], f"切换后应显示新游戏库存: {names}")
            check(all("$12.34" in x for x in prices), f"新游戏物品应取到价: {prices}")
            check(len(new_calls) >= 1, "应请求新游戏底价")
            old_after = len(old_calls)
            # 切换后旧游戏不应继续大量开新请求；允许切换瞬间在途请求收尾
            check(old_after - old_before <= 4, f"切换后旧游戏抓价应尽快停止，新增 {old_after - old_before} 次")
            check(not errors, f"无 JS 异常: {errors}")
            ctx.close()
    finally:
        rmtree_retry(profile)
    return results


def scenario_sell_during_pricing():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)
    profile = tempfile.mkdtemp(prefix="v110-c-")
    names = ["SellA", "SellB", "SellC", "SellD", "SellE"]
    sells = []
    try:
        with sync_playwright() as p:
            ctx = new_context(p, profile)
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            add_fetch_delay(page, 1500, "name => name !== 'SellA'")

            def handler(route):
                u = route.request.url
                if "/inventory/" in u and "/market/" not in u:
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps(inv_body(names)))
                if "/market/search/render/" in u:
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps({"success": False}))
                if "/market/orderbook/" in u:
                    q = parse_qs(urlparse(u).query)
                    qp = json.loads(q.get("qp", ["[]"])[0])
                    nm = qp[1] if len(qp) > 1 else ""
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps(ob_body(1500 if nm == "SellA" else 2500)))
                if "/market/sellitem/" in u:
                    body = route.request.post_data or ""
                    sells.append(body)
                    return route.fulfill(status=200, content_type="application/json",
                                         body=json.dumps({"success": True}))
                if "steamstatic.com" in u or "example.invalid" in u:
                    return route.fulfill(status=200, content_type="image/svg+xml",
                                         body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"></svg>')
                return route.fulfill(status=200, content_type="text/html", body=PAGE_MARKET)

            page.route("**/*", handler)
            page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(1200)
            host = page.locator("#__sbs_host__")
            host.locator("css=#fab").click()
            page.wait_for_timeout(150)
            host.locator("css=#inv").evaluate("el=>el.click()")
            page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.card').length === 5", timeout=8000)
            host.locator("css=#price").evaluate("el=>el.click()")
            page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelector('.card .pr')?.innerText.includes('$15.00')", timeout=5000)
            check(not host.locator("css=#stop").is_visible(), "v1.5：抓价很快，主界面不再显示暂停/停止按钮")
            host.locator("css=.card").first.locator("css=.chk").check()
            host.locator("css=#sellsel").evaluate("el=>el.click()")
            page.wait_for_timeout(200)
            host.locator("css=#cfmok").evaluate("el=>el.click()")
            page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.card').length === 4", timeout=10000)
            check(len(sells) == 1 and "assetid=a0" in sells[0] and "assetid=a1" not in sells[0], f"应只上架已选且已取价的 SellA(a0)，实际 {sells}")
            run = page.evaluate("window.SteamSeller.lastPriceRun")
            check(run.get("aborted") is True, f"确认出售后应中止未完成抓价: {run}")
            check(not errors, f"无 JS 异常: {errors}")
            ctx.close()
    finally:
        rmtree_retry(profile)
    return results


def main():
    all_results = []
    for fn in (scenario_partial_sort_submit, scenario_switch_game, scenario_sell_during_pricing):
        all_results.extend(fn())
    print(f"PASS {len(all_results)} checks")
    for msg in all_results:
        print("  -", msg)


if __name__ == "__main__":
    main()