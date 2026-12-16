"""Inventory filtering, grouping and statistics."""

from __future__ import annotations

from collections import Counter, defaultdict
from typing import Any, Dict, Iterable, List, Optional

from .models import InventoryItem


def filter_items(
    items: Iterable[InventoryItem],
    *,
    appid: Optional[int] = None,
    game: Optional[str] = None,
    rarity: Optional[str] = None,
    item_type: Optional[str] = None,
    name_contains: Optional[str] = None,
    marketable_only: bool = False,
    tradable_only: bool = False,
    sellable_only: bool = False,
    min_price_cents: Optional[int] = None,
    max_price_cents: Optional[int] = None,
) -> List[InventoryItem]:
    """Filter inventory items by any combination of criteria."""
    result: List[InventoryItem] = []
    for item in items:
        if appid is not None and item.appid != appid:
            continue
        if game and game.lower() not in item.game.lower():
            continue
        if rarity and rarity.lower() not in item.rarity.lower():
            continue
        if item_type and item_type.lower() not in item.item_type.lower():
            continue
        if name_contains and name_contains.lower() not in item.market_hash_name.lower():
            continue
        if marketable_only and not item.marketable:
            continue
        if tradable_only and not item.tradable:
            continue
        if sellable_only and not item.is_sellable:
            continue
        if min_price_cents is not None and (item.price_cents or 0) < min_price_cents:
            continue
        if max_price_cents is not None and (item.price_cents or 0) > max_price_cents:
            continue
        result.append(item)
    return result


def group_by(items: Iterable[InventoryItem], field: str) -> Dict[str, int]:
    """Count items grouped by an attribute (by stack amount)."""
    counts: Dict[str, int] = defaultdict(int)
    for item in items:
        value = str(getattr(item, field, "") or "unknown")
        counts[value] += item.amount
    return dict(sorted(counts.items(), key=lambda kv: -kv[1]))


def duplicates(items: Iterable[InventoryItem]) -> List[Dict[str, Any]]:
    """Find stacked / duplicate items worth batch selling."""
    groups: Dict[str, List[InventoryItem]] = defaultdict(list)
    for item in items:
        groups[item.market_hash_name].append(item)
    out: List[Dict[str, Any]] = []
    for name, group in groups.items():
        total = sum(i.amount for i in group)
        if len(group) > 1 or total > 1:
            out.append(
                {
                    "market_hash_name": name,
                    "copies": total,
                    "items": group,
                    "sellable_copies": sum(i.amount for i in group if i.is_sellable),
                    "price_cents": group[0].price_cents,
                    "total_value_cents": (
                        group[0].price_cents * total if group[0].price_cents else None
                    ),
                }
            )
    return sorted(out, key=lambda d: -(d["total_value_cents"] or 0))


def statistics(items: Iterable[InventoryItem]) -> Dict[str, Any]:
    """Compute inventory value and distribution stats."""
    items = list(items)
    priced = [i for i in items if i.price_cents is not None]
    total_units = sum(i.amount for i in items)
    sellable = [i for i in items if i.is_sellable]
    total_value = sum((i.price_cents or 0) * i.amount for i in priced)
    return {
        "item_stacks": len(items),
        "total_units": total_units,
        "sellable_stacks": len(sellable),
        "sellable_units": sum(i.amount for i in sellable),
        "priced_stacks": len(priced),
        "unpriced_stacks": len(items) - len(priced),
        "total_value_cents": total_value,
        "average_price_cents": (
            int(total_value / total_units) if total_units else 0
        ),
        "by_game": group_by(items, "game"),
        "by_rarity": group_by(items, "rarity"),
        "by_type": group_by(items, "item_type"),
    }


def top_items(items: Iterable[InventoryItem], limit: int = 10) -> List[InventoryItem]:
    """Return the most valuable items by total stack value."""
    return sorted(
        items,
        key=lambda i: (i.price_cents or 0) * i.amount,
        reverse=True,
    )[:limit]


def rarity_counter(items: Iterable[InventoryItem]) -> Counter:
    return Counter(i.rarity or "unknown" for i in items)
