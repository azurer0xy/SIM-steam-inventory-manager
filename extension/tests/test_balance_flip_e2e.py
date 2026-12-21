"""倒余额（挂刀）模块端到端测试：真实 Chromium 扩展 + mock Steam / CSQAQ / 汇率。
覆盖：未配置可用提示与一次填写提示、错误 Token 报错不清配置、正确 Token 拉取并显示（UAH 汇率+求购价到手+CSQAQ 口径比例）、
Token 不回显/不进 URL、本地+sync 持久化、留空不覆盖、备份/恢复、清除、旧 localStorage 迁移、英文无残留中文。
运行：Linux 需 xvfb-run -a python3 /tmp/run_test.py extension/tests/test_balance_flip_e2e.py
"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, parse_qs
import json, os, re, tempfile

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
NAMES = ["ItemA", "ItemB"]
INV = {
    "success": True,
    "descriptions": [
        {"classid": str(i + 1), "instanceid": "1", "marketable": 1, "tradable": 1,
         "market_hash_name": n, "market_fee": 0.10}
        for i, n in enumerate(NAMES)
    ],
    "assets": [
        {"assetid": f"a{i}", "classid": str(i + 1), "instanceid": "1",
         "appid": 730, "contextid": 2, "amount": 1}
        for i in range(len(NAMES))
    ],
}
PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Mock Steam</h1><script>
window.g_steamID='76561198000000000'; window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency:18, wallet_currency_code:18, wallet_currency_name:'UAH',
  wallet_balance:77131, wallet_fee_percent:0.05, wallet_publisher_fee_percent_default:0.10,
  wallet_fee_minimum:1, wallet_fee_base:0};
window.g_rgAppContextData = {"730":{"appid":730,"name":"Counter-Strike 2","rgContexts":{"2":{"id":"2","name":"Inventory","asset_count":2}}}};
document.cookie='sessionid=TESTSESSION';
</script></body></html>"""

cq_calls = []
tp_calls = []
CQ_TOKEN = "CQTOKEN123"
CQ_BAD = "BADTOKEN999"
CQW = None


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
        low = 100 if name == "ItemA" else 200
        return route.fulfill(status=200, content_type="application/json", body=json.dumps(orderbook_body(low)))
    if "/market/priceoverview/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": False}))
    if "/market/myhistory/render/" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success": True, "total_count": 0, "results_html": ""}))
    if "open.er-api.com/v6/latest/CNY" in u:
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"rates": {"CNY": 1, "UAH": 5.8, "USD": 0.14}}))
    if "api.csqaq.com/api/v1/info/exchange_detail" in u:
        hdr = {k.lower(): v for k, v in route.request.headers.items()}
        token = hdr.get("apitoken", "")
        body = {}
        try: body = json.loads(route.request.post_data or "{}")
        except Exception: pass
        cq_calls.append({"token": token, "page": body.get("page_index"), "url": u, "body": body})
        if token != CQ_TOKEN:
            return route.fulfill(status=401, content_type="application/json", body=json.dumps({"code": 401, "msg": "invalid token"}))
        if body.get("page_index") == 1:
            rows = [
                {"market_hash_name": "ItemA", "name": "ItemA", "img": "https://example.invalid/itemA.png", "buff_sell_price": "100", "buff_sell_num": "30",
                 "yyyp_sell_price": "105", "yyyp_sell_num": "8", "steam_sell_price": "130", "steam_buy_price": "120"},
                {"market_hash_name": "ItemB", "name": "ItemB", "img": "", "buff_sell_price": "200", "buff_sell_num": "60",
                 "yyyp_sell_price": "205", "yyyp_sell_num": "7", "steam_sell_price": "230", "steam_buy_price": "210"},
            ]
            return route.fulfill(status=200, content_type="application/json", body=json.dumps({"code": 200, "data": rows}))
        if body.get("page_index") == 2:
            rows = [
                {"market_hash_name": "Left Wheel Case", "name": "左轮武器箱", "img": "https://example.invalid/case.png", "buff_sell_price": "13.82", "buff_sell_num": "3442",
                 "yyyp_sell_price": "0", "yyyp_sell_num": "0", "steam_sell_price": "19.5", "steam_buy_price": "18.42"},
            ]
            return route.fulfill(status=200, content_type="application/json", body=json.dumps({"code": 200, "data": rows}))
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"code": 200, "data": []}))
    if "api.skinport.com" in u or "market.csgo.com" in u or "api.waxpeer.com" in u:
        tp_calls.append(u)
        return route.fulfill(status=200, content_type="application/json", body="[]")
    if "steamstatic.com" in u or "example.invalid" in u:
        return route.fulfill(status=200, content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"></svg>')
    return route.fulfill(status=200, content_type="text/html", body=PAGE)


def get_sw(ctx):
    if ctx.service_workers:
        return ctx.service_workers[0]
    return ctx.wait_for_event("serviceworker", timeout=10000)


def storage_get(sw, area, keys=None):
    return sw.evaluate("([area, keys]) => new Promise(r => chrome.storage[area].get(keys, d => r(d || {})))", [area, keys])


def main():
    results = []
    def check(cond, msg):
        assert cond, msg
        results.append(msg)
    cjk = re.compile(r"[\u4e00-\u9fff]")
    with tempfile.TemporaryDirectory(prefix="sbs-arb-") as profile, sync_playwright() as p:
        kw = dict(user_data_dir=profile, headless=True,
                  args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--no-sandbox"])
        if os.name == "nt":
            for cand in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                         r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                         r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
                if Path(cand).exists(): kw["executable_path"] = cand; break
        ctx = p.chromium.launch_persistent_context(**kw)
        ctx.route("**/*", handler)
        page = ctx.new_page(); errs = []
        page.on("pageerror", lambda e: errs.append(str(e)))
        page.goto("https://steamcommunity.com/my/inventory/#730_2", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function("window.SteamSeller && window.SteamSeller.lastPriceRun && window.SteamSeller.lastPriceRun.done===2", timeout=15000)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click(); page.wait_for_timeout(250)
        host.locator("css=#acctbtn").click(); page.wait_for_timeout(250)
        check(host.locator("css=#sidetabs button[data-tab='arb']").count() == 1, "账号抽屉存在倒余额页签")
        host.locator("css=#sidetabs button[data-tab='arb']").click()
        page.wait_for_function("() => { const b=document.querySelector('#__sbs_host__').shadowRoot.querySelector('#sidebody'); return b && /暂无数据|No data/.test(b.innerText); }", timeout=8000)
        empty_txt = host.locator("css=#sidebody").inner_text()
        check("CSQAQ Token" in empty_txt, "未配置时给出 CSQAQ Token 引导")
        check("只需填写一次并点击" in empty_txt and "长期使用" in empty_txt, "未配置前显示一次填写即可长期使用的提示")
        check(host.locator("css=#arb_csqaq").get_attribute("placeholder") == "粘贴 CSQAQ ApiToken", "未配置 placeholder 正确")
        cq_href = host.locator("css=#sidebody a", has_text="获取 ApiToken").get_attribute("href")
        dt_href = host.locator("css=#sidebody a", has_text="获取 Key").get_attribute("href")
        check(cq_href == "https://docs.csqaq.com/doc-4588854", "CSQAQ 链接直达官方 Token/绑定 IP 指南: " + str(cq_href))
        check(dt_href == "https://www.steamdt.com/my/setting?type=api", "SteamDT 链接直达 API 管理页: " + str(dt_href))

        # 错误 Token：报错但配置保留
        host.locator("css=#arb_csqaq").fill(CQ_BAD)
        host.locator("css=#arb_csqaq_save").click()
        page.wait_for_function("() => { const m=document.querySelector('#__sbs_host__').shadowRoot.querySelector('#arbmsg'); return m && /Token 无效/.test(m.innerText); }", timeout=9000)
        check(host.locator("css=#arb_csqaq").get_attribute("placeholder") == "已配置（留空保持不变）", "错误 Token 仍显示已配置")
        check(host.locator("css=#arb_csqaq").input_value() == "", "保存后输入框清空")
        sw = get_sw(ctx)
        st = storage_get(sw, "local", ["sim_secret_cfg_v1"])
        check(st["sim_secret_cfg_v1"]["fields"]["csqaqToken"]["v"] == CQ_BAD, "错误 Token 已写入本地密钥仓库")

        # 正确 Token：拉取、换算、排序
        n_before = len(cq_calls)
        host.locator("css=#arb_csqaq").fill(CQ_TOKEN)
        host.locator("css=#arb_csqaq_save").click()
        # 首屏先出第 1 页 4 行，随后后台轮询自动补齐第 2 页武器箱（不手动刷新）
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length === 4", timeout=12000)
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length === 5", timeout=12000)
        body = host.locator("css=#sidebody").inner_text()
        check("左轮武器箱" in body and "0.862" in body and "3442" in body, "后台全量分页自动补出第 2 页武器箱: " + body[:300])
        check("₴580.00" in body and "₴696.00" in body and "₴605.52" in body, "UAH 汇率换算、Steam求购价与×0.87到手余额显示正确: " + body[:500])
        check("0.958" in body and "1.095" in body, "CSQAQ 截图口径比例 = 平台售价 ÷(求购价×0.87) 正确显示 0.958 / 1.095")
        check("Steam求购价" in body and "到手Steam余额" in body and "成交量" in body, "表头包含 Steam求购价 / 到手Steam余额 / 成交量")
        first_row = host.locator("css=.arbrow").first.inner_text()
        check("左轮武器箱" in first_row and "BUFF163" in first_row, "按比例从低到高排序，首行武器箱: " + first_row)
        first_img = host.locator("css=.arbrow").first.locator("css=img.arbico-img")
        check(first_img.count() == 1 and "case.png" in (first_img.get_attribute("src") or ""), "倒余额列表显示物品缩略图")
        check("ItemA" not in host.locator("css=#arb_csqaq").input_value(), "Token 不回显输入框")
        check(CQ_TOKEN not in host.locator("css=#sidebody").inner_html(), "面板 DOM 不含 Token 明文")
        check(host.locator("css=#arb_csqaq").get_attribute("placeholder") == "已配置（留空保持不变）", "已配置 placeholder 正确")
        page.wait_for_timeout(1500)  # 等后台抓取第 3 页（空页）并标记 done
        new_calls = cq_calls[n_before:]
        check(new_calls and all(c["token"] == CQ_TOKEN for c in new_calls), "ApiToken 只放在请求头")
        check(all(CQ_TOKEN not in c["url"] for c in cq_calls), "Token 不进入 URL")
        check([c["page"] for c in new_calls[:3]] == [1, 2, 3], "CSQAQ 分页抓取第 1/2/3 页并在空页停止")
        check(all(c["body"].get("sort_by") == 1 for c in new_calls), "CSQAQ 请求按 Steam 求购价（sort_by=1）排序")
        st = storage_get(sw, "local", ["sim_secret_cfg_v1"])
        sy = storage_get(sw, "sync", ["sim_secret_cfg_v1"])
        check(st["sim_secret_cfg_v1"]["fields"]["csqaqToken"]["v"] == CQ_TOKEN, "本地密钥仓库结构正确")
        check(sy.get("sim_secret_cfg_v1", {}).get("fields", {}).get("csqaqToken", {}).get("v") == CQ_TOKEN, "sync 镜像写入成功")
        check(st["sim_secret_cfg_v1"]["fields"]["csqaqToken"]["at"] > 0, "密钥字段带时间戳")

        # 新增筛选：自定义成交量 / 比例上限（成本/余额）/ 平台价上限 / 物品搜索 / 排序 / 重置
        host.locator("css=#arb_minvol").fill("40")
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length === 2", timeout=3000)
        check("左轮武器箱" in host.locator("css=.arbrow").first.inner_text() and "ItemB" in host.locator("css=#arbrows").inner_text(), "自定义成交量 ≥40 保留武器箱与 ItemB")
        host.locator("css=#arb_minvol").fill("")
        host.locator("css=#arb_maxratio").fill("0.9")
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length === 1", timeout=3000)
        check("0.862" in host.locator("css=.arbrow").first.inner_text(), "比例 ≤0.9 只保留武器箱（0.862）")
        host.locator("css=#arb_maxratio").fill("")
        host.locator("css=#arb_maxprice").fill("700")
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length === 3", timeout=3000)
        check(host.locator("css=#arbrows").inner_text().count("ItemA") == 2 and "左轮武器箱" in host.locator("css=#arbrows").inner_text(), "平台价 ≤700 保留 ItemA 两平台与武器箱")
        host.locator("css=#arb_maxprice").fill("")
        host.locator("css=#arb_q").fill("ItemB")
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length === 2", timeout=3000)
        check(all("ItemB" in host.locator("css=.arbrow").nth(i).inner_text() for i in range(2)), "物品搜索过滤到 ItemB")
        host.locator("css=#arb_q").fill("武器箱")
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length === 1", timeout=3000)
        check("左轮武器箱" in host.locator("css=.arbrow").first.inner_text(), "搜索武器箱能直接找到 CSQAQ 全量数据里的武器箱")
        host.locator("css=#arb_q").fill("")
        host.locator("css=#arb_sort").select_option("volume")
        page.wait_for_function("() => { const r=document.querySelector('#__sbs_host__').shadowRoot.querySelector('.arbrow'); return r && /左轮武器箱/.test(r.innerText); }", timeout=3000)
        check("左轮武器箱" in host.locator("css=.arbrow").first.inner_text(), "按成交量降序排序首行武器箱（3442）")
        host.locator("css=#arb_reset").click()
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length === 5", timeout=3000)
        check(host.locator("css=#arb_q").input_value() == "" and host.locator("css=#arb_minvol").input_value() == "", "重置清空筛选条件")
        first_row = host.locator("css=.arbrow").first.inner_text()
        check("左轮武器箱" in first_row and "BUFF163" in first_row, "重置后恢复比例升序首行武器箱/BUFF163")

        # 留空保存不清空
        host.locator("css=#arb_csqaq_save").click(); page.wait_for_timeout(200)
        check("留空保持不变" in host.locator("css=#arbmsg").inner_text(), "留空保存提示未修改")
        check(host.locator("css=#arb_csqaq").get_attribute("placeholder") == "已配置（留空保持不变）", "留空保存后仍为已配置")

        # 备份 / 恢复
        host.locator("css=#arb_backup").click(); page.wait_for_timeout(200)
        backup_text = host.locator("css=#arb_iotext").input_value()
        check(CQ_TOKEN in backup_text and '"module": "balance-flip"' in backup_text, "显式备份才导出 Token 明文")
        host.locator("css=#arb_ioclose").click(); page.wait_for_timeout(100)
        host.locator("css=#arb_csqaq_clear").click()
        page.wait_for_function("() => !document.querySelector('#__sbs_host__').shadowRoot.querySelector('#arb_csqaq_clear')", timeout=6000)
        page.wait_for_timeout(100)
        st = storage_get(sw, "local", ["sim_secret_cfg_v1"])
        check(st["sim_secret_cfg_v1"]["fields"]["csqaqToken"]["v"] == "", "清除后留空值标记")
        check(st["sim_secret_cfg_v1"]["fields"]["csqaqToken"]["at"] > 0, "清除标记带时间戳")
        host.locator("css=#arb_restore").click(); page.wait_for_timeout(100)
        check(host.locator("css=#arb_iotext").input_value() == "", "恢复备份时输入框为空（不残留旧备份）")
        host.locator("css=#arb_iotext").fill(backup_text)
        host.locator("css=#arb_ioapply").click()
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelector('#arb_csqaq_clear')", timeout=6000)
        st = storage_get(sw, "local", ["sim_secret_cfg_v1"])
        check(st["sim_secret_cfg_v1"]["fields"]["csqaqToken"]["v"] == CQ_TOKEN, "备份恢复 Token 成功")

        # 重载页面（模拟重启扩展/页面）：配置仍在，无需重填
        page.reload(wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function("window.SteamSeller && window.SteamSeller.lastPriceRun && window.SteamSeller.lastPriceRun.done===2", timeout=15000)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click(); page.wait_for_timeout(200)
        host.locator("css=#acctbtn").click(); page.wait_for_timeout(200)
        host.locator("css=#sidetabs button[data-tab='arb']").click()
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelector('#arb_csqaq_clear')", timeout=8000)
        check(host.locator("css=#arb_csqaq").get_attribute("placeholder") == "已配置（留空保持不变）", "页面重载后仍为已配置")

        # 旧 localStorage SteamDT key 一次性迁移
        page.evaluate("localStorage.setItem('sim_steamdt_key', 'LEGTOK')")
        page.reload(wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function("window.SteamSeller && window.SteamSeller.lastPriceRun && window.SteamSeller.lastPriceRun.done===2", timeout=15000)
        host = page.locator("#__sbs_host__")
        host.locator("css=#fab").click(); page.wait_for_timeout(200)
        host.locator("css=#acctbtn").click(); page.wait_for_timeout(200)
        host.locator("css=#sidetabs button[data-tab='arb']").click()
        page.wait_for_function("() => !localStorage.getItem('sim_steamdt_key')", timeout=8000)
        st = storage_get(sw, "local", ["sim_secret_cfg_v1"])
        check(st["sim_secret_cfg_v1"]["fields"].get("steamdtKey", {}).get("v") == "LEGTOK", "旧 localStorage SteamDT Key 迁移到密钥仓库")
        check(page.evaluate("localStorage.getItem('sim_steamdt_key')") is None, "迁移成功后清理旧 localStorage")
        check(host.locator("css=#arb_steamdt").get_attribute("placeholder") == "已配置（留空保持不变）", "SteamDT 状态显示已配置")

        # 英文界面无残留中文（运行中切换语言，已打开的抽屉应立即重绘）
        host.locator("css=#lang").evaluate("el => el.click()"); page.wait_for_timeout(500)
        tab_txt = host.locator("css=#sidetabs button[data-tab='arb']").inner_text()
        page.wait_for_function("() => document.querySelector('#__sbs_host__').shadowRoot.querySelectorAll('.arbrow').length >= 2", timeout=8000)
        side_txt = host.locator("css=#sidebody").inner_text()
        check(tab_txt.strip() == "Balance flip", "英文页签翻译正确: " + tab_txt)
        check(not cjk.search(side_txt), "英文倒余额界面无残留中文: " + repr(side_txt[:300]))
        check("Save" in side_txt and "Clear" in side_txt and "Back up tokens" in side_txt, "英文按钮翻译完整")
        check(not errs, "无页面 JS 异常: " + str(errs[:2]))
        ctx.close()
    print(f"PASS {len(results)} checks")
    for r in results: print("  -", r)

if __name__ == "__main__":
    main()
