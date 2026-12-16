"""Probe wallet currency precisely and test real inventory item prices."""
import sys, time, json, re
sys.path.insert(0, r"E:/workbudy/2026-12-16-16-49-23/steam-inventory-manager")

from steam_inv.config import Config
from steam_inv.steam_client import SteamClient

config = Config()
client = SteamClient(config)
b = client._get_bridge()
b.ensure()
print("steamid =", client.resolve_identity())

# Identify wallet currency by asking priceoverview in several codes and reading symbol.
KNOWN = "AK-47 | Redline (Field-Tested)"
print("\n--- currency symbol map via a known item ---")
for cur in (18, 34, 23, 1, 22, 28):
    try:
        r = b.request("https://steamcommunity.com/market/priceoverview/", params={
            "appid": 730, "market_hash_name": KNOWN, "currency": cur})
        print(f"  currency={cur:>2} -> {r.text[:120]}")
    except Exception as e:
        print(f"  currency={cur} ERR {e}")
    time.sleep(0.7)

print("\n--- fetching real inventory (730) ---")
raw = client.fetch_inventory(730)
items = client.parse_inventory(raw, 730)
print("items:", len(items))
sellable = [i for i in items if i.marketable]
print("marketable:", len(sellable))
for it in sellable[:6]:
    print("  ", repr(it.market_hash_name))

print("\n--- price tests on real names (wallet code 18) ---")
for it in sellable[:3]:
    try:
        r = b.request("https://steamcommunity.com/market/priceoverview/", params={
            "appid": it.appid, "market_hash_name": it.market_hash_name, "currency": 18})
        print(f"  {it.market_hash_name[:40]:40} -> {r.status_code} {r.text[:130]}")
    except Exception as e:
        print("  ERR", e)
    time.sleep(0.9)

client.close()
print("\nDONE")
