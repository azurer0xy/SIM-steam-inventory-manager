"""Focused tests for the batch-sell core (no network, no real browser)."""

from __future__ import annotations

import unittest
from typing import Any, Dict, List, Optional

from steam_inv.browser_bridge import BrowserResponse
from steam_inv.config import Config
from steam_inv.market import BatchSeller, PriceMode, SellPlan
from steam_inv.models import InventoryItem
from steam_inv.steam_client import SteamClient


def make_item(**kw: Any) -> InventoryItem:
    base: Dict[str, Any] = dict(
        item_id="100", appid=730, contextid="2", classid="c", instanceid="i",
        market_hash_name="AK-47 | Redline", name="AK-47 | Redline",
        game="Counter-Strike 2", marketable=True, tradable=True,
        amount=1, price_cents=1000, commodity=False,
    )
    base.update(kw)
    return InventoryItem(**base)


class FakeBridge:
    """Minimal CDP bridge double: records navigation and returns queued replies."""

    def __init__(self, replies: Optional[List[BrowserResponse]] = None) -> None:
        self.replies = list(replies or [])
        self.navigations: List[str] = []
        self.requests: List[Dict[str, Any]] = []
        self.url = "https://steamcommunity.com/"

    def ensure(self) -> None:
        return None

    def current_url(self) -> str:
        return self.url

    def current_sessionid(self) -> str:
        return "cookie-session"

    def _command(self, method: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if method == "Page.navigate":
            url = (params or {}).get("url", "")
            self.navigations.append(url)
            self.url = url
        return {}

    def _eval(self, expression: str) -> str:
        if "g_sessionID" in expression:
            return "page-session"
        if "location.href" in expression:
            return self.url
        return ""

    def request(
        self, url: str, *, params: Any = None, method: str = "GET",
        headers: Any = None, body: Any = None,
    ) -> BrowserResponse:
        self.requests.append({
            "url": url, "params": params, "method": method,
            "headers": dict(headers or {}), "body": body or "",
        })
        if self.replies:
            return self.replies.pop(0)
        return BrowserResponse(200, '{"success":true}')


def client_with(bridge: FakeBridge, **cfg: Any) -> SteamClient:
    config = Config(steamid="76561198000000000", sessionid="cookie-session",
                    currency=18, sell_delay_seconds=0)
    for key, value in cfg.items():
        setattr(config, key, value)
    client = SteamClient(config)
    client._bridge = bridge
    return client


def reply(success: bool, message: str = "", status: int = 200,
          headers: Optional[Dict[str, str]] = None) -> BrowserResponse:
    import json
    return BrowserResponse(status, json.dumps({"success": success, "message": message}),
                           headers or {})


class BatchSellTests(unittest.TestCase):
    def test_navigate_once_for_a_whole_batch(self) -> None:
        bridge = FakeBridge([reply(True), reply(True), reply(True)])
        client = client_with(bridge)
        plans = [SellPlan(make_item(item_id=str(i)), 100, 1,
                          [str(i)]) for i in (1, 2, 3)]
        report = BatchSeller(client, confirm_callback=lambda _: True).execute(plans, dry_run=False)
        self.assertEqual(report.succeeded, 3)
        self.assertEqual(len(bridge.navigations), 1,
                         "batch must navigate to the inventory page only once")
        self.assertEqual(bridge.requests[0]["headers"].get("Referer"),
                         bridge.navigations[0])

    def test_sessionid_comes_from_inventory_page(self) -> None:
        bridge = FakeBridge([reply(True)])
        client = client_with(bridge)
        result = client.submit_listing_asset(make_item(), 100, ["100"], dry_run=False)
        self.assertTrue(result["ok"])
        self.assertEqual(result["payload"]["sessionid"], "page-session")

    def test_dry_run_does_not_navigate_or_login(self) -> None:
        bridge = FakeBridge()
        client = client_with(bridge)
        result = client.submit_listing_asset(make_item(), 350, ["100"], dry_run=True)
        self.assertTrue(result["dry_run"])
        self.assertEqual(result["payload"]["price"], 350)
        self.assertEqual(result["currency"], 18)
        self.assertEqual(bridge.navigations, [])
        self.assertEqual(bridge.requests, [])

    def test_expand_skin_into_one_listing_per_asset(self) -> None:
        item = make_item(item_id="10", asset_ids=["10", "11", "12"])
        plans = SellPlan(item, 500, 3).expand()
        self.assertEqual(len(plans), 3)
        self.assertEqual([p.asset_ids for p in plans], [["10"], ["11"], ["12"]])
        self.assertTrue(all(p.amount == 1 for p in plans))

    def test_expand_commodity_into_one_batched_listing(self) -> None:
        item = make_item(item_id="10", commodity=True,
                         asset_ids=["10", "11", "12"])
        plans = SellPlan(item, 500, 3).expand()
        self.assertEqual(len(plans), 1)
        self.assertEqual(plans[0].amount, 3)
        self.assertEqual(plans[0].asset_ids, ["10", "11", "12"])

    def test_commodity_single_assetid_with_stack_amount(self) -> None:
        """Steam may return one assetid whose own amount is greater than one."""
        item = make_item(item_id="10", commodity=True, amount=4, asset_ids=["10"])
        expanded = SellPlan(item, 100, item.units).expand()
        self.assertEqual(len(expanded), 1)
        self.assertEqual(expanded[0].amount, 4)

    def test_report_counts_expanded_listings(self) -> None:
        bridge = FakeBridge([reply(True), reply(True), reply(True)])
        client = client_with(bridge)
        item = make_item(item_id="10", asset_ids=["10", "11", "12"])
        plan = SellPlan(item, 500, 3)
        report = BatchSeller(client, confirm_callback=lambda _: True).execute([plan], dry_run=False)
        self.assertEqual(report.planned, 3)
        self.assertEqual(report.succeeded, 3)

    def test_rate_limit_is_retried_without_extra_navigation(self) -> None:
        bridge = FakeBridge([
            BrowserResponse(429, "slow down", {"Retry-After": "0"}),
            reply(True),
        ])
        client = client_with(bridge, max_retries=2)
        report = BatchSeller(client, confirm_callback=lambda _: True).execute(
            [SellPlan(make_item(), 100, 1, ["100"])], dry_run=False, delay=0)
        self.assertEqual(report.succeeded, 1)
        self.assertEqual(len(bridge.requests), 2)
        self.assertEqual(len(bridge.navigations), 1)

    def test_execute_passes_stack_amount_to_payload(self) -> None:
        """Regression: expand() computes the amount, execute() must forward it."""
        bridge = FakeBridge()
        client = client_with(bridge)
        item = make_item(item_id="9", commodity=True, amount=4, asset_ids=["9"])
        report = BatchSeller(client, confirm_callback=lambda _: True).execute(
            [SellPlan(item, 100, item.units)], dry_run=True)
        self.assertEqual(report.results[0]["payload"]["amount"], 4)

    def test_fatal_session_error_clears_cached_session(self) -> None:
        """Regression: after a session mismatch the bad page session must be
        dropped so the next batch re-navigates and reads a fresh sessionid."""
        bridge = FakeBridge([reply(False, "Session mismatch")])
        client = client_with(bridge)
        client.submit_listing_asset(make_item(), 100, ["100"], dry_run=False)
        self.assertEqual(client._listing_session, "")
        self.assertTrue(client._listing_force)

    def test_session_mismatch_aborts_remaining_listings(self) -> None:
        bridge = FakeBridge([
            reply(False, "Session mismatch, please try again"),
            reply(True),
            reply(True),
        ])
        client = client_with(bridge)
        plans = [SellPlan(make_item(item_id=str(i)), 100, 1, [str(i)])
                 for i in (1, 2, 3)]
        report = BatchSeller(client, confirm_callback=lambda _: True).execute(plans, dry_run=False)
        self.assertEqual(report.failed, 1)
        self.assertEqual(report.skipped, 2)
        self.assertEqual(len(bridge.requests), 1, "must stop after fatal session error")

    def test_ordinary_failure_continues_batch(self) -> None:
        bridge = FakeBridge([reply(False, "Not enough funds"), reply(True)])
        client = client_with(bridge)
        plans = [SellPlan(make_item(item_id=str(i)), 100, 1, [str(i)])
                 for i in (1, 2)]
        report = BatchSeller(client, confirm_callback=lambda _: True).execute(plans, dry_run=False)
        self.assertEqual(report.failed, 1)
        self.assertEqual(report.succeeded, 1)
        self.assertEqual(report.skipped, 0)

    def test_confirmation_rejection_skips_everything(self) -> None:
        bridge = FakeBridge([reply(True)])
        client = client_with(bridge)
        seller = BatchSeller(client, confirm_callback=lambda _: False)
        plan = [SellPlan(make_item(), 100, 1, ["100"])]
        report = seller.execute(plan, dry_run=False)
        self.assertEqual(report.skipped, 1)
        self.assertEqual(bridge.requests, [])

    def test_price_modes_use_wallet_minor_units(self) -> None:
        client = client_with(FakeBridge())
        client.fetch_price = lambda *_: 875  # type: ignore[method-assign]
        item = make_item(price_cents=1000)
        seller = BatchSeller(client)
        lowest = seller.build_plan([item], PriceMode.LOWEST,
                                   use_cache_prices=False)
        undercut = seller.build_plan([item], PriceMode.UNDERCUT,
                                     undercut_cents=5, use_cache_prices=False)
        fixed = seller.build_plan([item], PriceMode.FIXED, fixed_price_cents=321)
        self.assertEqual(lowest[0].price_cents, 875)
        self.assertEqual(undercut[0].price_cents, 870)
        self.assertEqual(fixed[0].price_cents, 321)

    def test_invalid_price_items_are_skipped(self) -> None:
        client = client_with(FakeBridge())
        items = [make_item(item_id="1", price_cents=0),
                 make_item(item_id="2", price_cents=250)]
        plan = BatchSeller(client).build_plan(items)
        self.assertEqual(len(plan), 1)
        self.assertEqual(plan[0].price_cents, 250)

    def test_unsellable_items_are_skipped(self) -> None:
        client = client_with(FakeBridge())
        item = make_item(marketable=False)
        self.assertEqual(BatchSeller(client).build_plan([item]), [])


if __name__ == "__main__":
    unittest.main()
