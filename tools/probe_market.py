"""Probe which Steam market endpoint reliably returns the real lowest price.

Runs inside the logged-in Edge session via the CDP browser bridge.
"""
import sys, time, json, re
sys.path.insert(0, r"E:/workbudy/2026-12-16-16-49-23/steam-inventory-manager")

from steam_inv.config import Config
from steam_inv.steam_client import SteamClient

TEST = [
    (730, "AK-47 | Redline (Field-Tested)"),
    (730, "CS2 Case Hardened"),
]

client = SteamClient(Config())
b = client._get_bridge()
b.ensure()
print("href =", b._eval("location.href"))
print("steamid =", b.current_steamid())
print("wallet/profile =", json.dumps(client.profile_info(), ensure_cn=False, default=str) if False else client.profile_info())

# Detect wallet currency code from market page HTML
try:
    html = b.request("https://steamcommunity.com/market/").text
    m = re.search(r'wallet_country_code.{0,40}?([A-Z]{2})', html)
    c = re.search(r'currency_code.{0,40}?(\d+)', html)
    print("wallet country ~=", m.group(1) if m else None, "currency_code ~=", c.group(1) if c else None)
    # show a few currency hints
    for pat in [r'"currency_code":\s*(\d+)', r'g_rgWalletInfo\s*=\s*(\{[^}]+\})']:
        found = re.findall(pat, html)
        print("  pat", pat[:20], "->", found[:2])
except Exception as e:
    print("market page probe failed:", e)

for appid, name in TEST:
    print("\n===", appid, name, "===")
    for cur in (23, 1, 28, None):
        params = {"appid": appid, "market_hash_name": name}
        if cur is not None:
            params["currency"] = cur
        try:
            r = b.request("https://steamcommunity.com/market/priceoverview/", params=params)
            print(f" priceoverview currency={cur}: status={r.status_code} body={r.text[:220]}")
        except Exception as e:
            print(f" priceoverview currency={cur}: ERR {e}")
        time.sleep(1.2)

    # listings page HTML — look for embedded lowest price
    try:
        from urllib.parse import quote
        url = f"https://steamcommunity.com/market/listings/{appid}/{quote(name)}"
        r = b.request(url)
        txt = r.text
        print(f" listings page: status={r.status_code} len={len(txt)}")
        for pat in [
            r'market_listing_price_listings_block.{0,400}',
            r'g_rgListingInfo\s*=\s*(\{.{0,400})',
            r'lowest_price.{0,120}',
            r'data-price="(\d+)"',
        ]:
            found = re.findall(pat, txt, re.S)
            print("   ", pat[:28], "->", (found[0][:200] if found else None))
    except Exception as e:
        print(" listings page ERR:", e)

client.close()
print("\nDONE")
