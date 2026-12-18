"""v1.4 端到端回归：抓底价不再「总抓不全、要手动再点一次」。

场景：
  1) 打开库存页自动抓库存 + 抓底价；每个物品首次 orderbook 请求返回 429
     （Retry-After 0.001s），引擎在队尾重试成功后一轮内全部补齐：
     - 无需任何手动点击；
     - run.rounds === 1 / failed === 0 / circuit_open === false；
     - 不回落 priceoverview（省严格配额）；
     - 所有卡片实时点亮并可直接出售。
  2) Steam 库存页内切换游戏标签（只改 URL hash 不刷新页面）：
     面板监听 hashchange 自动同步游戏、重抓新库存并自动抓底价。

运行：Linux 需 xvfb-run -a python extension/tests/test_v14_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, re, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

INV_730 = {
    "success": True,
    "descriptions": [
        {"classid": "1", "instanceid": "1", "marketable": 1,
         "market_hash_name": "ItemA", "market_fee": 0.10},
        {"classid": "2", "instanceid": "2", "marketable": 1,
         "market_hash_name": "ItemB", "market_fee": 0.10},
    ],
    "assets": [
        {"assetid": "a1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
        {"assetid": "a2", "classid": "2", "instanceid": "2", "appid": 730, "contextid": 2, "amount": 1},
    ],
}
INV_570 = {
    "success": True,
    "descriptions": [
        {"classid": "3", "instanceid": "3", "marketable": 1,
         "market_hash_name": "ItemC", "market_fee": 0.10},
    ],
    "assets": [
        {"assetid": "c1", "classid": "3", "instanceid": "3", "appid": 570, "contextid": 2, "amount": 1},
    ],
}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
 wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam Inventory</h1></body></html>"""

state = {"ob_first": {}, "ob_calls": 0, "pv_calls": 0, "inv_urls": []}


def handler(route):
    u = route.request.url
    # 只匹配库存接口 /inventory/<steamid>/<appid>/<ctx>；页面本身的 /my/inventory/ 不能拦截
    if re.search(r"/inventory/\d+/\d+/\d+", u):
        state["inv_urls"].append(u)
        body = INV_570 if "/570/" in u else INV_730
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    if "/market/orderbook" in u:
        state["ob_calls"] += 1
        qp = parse_qs(urlparse(u).query).get("qp", ["[]"])[0]
        key = qp
        seen = state["ob_first"].get(key, 0) + 1
        state["ob_first"][key] = seen
        if seen == 1:
            # 每个物品首次请求触发 429（Retry-After 极小，保持测试快）
            return route.fulfill(status=429, headers={"Retry-After": "0.001"},
                                 content_type="application/json", body="{}")
        # 真实 Steam 风格的双层 data
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True,
                                              "data": {"data": {"success": True,
                                                                "amtMinSellOrder": "1234"}}}))
    if "/priceoverview" in u:
        state["pv_calls"] += 1
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": "$9.99"}))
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

    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))

    with tempfile.TemporaryDirectory(prefix="sbs-v14-") as profile, sync_playwright() as p:
        kwargs = dict(user_data_dir=profile, headless=True,
                      args=[f"--disable-extensions-except={EXT}",
                            f"--load-extension={EXT}", "--no-sandbox"])
        exe = edge_executable() if os.name == "nt" else None
        if exe:
            kwargs["executable_path"] = exe
        ctx = p.chromium.launch_persistent_context(**kwargs)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", handler)
        page.goto("https://steamcommunity.com/my/inventory/#730_2",
                  wait_until="domcontentloaded", timeout=30000)

        # 等自动流程（抓库存 → 抓底价）完成第一轮，全程不点任何按钮
        page.wait_for_function(
            "window.SteamSeller && window.SteamSeller.lastPriceRun"
            " && window.SteamSeller.lastPriceRun.rounds === 1"
            " && window.SteamSeller.lastPriceRun.done === 2",
            timeout=15000)

        run = page.evaluate("window.SteamSeller.lastPriceRun")
        check(run["priced"] == 2 and run["failed"] == 0,
              "首次 429 后队尾重试：2 件全部取到价（无需手动续抓）")
        check(run["rounds"] == 1, "全部在同一轮补齐（rounds=1），不靠冷却续抓")
        check(run["circuit_open"] is False, "429 不触发熔断")
        check(state["pv_calls"] == 0,
              "orderbook 429 不回落 priceoverview（实际 pv=%d）" % state["pv_calls"])
        check(state["ob_calls"] == 4,
              "2 件 × (首次 429 + 重试成功) = 4 次 orderbook（实际 %d）" % state["ob_calls"])

        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(300)
        log = host.locator("css=#log").inner_text()
        check("底价完成" in log, "日志显示底价完成（未进入失败/冷却续抓分支）")
        check("底价结束" not in log and "底价已中止" not in log, "无失败/中止分支日志")
        check(host.locator("css=.card").count() == 2, "渲染 2 张物品卡")
        prs = host.locator("css=.card .pr").all_inner_texts()
        check(all("$12.34" in t for t in prs), "实时点亮后卡片显示 $12.34: " + str(prs))
        check(all(host.locator("css=.card .sellone").nth(i).is_enabled() for i in range(2)),
              "有价后出售按钮已启用")
        v = page.evaluate("window.SteamSeller.meta.version")
        check(v == manifest["version"], "引擎版本与 manifest 一致: " + str(v))

        # ---- 场景 2：库存页内切换游戏标签（只改 hash）自动重抓 ----
        before_inv = len(state["inv_urls"])
        page.evaluate("location.hash = '#570_2'")
        page.wait_for_function(
            "window.SteamSeller.lastPriceRun && window.SteamSeller.lastPriceRun.total === 1"
            " && window.SteamSeller.lastPriceRun.done === 1",
            timeout=15000)
        page.wait_for_timeout(400)
        check(len(state["inv_urls"]) > before_inv
              and any("/570/2" in u for u in state["inv_urls"]),
              "hashchange 后按新游戏自动抓库存（含 570/2）")
        check(host.locator("css=.card").count() == 1
              and "ItemC" in host.locator("css=.card .nm").first.inner_text(),
              "切换后网格显示新游戏物品 ItemC")
        pr = host.locator("css=.card .pr").first.inner_text()
        check("$12.34" in pr, "切换后自动抓到价: " + pr)
        log2 = host.locator("css=#log").inner_text()
        check("Dota 2" in log2 and "自动抓取库存并随后抓取底价" in log2,
              "切换游戏日志记录（已按库存页地址切换）")
        sel = host.locator("css=#game").input_value()
        check(sel == "570_2", "下拉框自动同步到 570_2，实际 " + sel)

        check(not errors, "无页面 JS 异常: " + str(errors))
        ctx.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()