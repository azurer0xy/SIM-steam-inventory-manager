"""Batch market operations: pricing, sell planning and execution."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Callable, Dict, Iterable, List, Optional

from .models import InventoryItem
from .steam_client import SteamClient


class PriceMode(str, Enum):
    LOWEST = "lowest"        # match current lowest listing
    UNDERCUT = "undercut"    # undercut lowest by a fixed number of cents
    FIXED = "fixed"          # use a fixed price for all items


@dataclass
class SellPlan:
    item: InventoryItem
    price_cents: int
    amount: int = 1

    def to_dict(self) -> Dict[str, Any]:
        return {
            "item_id": self.item.item_id,
            "name": self.item.market_hash_name,
            "appid": self.item.appid,
            "price_cents": self.price_cents,
            "amount": self.amount,
        }


@dataclass
class SellReport:
    planned: int = 0
    succeeded: int = 0
    failed: int = 0
    skipped: int = 0
    results: List[Dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "planned": self.planned,
            "succeeded": self.succeeded,
            "failed": self.failed,
            "skipped": self.skipped,
            "results": self.results,
        }


class BatchSeller:
    """Plan and (optionally) execute batch listings.

    Execution is dry-run by default; a live run requires both ``dry_run=False``
    and an explicit confirmation callback, to reduce accidental real trades.
    """

    def __init__(
        self,
        client: SteamClient,
        confirm_callback: Optional[Callable[[List[SellPlan]], bool]] = None,
    ) -> None:
        self.client = client
        self.confirm_callback = confirm_callback
        self._price_cache: Dict[tuple, Optional[int]] = {}

    def build_plan(
        self,
        items: Iterable[InventoryItem],
        mode: PriceMode = PriceMode.LOWEST,
        *,
        undercut_cents: int = 1,
        fixed_price_cents: Optional[int] = None,
        use_cache_prices: bool = True,
    ) -> List[SellPlan]:
        """Compute a sell plan for sellable items."""
        plan: List[SellPlan] = []
        for item in items:
            if not item.is_sellable:
                continue
            price = self._resolve_price(
                item, mode, undercut_cents, fixed_price_cents, use_cache_prices
            )
            if price is None or price <= 0:
                continue
            plan.append(SellPlan(item=item, price_cents=price, amount=item.amount))
        return plan

    def _resolve_price(
        self,
        item: InventoryItem,
        mode: PriceMode,
        undercut_cents: int,
        fixed_price_cents: Optional[int],
        use_cache_prices: bool,
    ) -> Optional[int]:
        if mode == PriceMode.FIXED:
            return fixed_price_cents
        cache_key = (item.appid, item.market_hash_name)
        if mode == PriceMode.UNDERCUT:
            if use_cache_prices and item.price_cents is not None:
                return max(1, item.price_cents - undercut_cents)
            if cache_key in self._price_cache:
                lowest = self._price_cache[cache_key]
            else:
                lowest = self.client.fetch_price(item.market_hash_name, item.appid)
                self._price_cache[cache_key] = lowest
            return max(1, lowest - undercut_cents) if lowest else None
        if use_cache_prices and item.price_cents is not None:
            return item.price_cents
        if cache_key in self._price_cache:
            return self._price_cache[cache_key]
        lowest = self.client.fetch_price(item.market_hash_name, item.appid)
        self._price_cache[cache_key] = lowest
        return lowest

    def execute(
        self,
        plan: List[SellPlan],
        *,
        dry_run: bool = True,
        delay: Optional[float] = None,
    ) -> SellReport:
        """Execute a sell plan with rate limiting. Dry-run by default."""
        report = SellReport(planned=len(plan))
        if not dry_run:
            confirmed = (
                self.confirm_callback(plan) if self.confirm_callback else False
            )
            if not confirmed:
                report.skipped = len(plan)
                return report

        delay = self.client.config.sell_delay_seconds if delay is None else delay
        for index, entry in enumerate(plan):
            try:
                result = self.client.submit_listing(
                    entry.item, entry.price_cents, entry.amount, dry_run=dry_run
                )
                record = {"plan": entry.to_dict(), **result}
                if result.get("ok"):
                    report.succeeded += 1
                else:
                    report.failed += 1
                report.results.append(record)
            except Exception as exc:
                report.failed += 1
                report.results.append(
                    {"plan": entry.to_dict(), "ok": False, "error": str(exc)}
                )
            if index < len(plan) - 1 and delay > 0:
                time.sleep(delay)
        return report
