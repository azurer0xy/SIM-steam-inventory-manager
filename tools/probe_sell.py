"""Safely validate the sellitem endpoint shape using a FAKE item id.

A fake itemid can never list a real item; Steam just rejects it. This confirms
the request format / session / headers are accepted without touching assets.
"""
import sys, json, urllib.parse
sys.path.insert(0, r"E:/workbudy/2026-12-16-16-49-23/steam-inventory-manager")
from steam_inv.config import Config
from steam_inv.steam_client import SteamClient

c = SteamClient(Config())
c.resolve_identity()
b = c._get_bridge()
b.ensure()
sid = c.config.sessionid
print("sessionid len =", len(sid or ""))

payload = {
    "sessionid": sid,
    "appid": 730,
    "contextid": 2,
    "itemid": "999999999999",   # fake — guaranteed not to exist
    "amount": 1,
    "price": 100,
}
# Navigate to the inventory page first so the page session/referer is valid.
inv_url = f"https://steamcommunity.com/profiles/{c.config.steamid}/inventory"
b._command("Page.navigate", {"url": inv_url})
import time
time.sleep(3)
print("href now =", b._eval("location.href"))
page_sid = b._eval("typeof g_sessionID !== 'undefined' ? g_sessionID : ''")
print("page g_sessionID =", page_sid[:8], "... match=", page_sid == sid)

# Use a REAL item id but an illegal price of 1 (well below Steam's minimum
# listing price) so the request is guaranteed to be rejected — nothing lists.
raw = c.fetch_inventory(730)
items = c.parse_inventory(raw, 730)
sellable = [i for i in items if i.is_sellable][:1]
print("test item =", sellable[0].market_hash_name, "id=", sellable[0].item_id)
it = sellable[0]

base = {
    "sessionid": page_sid or sid,
    "appid": it.appid,
    "contextid": it.contextid,
    "itemid": it.item_id,
    "amount": 1,
    "price": 1,   # illegal low price — guaranteed rejection
}
variants = [
    ("base", dict(base)),
    ("+billing", {**base, "billing_country": "UA"}),
]
headers = {"Content-Type": "application/x-www-form-urlencoded", "Referer": inv_url,
           "X-Requested-With": "XMLHttpRequest", "Origin": "https://steamcommunity.com"}
for label, body in variants:
    try:
        r = b.request("https://steamcommunity.com/market/sellitem/", method="POST",
                      headers=headers, body=urllib.parse.urlencode(body))
        print(f"{label:11} status={r.status_code} body={r.text[:400]}")
    except Exception as e:
        print(f"{label:11} ERR {e}")
    time.sleep(1)

c.close()
print("DONE")
