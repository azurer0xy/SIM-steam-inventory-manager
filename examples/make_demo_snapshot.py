"""Generate an offline demo snapshot (no Steam account required).

Run: python examples/make_demo_snapshot.py
Then: python -m steam_inv stats --snapshot demo_snapshot.json
"""

from __future__ import annotations

import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from steam_inv.models import InventoryItem, InventorySnapshot  # noqa: E402


def main() -> None:
    raw = [
        ("CS2 Case Hardened", 730, "Covert", "Rifle", 4500, 3, True),
        ("CS2 AK-47 | Redline", 730, "Classified", "Rifle", 2800, 2, True),
        ("CS2 AWP | Dragon Lore", 730, "Covert", "Sniper Rifle", 950000, 1, True),
        ("CS2 Dust II Souvenir", 730, "Base Grade", "Grenade", 320, 5, True),
        ("TF2 Strange Rocket Launcher", 440, "Strange", "Weapon", 1200, 1, True),
        ("TF2 Hat | Party Hat", 440, "Uncommon", "Hat", 5400, 2, False),
        ("Dota 2 Immortal | Dragon Knight", 570, "Immortal", "Hero", 3300, 1, True),
        ("Steam Trading Card | 2025 Summer", 753, "Common", "Card", 45, 12, True),
    ]
    items = []
    for idx, (name, appid, rarity, itype, price, amount, marketable) in enumerate(raw):
        items.append(
            InventoryItem(
                item_id=str(100000 + idx),
                appid=appid,
                contextid="2",
                classid=str(700000 + idx),
                instanceid=str(800000 + idx),
                market_hash_name=name,
                name=name,
                game={730: "Counter-Strike 2", 440: "Team Fortress 2",
                      570: "Dota 2", 753: "Steam"}[appid],
                item_type=itype,
                rarity=rarity,
                tradable=True,
                marketable=marketable,
                amount=amount,
                price_cents=price,
            )
        )
    snapshot = InventorySnapshot(steamid="DEMO", appids=[730, 440, 570, 753], items=items)
    out = Path(__file__).resolve().parents[1] / "demo_snapshot.json"
    out.write_text(json.dumps(snapshot.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote {out}")


if __name__ == "__main__":
    main()
