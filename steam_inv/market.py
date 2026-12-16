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
    # Specific assetid(s) to list. Defaults to the item's own assetids.
    asset_ids: Optional[List[str]] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "item_id": self.item.item_id,
            "name": self.item.market_hash_name,
            "appid": self.item.appid,
            "price_cents": self.price_cents,
            "amount": self.amount,
        }

    def expand(self) -> List["SellPlan"]:
        """Split a stacked plan into one listing per sellable asset.

        Commodity items (stickers, cases) may be listed in one batch via
        ``amount``. Non-commodity items (skins) must be listed one assetid at
        a time — Steam rejects an amount > 1 for them.
        """
        ids = list(self.asset_ids or self.item.asset_ids or [self.item.item_id])
        ids = [a for a in ids if a]
        if not ids:
            return [self]
        if self.item.commodity:
            # Steam may return one assetid whose own amount is > 1. Keep the
            # larger of the two so no copies are silently left behind.
            amount = max(len(ids), self.amount, 1)
            return [SellPlan(self.item, self.price_cents, amount, ids)]
        return [SellPlan(self.item, self.price_cents, 1, [a]) for a in ids]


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

    def _min_listing_price(self) -> int:
        """Lowest buyer price Steam accepts for this wallet (fee-aware)."""
        try:
            return max(1, int(self.client.minimum_listing_price()))
        except Exception:
            return 3  # Steam's typical minimum: 1 seller + 1 Steam + 1 publisher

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
            plan.append(SellPlan(item=item, price_cents=price, amount=item.units))
        return plan

    def _resolve_price(
        self,
        item: InventoryItem,
        mode: PriceMode,
        undercut_cents: int,
        fixed_price_cents: Optional[int],
        use_cache_prices: bool,
    ) -> Optional[int]:
        floor = self._min_listing_price()

        if mode == PriceMode.FIXED:
            return fixed_price_cents
        cache_key = (item.appid, item.market_hash_name)
        if mode == PriceMode.UNDERCUT:
            if use_cache_prices and item.price_cents is not None:
                return max(floor, item.price_cents - undercut_cents)
            if cache_key in self._price_cache:
                lowest = self._price_cache[cache_key]
            else:
                lowest = self.client.fetch_price(item.market_hash_name, item.appid)
                self._price_cache[cache_key] = lowest
            return max(floor, lowest - undercut_cents) if lowest else None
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
        # Expand stacked plans into per-assetid listings (skins individually,
        # commodities batched) so Steam accepts every request.
        listings: List[SellPlan] = []
        for entry in plan:
            listings.extend(entry.expand())
        report.planned = len(listings)

        # Transient Steam errors ("previous action not complete", item server
        # hiccup) are retried a few times with a cooldown before giving up —
        # mirrors Steam Economy Enhancer's requeue-with-backoff behaviour.
        max_retries = int(getattr(self.client.config, "sell_retries", 2))
        retry_wait = float(getattr(self.client.config, "retry_wait_seconds", 30.0))

        def submit(entry: SellPlan) -> Dict[str, Any]:
            result: Dict[str, Any] = {}
            for attempt in range(max_retries + 1):
                result = self.client.submit_listing_asset(
                    entry.item, entry.price_cents,
                    entry.asset_ids or [entry.item.item_id],
                    amount=entry.amount, dry_run=dry_run,
                )
                if result.get("ok") or result.get("fatal"):
                    break
                if not result.get("retryable") or attempt >= max_retries:
                    break
                time.sleep(retry_wait)
            return result

        aborted = False
        for index, entry in enumerate(listings):
            if aborted:
                report.skipped += 1
                report.results.append({
                    "plan": entry.to_dict(), "assets": entry.asset_ids,
                    "ok": False, "skipped": True,
                    "error": "前序请求发生会话/限制错误，已中止剩余上架",
                })
                continue
            try:
                result = submit(entry)
                record = {"plan": entry.to_dict(), "assets": entry.asset_ids, **result}
                if result.get("ok"):
                    report.succeeded += 1
                else:
                    report.failed += 1
                report.results.append(record)
                # A session mismatch means every later request would fail too.
                # Stop the batch instead of burning through the whole list.
                if result.get("fatal"):
                    aborted = True
            except Exception as exc:
                report.failed += 1
                report.results.append(
                    {"plan": entry.to_dict(), "ok": False, "error": str(exc)}
                )
            if index < len(listings) - 1 and delay > 0 and not aborted:
                time.sleep(delay)
        return report
