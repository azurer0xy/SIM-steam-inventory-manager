"""v1.5 Beta 端到端：费用明细/市场详情/账号抽屉/倒余额/收藏/全屏/移除暂停按钮。"""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import parse_qs, urlparse
import json, os, tempfile, time

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT)
DESCS = [
    {"classid": "1", "instanceid": "1", "marketable": 1, "market_hash_name": "ItemA", "market_fee": 0.10, "icon_url": "https://community.cloudflare.steamstatic.com/economy/image/a"},
    {"classid": "2", "instanceid": "1", "marketable": 1, "market_hash_name": "ItemB", "market_fee": 0.10, "icon_url": "https://community.cloudflare.steamstatic.com/economy/image/b"},
]
ASSETS = [
    {"assetid": "a1", "classid": "1", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
    {"assetid": "b1", "classid": "2", "instanceid": "1", "appid": 730, "contextid": 2, "amount": 1},
]
INV = {"success": True, "descriptions": DESCS, "assets": ASSETS}
PAGE = """<!DOCTYPE html><html><body><script>
window.g_steamID='76561198000000000';window.g_sessionID='TESTSESSION';
window.g_rgWalletInfo={wallet_currency_code:1,wallet_fee_percent:0.05,
wallet_publisher_fee_percent_default:0.10,wallet_fee_minimum:1,wallet_fee_base:0};
document.cookie='sessionid=TESTSESSION';
</script><h1>Mock Steam</h1></body></html>"""
SELL_REQ=[]
SKIN_REQ={"n":0}

def handler(route):
    u=route.request.url
    if "/inventory/" in u and "steamcommunity.com/my/inventory" not in u:
        return route.fulfill(status=200,content_type="application/json",body=json.dumps(INV))
    if "/market/orderbook" in u:
        return route.fulfill(status=200,content_type="application/json",body=json.dumps({"success":True,"data":{"success":True,"data":{"amtMinSellOrder":"115","amtMaxBuyOrder":"100","amtMinSellOrderCount":"5","amtMaxBuyOrderCount":"3"}}}))
    if "/priceoverview" in u:
        name=parse_qs(urlparse(u).query).get("market_hash_name",[""])[0]
        return route.fulfill(status=200,content_type="application/json",body=json.dumps({"success":True,"lowest_price":"$1.15" if "ItemA" in name else "$2.00","median_price":"$1.20","volume":"42"}))
    if "/pricehistory/" in u:
        now=int(time.time()*1000)
        pts=[]
        for i in range(10):
            ts=time.strftime("%b %d %Y %H: +0", time.gmtime((now-(9-i)*24*3600*1000)/1000))
            pts.append([ts,"$1.%02d"%(10+i%4),"5"])
        return route.fulfill(status=200,content_type="application/json",body=json.dumps({"success":True,"prices":pts}))
    if "/market/listings/" in u:
        return route.fulfill(status=200,content_type="text/html",body='<div class="market_listing_num_listings_qty">123</div>')
    if "/market/myhistory/render/" in u:
        html='<div class="market_listing_row"><div class="market_listing_item_name">ItemZ</div><span class="market_listing_price">$3.50</span><div class="market_listing_gainorloss">+</div><div class="market_listing_date">Dec 20</div></div>'
        return route.fulfill(status=200,content_type="application/json",body=json.dumps({"success":True,"total_count":1,"results_html":html}))
    if "/market/sellitem" in u:
        SELL_REQ.append(route.request.post_data or "")
        return route.fulfill(status=200,content_type="application/json",body=json.dumps({"success":True}))
    if "economy/image" in u:
        return route.fulfill(status=200,content_type="image/svg+xml",body='<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#234"/></svg>')
    if "skinport.com/v1/items" in u:
        SKIN_REQ["n"]+=1
        rows=[]
        for nm,pr in (("ItemA",0.95),("ItemB",1.80)):
            rows.append({"market_hash_name":nm,"min_price":pr,"quantity":80})
        return route.fulfill(status=200,content_type="application/json",body=json.dumps(rows))
    if "market.csgo.com" in u or "waxpeer.com" in u:
        return route.fulfill(status=200,content_type="application/json",body=json.dumps({"items":[]}))
    if "open.steamdt.com/open/cs2/v1/price/batch" in u:
        auth=route.request.headers.get("authorization","")
        if "test-dt-key" not in auth:
            return route.fulfill(status=401,content_type="application/json",body=json.dumps({"success":False,"errorMsg":"unauthorized"}))
        return route.fulfill(status=200,content_type="application/json",body=json.dumps({"success":True,"data":[
            {"marketHashName":"ItemA","dataList":[{"platform":"BUFF","sellPrice":7.0,"sellCount":25,"biddingPrice":6.5},{"platform":"YOUPIN","sellPrice":6.8,"sellCount":40,"biddingPrice":6.3}]},
            {"marketHashName":"ItemB","dataList":[{"platform":"BUFF","sellPrice":12.0,"sellCount":12},{"platform":"YOUPIN","sellPrice":11.5,"sellCount":8}]}
        ]}))
    if "open.er-api.com/v6/latest/CNY" in u:
        return route.fulfill(status=200,content_type="application/json",body=json.dumps({"rates":{"CNY":1,"USD":0.14,"UAH":5.8}}))
    return route.fulfill(status=200,content_type="text/html",body=PAGE)

def main():
    res=[]
    def check(c,m):
        assert c,m; res.append(m)
    with tempfile.TemporaryDirectory() as profile, sync_playwright() as p:
        kw=dict(user_data_dir=profile,headless=True,args=[f"--disable-extensions-except={EXT}",f"--load-extension={EXT}","--no-sandbox"])
        if os.name=="nt":
            for exe in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"):
                if Path(exe).exists(): kw["executable_path"]=exe; break
        ctx=p.chromium.launch_persistent_context(**kw)
        ctx.route("**/*",handler)
        page=ctx.new_page(); errs=[]
        page.on("pageerror",lambda e: errs.append(str(e)))
        page.add_init_script("try{localStorage.setItem('sim_steamdt_key','test-dt-key')}catch(e){}")
        page.goto("https://steamcommunity.com/my/inventory/#730_2",wait_until="domcontentloaded",timeout=30000)
        page.wait_for_function("window.SteamSeller&&window.SteamSeller.lastPriceRun&&window.SteamSeller.lastPriceRun.done===2",timeout=15000)
        host=page.locator("#__sbs_host__")
        host.locator("css=#fab").click(); page.wait_for_timeout(300)
        check(host.locator("css=.card").count()==2,"2 张物品卡渲染")
        # 8 remove pause main UI
        check(not host.locator("css=#stop").is_visible(),"主界面默认不显示暂停/停止按钮")
        check(not host.locator("css=#underamt").is_visible(),"压价条已移出主界面")
        # 1/5 sell secondary panel fee details
        host.locator("css=#pricingbtn").click(); page.wait_for_timeout(200)
        check(host.locator("css=#sellmask:not(.hidden)").count()==1,"定价按钮打开出售二级面板")
        ft=host.locator("css=#feeSample").inner_text()
        for k in ("初始最低价","上架挂牌价","手续费合计","卖家到手价"):
            check(k in ft,"费用明细包含 "+k)
        host.locator("css=#underamt").fill("0.05"); host.locator("css=#underamt").press("Tab"); page.wait_for_timeout(150)
        ft=host.locator("css=#feeSample").inner_text()
        check("$1.10" in ft,"压价 0.05 后挂牌价显示 $1.10: "+ft)
        check("−$0.13" in ft,"手续费明细显示: "+ft)
        check("$0.97" in ft,"到手价按引擎计算 $0.97: "+ft)
        host.locator("css=#spx").click()
        # 2 market details
        host.locator("css=.card .detailbtn").first.click()
        page.wait_for_function("document.querySelector('#__sbs_host__').shadowRoot.querySelector('#detailmask') && !document.querySelector('#__sbs_host__').shadowRoot.querySelector('#detailmask').classList.contains('hidden')",timeout=5000)
        page.wait_for_timeout(500)
        dt=host.locator("css=#dbody").inner_text()
        check("最高求购价" in dt and "$1.00" in dt,"详情显示最高求购价 $1.00: "+dt[:120])
        check("日成交量" in dt and "42" in dt,"详情显示日成交量 42")
        check("在售挂单" in dt and "123" in dt,"详情显示在售挂单 123")
        check(host.locator("css=#dbody svg path").count()>=1,"详情含 SVG 几何走势图")
        host.locator("css=#dfav").click(); page.wait_for_timeout(100)
        check("已收藏" in host.locator("css=#dfav").inner_text(),"详情内可收藏")
        host.locator("css=#dx").click()
        # 6 favorites
        host.locator("css=#favonly").click(); page.wait_for_timeout(100)
        check(host.locator("css=.card").count()==1,"仅看收藏显示 1 种")
        check(host.locator("css=.favbtn.on").count()==1,"收藏按钮高亮")
        host.locator("css=#favonly").click(); page.wait_for_timeout(100)
        # 7 display modes
        host.locator("css=#modebtn").click(); page.wait_for_timeout(100)
        check("full" in (host.locator("css=#panel").get_attribute("class") or ""),"全屏模式切换")
        host.locator("css=#modebtn").click(); page.wait_for_timeout(100)
        check("full" not in (host.locator("css=#panel").get_attribute("class") or ""),"可切回浮窗模式")
        # 3 account drawer + sell ledger
        host.locator("css=.card .chk").first.check()
        host.locator("css=#sellsel").click(); page.wait_for_timeout(150)
        host.locator("css=#cfmok").click(); page.wait_for_timeout(700)
        host.locator("css=#acctbtn").click(); page.wait_for_timeout(300)
        check("open" in (host.locator("css=#side").get_attribute("class") or ""),"头像旁按钮打开账号抽屉")
        at=host.locator("css=#sidebody").inner_text()
        check("交易总额（挂牌）" in at and "已售件数" in at,"账号页显示交易总额/已售件数")
        check("$1.10" in at,"刚售出物品写入本地台账 $1.10: "+at[:200])
        host.locator("css=#sidetabs button[data-tab='history']").click(); page.wait_for_timeout(100)
        ht=host.locator("css=#sidebody").inner_text()
        check("ItemA" in ht,"交易记录含已售物品 ItemA")
        host.locator("css=#hsync").click(); page.wait_for_timeout(500)
        check("ItemZ" in host.locator("css=#sidebody").inner_text(),"可同步 Steam 远程历史")
        # 4 balance flip
        host.locator("css=#sidetabs button[data-tab='arb']").click()
        page.wait_for_timeout(1200)
        ab=host.locator("css=#sidebody").inner_text()
        check("倒余额" in host.locator("css=#sideTitle").inner_text(),"倒余额页签标题")
        check("Skinport" in ab or "没有匹配" in ab,"倒余额显示平台/提示: "+ab[:180])
        check("BUFF163" in ab,"第三方 SteamDT 返回 BUFF 报价: "+ab[:260])
        check("悠悠有品" in ab or "UU" in ab,"第三方 SteamDT 返回悠悠有品(UU) 报价: "+ab[:260])
        check("已启用" in ab,"SteamDT Key 配置区显示已启用")
        # 6 favorite tab
        host.locator("css=#sidetabs button[data-tab='fav']").click(); page.wait_for_timeout(100)
        check("ItemA" in host.locator("css=#sidebody").inner_text(),"收藏页签列出 ItemA")
        host.locator("css=#sx").click()
        check(not errs,"无页面 JS 异常: "+str(errs[:2]))
        ctx.close()
    print(f"PASS {len(res)} checks")
    for r in res: print("  -",r)

if __name__=="__main__": main()
