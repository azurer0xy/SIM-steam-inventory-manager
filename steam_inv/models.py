"""Data models for Steam inventory items and snapshots."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional


@dataclass
class InventoryItem:
    """A single stack / item inside a Steam inventory."""

    item_id: str
    appid: int
    contextid: str
    classid: str
    instanceid: str
    market_hash_name: str
    name: str
    game: str = ""
    item_type: str = ""
    rarity: str = ""
    tradable: bool = False
    marketable: bool = False
    commodity: bool = False
    amount: int = 1
    icon_url: str = ""
    price_cents: Optional[int] = None
    tags: Dict[str, str] = field(default_factory=dict)
    # All assetids merged into this stack (Steam issues one assetid per copy).
    # ``item_id`` stays as the first one for backwards compatibility; the
    # listing layer expands ``asset_ids`` into individual listings when needed.
    asset_ids: List[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        if not self.asset_ids:
            self.asset_ids = [self.item_id] if self.item_id else []

    @property
    def units(self) -> int:
        """Total number of individual copies in this stack."""
        return max(1, max(self.amount, len(self.asset_ids)))

    @property
    def is_sellable(self) -> bool:
        """An item can be listed only when both flags are set."""
        return self.marketable and self.tradable and self.amount > 0

    def to_dict(self) -> Dict[str, Any]:
        data = asdict(self)
        data["is_sellable"] = self.is_sellable
        return data


@dataclass
class InventorySnapshot:
    """Inventory state fetched at a point in time."""

    steamid: str = ""
    items: List[InventoryItem] = field(default_factory=list)
    appids: List[int] = field(default_factory=list)
    fetched_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )

    def __len__(self) -> int:
        return len(self.items)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "steamid": self.steamid,
            "appids": self.appids,
            "fetched_at": self.fetched_at,
            "items": [item.to_dict() for item in self.items],
        }
