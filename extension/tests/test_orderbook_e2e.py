"""SEE 同款 orderbook 底价链路端到端测试（真实浏览器加载扩展 + mock Steam）。

覆盖用户反馈的「底价抓不到」根因场景：
  1) Steam 真实双层响应 {success, data:{success, data:{amtMinSellOrder...}}} 能被解析
  2) 主路径成功时不回退 priceoverview（旧版只读一层 data，必然静默回退）
  3) qp 参数与 SEE 一致：JSON.stringify([appid, market_hash_name])，appid 为数字
  4) sessionStorage 缓存命中：刷新页面后不再请求 orderbook，价格保持不变
  5) 无 JS 异常

运行：python extension/tests/test_orderbook_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, os, shutil, tempfile, time

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)

INV = {
    "success": True,
    "descriptions": [
        {"classid": "1", "instanceid": "1", "marketable": 1, "market_hash_name": "REAL_ORDERBOOK_ITEM"},
        {"classid": "2", "instanceid": "2", "marketable": 1, "market_hash_name": "REAL_ORDERBOOK_ITEM_2"},
    ],
    "assets": [
        {"assetid": "a1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
        {"assetid": "a2", "classid": "2", "instanceid": "2", "appid": 730, "contextid": 2, "amount": 1},
    ],
}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';</script><h1>Mock Steam</h1></body></html>"""

OB_CALLS = []
PV_CALLS = []
ROUND = {"n": 1}


def orderbook_body(low):
    """Steam /market/orderbook 的真实双层结构（与 SEE buildOrderBook 对齐）。"""
    return {
        "success": True,
        "data": {
            "success": True,
            "data": {
                "amtMinSellOrder": str(low),
                "amtMaxBuyOrder": str(low - 100),
                "rgCompactSellOrders": [str(low), "1"],
                "rgCompactBuyOrders": [str(low - 100), "1"],
            },
        },
    }


def handler(route):
    u = route.request.url
    if "/inventory/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        q = parse_qs(urlparse(u).query)
        OB_CALLS.append(json.loads(q.get("qp", ["[]"])[0]))
        # 第二轮故意返回不同价格：若缓存生效，页面仍应显示第一轮价格
        lows = {"REAL_ORDERBOOK_ITEM": 12345, "REAL_ORDERBOOK_ITEM_2": 5555}
        name = OB_CALLS[-1][1] if len(OB_CALLS[-1]) > 1 else ""
        low = 999999 if ROUND["n"] > 1 else lows.get(name, 12345)
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps(orderbook_body(low)))
    if "/priceoverview" in u:
        PV_CALLS.append(u)
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": "$7.77"}))
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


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
            shutil.rmtree(path)
            return
        except OSError:
            time.sleep(0.3)
    shutil.rmtree(path, ignore_errors=True)


def main():
    results = []

    def check(cond, msg):
        assert cond, msg
        results.append(msg)

    profile = tempfile.mkdtemp(prefix="ob-ext-")
    try:
        with sync_playwright() as p:
            kwargs = dict(user_data_dir=profile, headless=False,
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
            page.goto("https://steamcommunity.com/market/", wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(1500)
            host = page.locator("#__sbs_host__")
            host.locator("css=#fab").click()
            host.locator("css=#inv").evaluate("el=>el.click()")
            page.wait_for_timeout(800)
            host.locator("css=#price").evaluate("el=>el.click()")
            page.wait_for_timeout(2600)

            log = host.locator("css=#log").inner_text()
            check("底价完成：2/2 件有市场价" in log, "双层 orderbook 主路径解析成功，2 件全部有价")
            check(len(OB_CALLS) == 2, f"每件各发 1 次 orderbook 请求，实际 {len(OB_CALLS)}")
            check(len(PV_CALLS) == 0, f"主路径成功时不应回退 priceoverview，实际 {len(PV_CALLS)} 次")
            check(all(isinstance(q[0], int) and q[0] == 730 for q in OB_CALLS),
                  "qp 第一项为数字 appid（与 SEE JSON.stringify([item.appid, name]) 一致）")
            check({q[1] for q in OB_CALLS} == {"REAL_ORDERBOOK_ITEM", "REAL_ORDERBOOK_ITEM_2"},
                  "qp 第二项为 market_hash_name")

            prices = host.locator("css=.card .pr").all_inner_texts()
            check(any("$123.45" in x for x in prices) and any("$55.55" in x for x in prices),
                  f"卡片显示 orderbook 整数最小单位换算后的价格: {prices}")

            cached = page.evaluate("sessionStorage.getItem('__sbs_price_cache__')")
            check(cached and "12345" in cached and "5555" in cached,
                  f"价格已写入 sessionStorage 缓存: {cached}")

            # 刷新后再次抓价：命中缓存，不应再发 orderbook / priceoverview
            ROUND["n"] = 2
            ob_before, pv_before = len(OB_CALLS), len(PV_CALLS)
            page.reload(wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(1500)
            host = page.locator("#__sbs_host__")
            host.locator("css=#fab").click()
            host.locator("css=#inv").evaluate("el=>el.click()")
            page.wait_for_timeout(800)
            host.locator("css=#price").evaluate("el=>el.click()")
            page.wait_for_timeout(1800)
            check(len(OB_CALLS) == ob_before and len(PV_CALLS) == pv_before,
                  "刷新页面后命中 sessionStorage 缓存，不再请求市场接口")
            prices2 = host.locator("css=.card .pr").all_inner_texts()
            check(any("$123.45" in x for x in prices2) and any("$55.55" in x for x in prices2),
                  f"缓存价格保持不变，未采用第二轮的新价格: {prices2}")
            check(not errors, f"无 JS 异常: {errors}")
            ctx.close()
    finally:
        rmtree_retry(profile)

    print(f"PASS {len(results)} checks")
    for msg in results:
        print("  -", msg)


if __name__ == "__main__":
    main()
