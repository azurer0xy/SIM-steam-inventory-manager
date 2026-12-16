"""End-to-end verification: wallet currency + real floor prices + asset ids."""
import sys, json
sys.path.insert(0, r"E:/workbudy/2026-12-16-16-49-23/steam-inventory-manager")
from steam_inv.config import Config
from steam_inv.steam_client import SteamClient

c = SteamClient(Config())
print("currency before detect =", c.config.currency)
sid = c.resolve_identity()
print("steamid =", sid)
print("currency after detect =", c.config.currency, "(expect 18 UAH)")
print("wallet_country =", c.config.wallet_country)
print("profile =", c.profile_info())

raw = c.fetch_inventory(730)
items = c.parse_inventory(raw, 730)
print("items =", len(items))
empty_ids = [i for i in items if not i.item_id]
print("empty item_id count =", len(empty_ids), "(expect 0)")
print("sample id =", items[0].item_id if items else None)

# fetch floor prices for a few marketable items
sellable = [i for i in items if i.is_sellable][:5]
print("\n--- real floor prices (wallet currency) ---")
for it in sellable:
    p = c.fetch_price(it.market_hash_name, it.appid)
    print(f"  {it.market_hash_name[:42]:42} -> {p} cents ({'' if p is None else p/100:.2f} ₴)")
c.close()
print("\nDONE")
