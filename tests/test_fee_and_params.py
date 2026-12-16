"""Regression tests for the fee math, sellitem params and price floor fixes.

These target bugs the original happy-path suite could not catch:
  1. sellitem must send ``assetid`` (not only ``itemid``).
  2. CC2/Dota/TF2 fees are ~15% on top of the seller net; listing price is
     the buyer price, so "estimated income" must subtract fees.
  3. Steam rejects prices below the wallet minimum (net 1 unit + fees).
  4. Fee config is parsed from the single market-page request (no extra call).
"""
from __future__ import annotations

import json
import unittest
from typing import Any, Dict, List, Optional

from steam_inv.browser_bridge import BrowserResponse
from steam_inv.config import Config
from steam_inv.fees import WalletFees, estimate_income_cents, parse_wallet_fees
from steam_inv.models import InventoryItem
from steam_inv.steam_client import SteamClient


def make_item(**kw: Any) -> InventoryItem:
    base: Dict[str, Any] = dict(
        item_id="100", appid=730, contextid="2", classid="c", instanceid="i",
        market_hash_name="AK-47 | Redline", name="AK-47 | Redline",
        game="Counter-Strike 2", marketable=True, tradable=True,
        amount=1, price_cents=1000, commodity=False, asset_ids=["100"],
    )
    base.update(kw)
    return InventoryItem(**base)


class FakeBridge:
    def __init__(self, replies: Optional[List[BrowserResponse]] = None,
                 profile: Optional[Dict[str, str]] = None) -> None:
        self.replies = list(replies or [])
        self.requests: List[Dict[str, Any]] = []
        self.url = "https://steamcommunity.com/"
        self.profile = profile or {}

    def ensure(self) -> None:
        pass

    def close(self) -> None:
        pass

    def current_url(self) -> str:
        return self.url

    def current_sessionid(self) -> str:
        return "cookie-session"

    def current_steamid(self) -> str:
        return "76561198000000000"

    def profile_info(self) -> Dict[str, str]:
        return self.profile or {
            "name": "T", "avatar": "", "country": "UA", "currency_code": "18",
        }

    def _command(self, method: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if method == "Page.navigate":
            self.url = (params or {}).get("url", "")
        return {}

    def _eval(self, expression: str) -> str:
        if "g_sessionID" in expression:
            return "page-session"
        if "location.href" in expression:
            return self.url
        return ""

    def request(self, url: str, **kw: Any) -> BrowserResponse:
        self.requests.append({"url": url, **kw})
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


def sell_reply(success: bool, message: str = "") -> BrowserResponse:
    return BrowserResponse(200, json.dumps({"success": success, "message": message}))


class FeeMathTests(unittest.TestCase):
    def test_fee_formula_cs2_defaults(self) -> None:
        """$10.00 buyer price nets ~$8.70 for CS2 (5% + 10%)."""
        fees = WalletFees(fee_percent=0.05, publisher_fee=0.10,
                          minimum_fee=1, fee_base=0)
        # 870 net -> steam fee floor(max(870*.05,1))=43, pub floor(max(870*.1,1))=87
        self.assertEqual(fees.listing_price_for_received(870), 870 + 43 + 87)
        self.assertEqual(fees.received_for_listing_price(1000), 870)

    def test_minimum_listing_price_is_three_units(self) -> None:
        fees = WalletFees.defaults()
        self.assertEqual(fees.minimum_listing_price(), 3)

    def test_round_trip_is_stable(self) -> None:
        fees = WalletFees.defaults()
        for listing in (3, 10, 50, 100, 999, 128100):
            net = fees.received_for_listing_price(listing)
            self.assertLessEqual(fees.listing_price_for_received(net), listing)

    def test_parse_wallet_fees_from_escaped_json(self) -> None:
        text = r'g_rgWalletInfo={\"wallet_fee_percent\":\"0.05\",\"wallet_publisher_fee_percent_default\":\"0.1\",\"wallet_fee_minimum\":1,\"wallet_fee_base\":0}'
        parsed = parse_wallet_fees(text)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertAlmostEqual(parsed.fee_percent, 0.05)
        self.assertAlmostEqual(parsed.publisher_fee, 0.1)

    def test_estimate_income_is_below_listing(self) -> None:
        self.assertLess(estimate_income_cents(1000), 1000)

    def test_uah_uses_round_not_floor(self) -> None:
        """Dec-2025 rule: UAH fees round instead of floor."""
        fees_round = WalletFees(fee_percent=0.05, publisher_fee=0.10,
                                minimum_fee=1, use_round=True)
        fees_floor = WalletFees(fee_percent=0.05, publisher_fee=0.10,
                                minimum_fee=1, use_round=False)
        # Pick a value where round(x) and floor(x) differ for the fee.
        # e.g. received=13: 0.05*13=0.65 -> round=1, floor=0 (clamped to min 1);
        #      0.10*13=1.3 -> round=1, floor=1. Use a larger number to differ.
        received = 130
        # 0.05*130=6.5 -> round 7 vs floor 6
        self.assertGreater(fees_round.fees_for_received(received),
                           fees_floor.fees_for_received(received))

    def test_currency_round_detection(self) -> None:
        from steam_inv.fees import currency_uses_round
        self.assertTrue(currency_uses_round("UAH"))
        self.assertTrue(currency_uses_round(18))   # UAH id
        self.assertFalse(currency_uses_round("USD"))
        self.assertFalse(currency_uses_round(1))   # USD id

    def test_uah_wallet_defaults_to_round(self) -> None:
        fees = WalletFees.defaults(currency=18)
        self.assertTrue(fees.use_round)


class SellParamTests(unittest.TestCase):
    def test_payload_uses_assetid(self) -> None:
        bridge = FakeBridge([sell_reply(True)])
        client = client_with(bridge)
        result = client.submit_listing_asset(make_item(), 1000, ["100"], dry_run=False)
        body = bridge.requests[0]["body"]
        self.assertIn("assetid=100", body)
        self.assertEqual(result["payload"]["assetid"], "100")

    def test_price_below_minimum_is_rejected_locally(self) -> None:
        bridge = FakeBridge([sell_reply(True)])
        client = client_with(bridge)
        minimum = client.minimum_listing_price()
        result = client.submit_listing_asset(make_item(), minimum - 1, ["100"], dry_run=False)
        self.assertFalse(result["ok"])
        self.assertIn("最低", result["error"])
        # No HTTP request should have been made for an invalid price.
        self.assertEqual(len([r for r in bridge.requests if "sellitem" in r["url"]]), 0)

    def test_dry_run_still_shows_assetid(self) -> None:
        client = client_with(FakeBridge())
        result = client.submit_listing_asset(make_item(), 1000, ["100"], dry_run=True)
        self.assertEqual(result["payload"]["assetid"], "100")

    def test_restriction_error_is_fatal(self) -> None:
        bridge = FakeBridge([sell_reply(False, "This item is not available for sale")])
        client = client_with(bridge)
        result = client.submit_listing_asset(make_item(), 1000, ["100"], dry_run=False)
        self.assertTrue(result["fatal"])
        self.assertEqual(result["error_kind"], "restriction")

    def test_transient_error_is_retried(self) -> None:
        from steam_inv.market import BatchSeller, SellPlan

        bridge = FakeBridge([
            sell_reply(False, "There was a problem listing your item. Refresh the page."),
            sell_reply(True),
        ])
        client = client_with(bridge, sell_retries=2, retry_wait_seconds=0)
        seller = BatchSeller(client, confirm_callback=lambda _: True)
        report = seller.execute(
            [SellPlan(make_item(), 1000, 1, ["100"])], dry_run=False, delay=0)
        self.assertEqual(report.succeeded, 1)
        self.assertEqual(len(bridge.requests), 2, "transient error must be retried")

    def test_fatal_error_is_not_retried(self) -> None:
        from steam_inv.market import BatchSeller, SellPlan

        bridge = FakeBridge([sell_reply(False, "Session mismatch")])
        client = client_with(bridge, sell_retries=2, retry_wait_seconds=0)
        seller = BatchSeller(client, confirm_callback=lambda _: True)
        seller.execute([SellPlan(make_item(), 1000, 1, ["100"])], dry_run=False, delay=0)
        self.assertEqual(len(bridge.requests), 1, "fatal error must not be retried")

    def test_fee_config_no_extra_request(self) -> None:
        """Fee fields come from profile_info, no separate market fetch."""
        profile = {
            "name": "T", "avatar": "", "country": "UA", "currency_code": "18",
            "fee_percent": "0.05", "publisher_fee": "0.1",
            "minimum_fee": "1", "fee_base": "0",
        }
        bridge = FakeBridge(profile=profile)
        client = client_with(bridge)
        client.detect_wallet_currency()
        self.assertAlmostEqual(client.wallet_fees().fee_percent, 0.05)
        # profile_info is overridden by the fake, so zero HTTP requests total.
        self.assertEqual(len(bridge.requests), 0)


if __name__ == "__main__":
    unittest.main()
