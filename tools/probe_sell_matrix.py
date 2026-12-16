"""Systematically probe sellitem required fields with a real assetid but an
illegal low price (guaranteed rejection, nothing ever lists)."""
import sys, urllib.parse, time
sys.path.insert(0, r"E:/workbudy/2026-12-16-16-49-23/steam-inventory-manager")
from steam_inv.config import Config
from steam_inv.steam_client import SteamClient

c = SteamClient(Config())
c.resolve_identity()
b = c._get_bridge()
b.ensure()
inv = "https://steamcommunity.com/profiles/%s/inventory" % c.config.steamid
b._command("Page.navigate", {"url": inv})
time.sleep(4)
sid = b._eval("typeof g_sessionID!=='undefined'?g_sessionID:''")

raw = c.fetch_inventory(730)
a = [x for x in raw["assets"] if x["appid"] == 730][0]
print("asset", a["assetid"], "context", a["contextid"], "amount", a["amount"])

base = {
    "sessionid": sid,
    "appid": a["appid"],
    "contextid": a["contextid"],
    "itemid": a["assetid"],
    "amount": 1,
    "price": 1,
}
headers = {
    "Content-Type": "application/x-www-form-urlencoded",
    "Referer": inv,
    "X-Requested-With": "XMLHttpRequest",
    "Origin": "https://steamcommunity.com",
}

variants = {
    "base": {},
    "context_str": {"contextid": "2"},
    "amount_str": {"amount": "1"},
    "price_str": {"price": "1"},
    "both_str": {"contextid": "2", "amount": "1", "price": "1"},
    "billing": {"billing_country": "UA"},
    "total_fees": {"total_market_fees": "0"},
    "all_extra": {"contextid": "2", "amount": "1", "price": "1",
                  "billing_country": "UA", "total_market_fees": "0"},
}
for label, override in variants.items():
    body = {**base, **override}
    try:
        r = b.request("https://steamcommunity.com/market/sellitem/", method="POST",
                      headers=headers, body=urllib.parse.urlencode(body))
        print(f"{label:12} status={r.status_code} {r.text[:180]}")
    except Exception as e:
        print(f"{label:12} ERR {e}")
    time.sleep(0.8)

c.close()
print("DONE")
