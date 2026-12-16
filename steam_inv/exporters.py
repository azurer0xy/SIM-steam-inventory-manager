"""Export inventory data to CSV / JSON."""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any, Dict, Iterable, List

from .models import InventoryItem, InventorySnapshot

CSV_FIELDS = [
    "item_id",
    "appid",
    "game",
    "market_hash_name",
    "rarity",
    "item_type",
    "amount",
    "tradable",
    "marketable",
    "price_cents",
    "is_sellable",
]


def items_to_csv(items: Iterable[InventoryItem], path: str) -> int:
    rows = 0
    with open(path, "w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_FIELDS)
        writer.writeheader()
        for item in items:
            row = item.to_dict()
            writer.writerow({key: row.get(key, "") for key in CSV_FIELDS})
            rows += 1
    return rows


def snapshot_to_json(snapshot: InventorySnapshot, path: str) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(snapshot.to_dict(), f, ensure_ascii=False, indent=2)


def data_to_json(data: Any, path: str) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


def load_snapshot(path: str) -> InventorySnapshot:
    """Load a snapshot exported by ``snapshot_to_json`` for offline analysis."""
    with open(path, "r", encoding="utf-8") as f:
        raw = f.read()
    return snapshot_from_dict(json.loads(raw))


def snapshot_from_dict(data: Dict[str, Any]) -> InventorySnapshot:
    items = [InventoryItem(**{k: v for k, v in d.items() if k != "is_sellable"})
             for d in data.get("items", [])]
    return InventorySnapshot(
        steamid=data.get("steamid", ""),
        appids=data.get("appids", []),
        fetched_at=data.get("fetched_at", ""),
        items=items,
    )
