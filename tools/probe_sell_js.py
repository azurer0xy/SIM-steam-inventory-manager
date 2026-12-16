"""Inspect the inventory page's JS to learn the exact sellitem payload fields."""
import sys, re, time
sys.path.insert(0, r"E:/workbudy/2026-12-16-16-49-23/steam-inventory-manager")
from steam_inv.config import Config
from steam_inv.steam_client import SteamClient

c = SteamClient(Config())
c.resolve_identity()
b = c._get_bridge()
b.ensure()
inv = "https://steamcommunity.com/profiles/%s/inventory" % c.config.steamid
b._command("Page.navigate", {"url": inv})
time.sleep(5)

html = b._eval("document.documentElement.outerHTML")
print("html len", len(html))
for kw in ["sellitem", "SellItem", "billing_country", "total_market_fees", "market/sellitem"]:
    matches = list(re.finditer(kw, html))
    print("\nKW %-18s count=%d" % (kw, len(matches)))
    for m in matches[:2]:
        print("   ...", html[max(0, m.start() - 260): m.start() + 260].replace("\n", " ")[:520])

# Check related JS files loaded by the page
print("\n--- script srcs containing 'inventory' or 'market' ---")
srcs = re.findall(r'<script[^>]+src="([^"]+)"', html)
for s in srcs:
    if any(k in s.lower() for k in ("inventory", "market", "sell")):
        print("  ", s)

c.close()
print("DONE")
