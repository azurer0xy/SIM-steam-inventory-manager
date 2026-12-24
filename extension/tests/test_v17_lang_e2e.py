"""v1.7 端到端回归：语言切换完整（英文界面不残留中文）。

覆盖：
  1) 英文首屏：主面板、抽屉、复选框标签、卡片数量、隐藏提示、属性/aria/title；
  2) 英文预览汇总、确认上架弹窗（含非法价提示、取消/上架按钮）；
  3) 英文出售日志、更新栏成功/失败提示；
  4) 中文→英文切换后清空旧语言日志/更新栏并全界面无中文；
  5) popup 英文界面与选项无中文。
运行：Linux 需 xvfb-run -a python extension/tests/test_v17_lang_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse
import json, re, os, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
CJK = re.compile(r'[\u3400-\u9fff]')

DESCS = [
    {"classid": "1", "instanceid": "1", "marketable": 1, "market_hash_name": "ItemA"},
    {"classid": "2", "instanceid": "1", "marketable": 0, "market_hash_name": "UnsellableX"},
]
ASSETS = [
    {"assetid": "a1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "a2", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "h1", "classid": "2", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
]
INV = {"success": True, "descriptions": DESCS, "assets": ASSETS}
SELL_REQUESTS = []
STATE = {"gh_fail": False}
PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Inventory</h1><script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
 wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
window.g_rgAppContextData={
 "730":{"appid":730,"name":"Counter-Strike 2","rgContexts":{"2":{"id":"2","name":"Inventory","asset_count":3}}},
 "753":{"appid":753,"name":"Steam","rgContexts":{"6":{"id":"6","name":"Cards","asset_count":0}}}
};
document.cookie='sessionid=TESTSESSION';
</script></body></html>"""


def handler(route):
    u = route.request.url
    if re.search(r"/inventory/\d+/\d+/\d+", u):
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(INV))
    if "/market/orderbook" in u:
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True,
                                              "data": {"data": {"success": True,
                                                                "amtMinSellOrder": "1000"}}}))
    if "/priceoverview" in u:
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"success": True, "lowest_price": "$10.00"}))
    if "/sellitem" in u:
        SELL_REQUESTS.append(route.request.post_data or "")
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": True}))
    if "raw.githubusercontent.com" in u:
        if STATE["gh_fail"]:
            return route.fulfill(status=500, content_type="application/json", body="{}")
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps({"version": "9.9.9", "tag": "v9.9.9", "prerelease": False,
                                              "url": "https://github.com/example/releases/tag/v9.9.9"}))
    if "api.github.com/repos/" in u:
        if STATE["gh_fail"]:
            return route.fulfill(status=500, content_type="application/json", body="{}")
        if "/releases" in u:
            return route.fulfill(status=200, content_type="application/json",
                                 body=json.dumps([{"tag_name": "v9.9.9", "prerelease": False, "draft": False,
                                                   "html_url": "https://github.com/example/releases/tag/v9.9.9",
                                                   "assets": []}]))
        return route.fulfill(status=200, content_type="application/json",
                             body=json.dumps([{"name": "v9.9.9"}]))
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
    check(manifest["version"] == "1.5.2", "manifest 版本为 1.5.2: " + manifest["version"])

    with tempfile.TemporaryDirectory(prefix="sbs-v17-") as profile, sync_playwright() as p:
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
        ctx.route("**/*", handler)
        page.add_init_script("try{localStorage.setItem('sim_lang','en')}catch(e){}")
        page.goto("https://steamcommunity.com/my/inventory/#730_2",
                  wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function(
            "window.SteamSeller && document.querySelector('#__sbs_host__')"
            " && document.querySelector('#__sbs_host__').shadowRoot.querySelector('.card .pr')"
            " && document.querySelector('#__sbs_host__').shadowRoot.querySelector('.card .pr')"
            ".textContent.includes('$10.00')", timeout=15000)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click()
        page.wait_for_timeout(250)

        def scan_cn(label, selectors=None):
            js = """(sels) => {
              const sh=document.querySelector('#__sbs_host__').shadowRoot;
              const texts=[];
              (sels||['#panel','#cbox','#drawer','#setdrawer','#updatebar']).forEach(sel=>{
                const el=sh.querySelector(sel); if(el) texts.push(el.innerText||'');
              });
              const attrs=[];
              sh.querySelectorAll('*').forEach(el=>{
                ['title','aria-label','placeholder'].forEach(a=>{
                  if(el.hasAttribute(a)) attrs.push(el.tagName+'#'+el.id+'.'+el.className+'['+a+']='+el.getAttribute(a));
                });
              });
              return {txt:texts.join(String.fromCharCode(10)), attrs};
            }"""
            data = page.evaluate(js, selectors)
            bad_t = [l for l in data["txt"].splitlines() if CJK.search(l)]
            bad_a = [a for a in data["attrs"] if CJK.search(a)]
            check(not bad_t and not bad_a,
                  f"{label} 无中文残留 text={bad_t[:4]} attrs={bad_a[:4]}")

        # 1) 首屏主面板 + 卡片数量/隐藏提示/日志
        scan_cn("英文首屏")
        cards = host.locator("css=.card")
        check(cards.count() == 1, "堆叠为 1 张卡片")
        qty_text = host.locator("css=.qtymax").inner_text()
        check("total" in qty_text and "件" not in qty_text, "卡片数量英文: " + qty_text)
        hidetip = host.locator("css=#hidetip").inner_text()
        check("Auto-hidden 1" in hidetip and "件" not in hidetip, "隐藏提示英文: " + hidetip)
        log = host.locator("css=#log").inner_text()
        check("Loaded" in log or "Prices" in log, "日志为英文")
        check(not CJK.search(log), "首屏日志无中文: " + log[:120])
        check(host.locator("css=.chkwrap").get_attribute("title") == "Select to sell all selected items",
              "卡片勾选提示英文")

        # 2) 抽屉 + 预览
        host.locator("css=#filterbtn").click()
        page.wait_for_timeout(150)
        scan_cn("英文抽屉")
        check(host.locator("css=#hideunsellable + span").inner_text() == "Hide unsellable",
              "隐藏不可售标签英文")
        check(host.locator("css=#hidepriceless + span").inner_text() == "Hide no-price",
              "隐藏无底价标签英文")
        host.locator("css=#pricingbtn").click()
        page.wait_for_timeout(120)
        host.locator("css=#preview").click()
        page.wait_for_timeout(200)
        sumtxt = host.locator("css=#sum").inner_text()
        check("Preview:" in sumtxt and "items listable" in sumtxt, "预览汇总英文: " + sumtxt)
        check(not CJK.search(sumtxt), "预览汇总无中文")
        check(not CJK.search(host.locator("css=#log").inner_text()), "预览日志无中文")
        host.locator("css=#spx").click()
        page.wait_for_timeout(100)
        host.locator("css=#drawerclose").click()

        # 3) 确认弹窗 + 非法价 + 成功出售
        host.locator("css=#selall").click()
        host.locator("css=#sellsel").click()
        page.wait_for_timeout(250)
        box = host.locator("css=#cbox")
        check(box.is_visible(), "确认弹窗可见")
        boxtxt = box.inner_text()
        for word in ("Confirm listings", "Buyers pay", "List for sale", "Cancel"):
            check(word in boxtxt, f"确认弹窗含英文 {word}")
        scan_cn("英文确认弹窗")
        row0 = host.locator("css=.crow").nth(0)
        row0.locator("css=.cprice").fill("0")
        page.wait_for_timeout(150)
        sub = row0.locator("css=.csub").inner_text()
        check("Invalid price" in sub and not CJK.search(sub), "非法价提示英文: " + sub)
        row0.locator("css=.cprice").press("Enter")
        page.wait_for_timeout(150)
        sub2 = row0.locator("css=.csub").inner_text()
        check("Low $10.00" in sub2 and not CJK.search(sub2), "失焦恢复默认价英文: " + sub2)
        row0.locator("css=.cprice").fill("9.00")
        row0.locator("css=.cprice").press("Enter")
        page.wait_for_timeout(150)
        host.locator("css=#cfmok").click()
        page.wait_for_timeout(300)
        check(host.locator("css=#cmask.hidden").count() == 1, "确认后弹窗关闭")
        page.wait_for_function(
            "document.querySelector('#__sbs_host__').shadowRoot.querySelector('#log')"
            ".innerText.includes('Done:')", timeout=12000)
        log2 = host.locator("css=#log").inner_text()
        check("Starting batch sale" in log2 and "Done:" in log2, "出售日志英文: " + log2[:160])
        check(not CJK.search(log2), "出售日志无中文: " + log2[:160])
        check(len(SELL_REQUESTS) == 2, "提交 2 件，实际 %d" % len(SELL_REQUESTS))

        # 4) 更新栏成功/失败英文（更新栏位于统一设置抽屉）
        host.locator("css=#setbtn").click()
        page.wait_for_timeout(150)
        check(host.locator("css=#setdrawer.open").count() == 1, "设置抽屉打开")
        host.locator("css=#upd").click()
        page.wait_for_function(
            "document.querySelector('#__sbs_host__').shadowRoot.querySelector('#updatebar')"
            ".innerText.includes('New version')", timeout=10000)
        ub = host.locator("css=#updatebar").inner_text()
        check("New version" in ub and "View update" in ub and not CJK.search(ub),
              "更新成功提示英文: " + ub)
        STATE["gh_fail"] = True
        host.locator("css=#upd").click()
        page.wait_for_function(
            "document.querySelector('#__sbs_host__').shadowRoot.querySelector('#updatebar')"
            ".innerText.includes('Check failed')", timeout=10000)
        ub2 = host.locator("css=#updatebar").inner_text()
        check("View manually" in ub2 and not CJK.search(ub2), "更新失败提示英文: " + ub2)
        check(not CJK.search(host.locator("css=#log").inner_text()), "更新日志无中文")

        # 5) 切中文再切英文：清旧日志/更新栏，全程英文无中文
        host.locator("css=#lang").click()
        page.wait_for_timeout(300)
        check(host.locator("css=#log").inner_text().strip() == "已切换为中文",
              "切中文后日志重置为中文提示")
        host.locator("css=#lang").click()
        page.wait_for_timeout(400)
        log3 = host.locator("css=#log").inner_text()
        check(log3.strip() == "Switched to English", "切英文后清空旧中文日志: " + log3[:120])
        check(host.locator("css=#updatebar").inner_text().strip() == "", "切换语言清空旧语言更新栏")
        scan_cn("中文切回英文后")

        # 5a) 英文设置抽屉：自定义显示单位与提示全程英文
        host.locator("css=#cursel").select_option("__custom__")
        page.wait_for_timeout(150)
        host.locator("css=#cursym").fill("pts")
        host.locator("css=#curratein").fill("0.1")
        host.locator("css=#curapply").click()
        page.wait_for_timeout(250)
        hint = host.locator("css=#currate").inner_text()
        check("Custom: 1 USD = 0.100 pts" in hint and "display conversion only" in hint,
              "英文自定义显示单位提示: " + hint)
        scan_cn("英文自定义显示单位抽屉")
        host.locator("css=#curreset").click()
        page.wait_for_timeout(200)
        hint_back = host.locator("css=#currate").inner_text()
        check("wallet currency" in hint_back and not CJK.search(hint_back),
              "英文界面恢复钱包原币提示: " + hint_back)
        host.locator("css=#setx").click()
        page.wait_for_timeout(100)

        # 5b) 引擎中文错误消息在英文界面下翻译（未登录错误）
        page.evaluate("window.g_steamID='0'")
        host.locator("css=#inv").evaluate("el=>el.click()")
        page.wait_for_function(
            "document.querySelector('#__sbs_host__').shadowRoot.querySelector('#log')"
            ".innerText.includes('Inventory failed:')", timeout=8000)
        errlog = host.locator("css=#log").inner_text()
        check("Not signed in to Steam" in errlog, "引擎错误日志英文: " + errlog.strip())
        check(not CJK.search(errlog), "引擎错误日志无中文: " + errlog.strip())
        check(len(errors) == 0, "无页面 JS 异常: " + str(errors[:2]))
        ctx.close()

    # 6) popup 英文静态/回退界面无中文
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=edge_executable() if os.name == "nt" else None)
        ctx2 = browser.new_context(locale="en-US")
        pp = ctx2.new_page()
        pp.goto((ROOT / "popup.html").as_uri(), wait_until="load")
        pp.wait_for_timeout(350)
        body = pp.locator("body").inner_text()
        check(not CJK.search(body), "popup 英文界面无中文: " + str([l for l in body.splitlines() if CJK.search(l)]))
        opts = pp.locator("#game option").all_inner_texts()
        check(opts and not any(CJK.search(t) for t in opts), "popup 英文选项无中文: " + str(opts))
        check(pp.locator("html").get_attribute("lang") == "en", "popup 英文 lang=en")
        ctx2.close()

    print(f"PASS {len(results)} checks")
    for r in results:
        print("  -", r)


if __name__ == "__main__":
    main()
