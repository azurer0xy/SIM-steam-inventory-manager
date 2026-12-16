"""Render every GUI page to PNG for visual verification."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from PySide6.QtCore import QTimer  # noqa: E402
from PySide6.QtWidgets import QApplication  # noqa: E402

from steam_inv.gui import MainWindow  # noqa: E402
from steam_inv.models import InventoryItem, InventorySnapshot  # noqa: E402

OUT = ROOT / "ui_preview"
OUT.mkdir(exist_ok=True)


def demo_snapshot() -> InventorySnapshot:
    data = json.loads((ROOT / "demo_snapshot.json").read_text(encoding="utf-8"))
    items = []
    for raw in data["items"]:
        payload = {k: v for k, v in raw.items() if k != "is_sellable"}
        items.append(InventoryItem(**payload))
    # Extra games so the category tab strip is visible in previews.
    base = dict(tradable=True, marketable=True, amount=1, icon_url="")
    extras = [
        ("Dota 2", 570, "Dota 2", 3),
        ("Steam", 753, "Steam Community Item", 2),
        ("PUBG: BATTLEGROUNDS", 578080, "PUBG Item", 1),
    ]
    for game, appid, name, n in extras:
        for k in range(n):
            items.append(InventoryItem(
                item_id=f"demo-{appid}-{k}", appid=appid, contextid="2",
                classid=f"{appid}-{k}", instanceid="1",
                market_hash_name=f"{name} #{k+1}", name=f"{name} #{k+1}",
                game=game, price_cents=500, **base,
            ))
    return InventorySnapshot(
        steamid=str(data.get("steamid", "DEMO")),
        items=items,
        appids=list(data.get("appids", [])),
        fetched_at=str(data.get("fetched_at", "")),
    )


def main() -> int:
    app = QApplication([])
    window = MainWindow()
    window.resize(1440, 900)
    window.show()
    window.set_snapshot(demo_snapshot())

    names = ["inventory", "stats", "sell", "profile", "login"]

    def capture() -> None:
        for index, name in enumerate(names):
            window._switch_page(index)
            app.processEvents()
            window.grab().save(str(OUT / f"{index + 1}_{name}.png"))
        app.quit()

    QTimer.singleShot(500, capture)
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
