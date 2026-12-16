"""Self-contained unit tests (stdlib unittest, no network)."""

from __future__ import annotations

import unittest

from steam_inv.inventory import duplicates, filter_items, statistics
from steam_inv.market import BatchSeller, PriceMode
from steam_inv.models import InventoryItem, InventorySnapshot
from steam_inv.steam_client import SteamClient
from steam_inv.config import Config


def make_item(**kw):
    base = dict(
        item_id="1", appid=730, contextid="2", classid="c", instanceid="i",
        market_hash_name="AK-47 | Redline", name="AK-47 | Redline",
        game="Counter-Strike 2", rarity="Classified", item_type="Rifle",
        tradable=True, marketable=True, amount=1, price_cents=1000,
    )
    base.update(kw)
    return InventoryItem(**base)


class InventoryTests(unittest.TestCase):
    def setUp(self):
        self.items = [
            make_item(item_id="1", amount=2, price_cents=1000),
            make_item(item_id="2", market_hash_name="AWP | Dragon Lore",
                      rarity="Covert", amount=1, price_cents=100000),
            make_item(item_id="3", market_hash_name="Non marketable",
                      marketable=False, amount=3, price_cents=500),
            make_item(item_id="4", appid=440, game="Team Fortress 2",
                      amount=1, price_cents=200),
        ]

    def test_filter_sellable(self):
        got = filter_items(self.items, sellable_only=True)
        self.assertEqual(len(got), 3)
        self.assertTrue(all(i.is_sellable for i in got))

    def test_filter_price_range(self):
        got = filter_items(self.items, min_price_cents=1000, max_price_cents=1000)
        self.assertEqual(len(got), 1)

    def test_statistics(self):
        stats = statistics(self.items)
        self.assertEqual(stats["item_stacks"], 4)
        self.assertEqual(stats["total_units"], 7)
        self.assertEqual(stats["total_value_cents"], 103700)
        self.assertEqual(stats["by_game"]["Counter-Strike 2"], 6)

    def test_duplicates(self):
        dups = duplicates([
            make_item(item_id="1", amount=2),
            make_item(item_id="2", amount=1),
            make_item(item_id="3", market_hash_name="Other", amount=1),
        ])
        self.assertEqual(len(dups), 1)
        self.assertEqual(dups[0]["copies"], 3)


class MarketTests(unittest.TestCase):
    def setUp(self):
        self.client = SteamClient(Config(steamid="X", sell_delay_seconds=0))

    def test_price_parser(self):
        self.assertEqual(SteamClient.parse_price_to_cents("$1.23"), 123)
        self.assertEqual(SteamClient.parse_price_to_cents("¥12.34"), 1234)
        self.assertEqual(SteamClient.parse_price_to_cents("1,23€"), 123)
        self.assertIsNone(SteamClient.parse_price_to_cents("N/A"))

    def test_dry_run_plan_and_execute(self):
        seller = BatchSeller(self.client)
        plan = seller.build_plan([make_item(amount=2)])
        self.assertEqual(len(plan), 1)
        self.assertEqual(plan[0].price_cents, 1000)
        report = seller.execute(plan, dry_run=True)
        self.assertEqual(report.planned, 1)
        self.assertEqual(report.succeeded, 1)
        self.assertTrue(report.results[0]["dry_run"])

    def test_undercut(self):
        seller = BatchSeller(self.client)
        plan = seller.build_plan([make_item(price_cents=1000)], PriceMode.UNDERCUT,
                                 undercut_cents=5)
        self.assertEqual(plan[0].price_cents, 995)

    def test_no_confirm_skips_live(self):
        seller = BatchSeller(self.client, confirm_callback=lambda p: False)
        plan = seller.build_plan([make_item()])
        report = seller.execute(plan, dry_run=False)
        self.assertEqual(report.skipped, 1)


class ParseTests(unittest.TestCase):
    def test_parse_inventory_payload(self):
        raw = {
            "assets": [
                {"id": "1", "classid": "10", "instanceid": "20",
                 "appid": 730, "contextid": "2", "amount": "2"}
            ],
            "descriptions": [
                {"classid": "10", "instanceid": "20", "name": "AK-47 | Redline",
                 "market_hash_name": "AK-47 | Redline", "marketable": 1,
                 "tradable": 1,
                 "tags": [{"category": "Rarity", "localized_tag_name": "Classified"}]}
            ],
        }
        items = SteamClient(Config()).parse_inventory(raw, 730)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0].amount, 2)
        self.assertEqual(items[0].rarity, "Classified")
        self.assertTrue(items[0].is_sellable)

    def test_icon_url_is_kept(self):
        raw = {
            "assets": [
                {"id": "1", "classid": "10", "instanceid": "20",
                 "appid": 730, "contextid": "2", "amount": "1"}
            ],
            "descriptions": [
                {"classid": "10", "instanceid": "20", "name": "AK-47 | Redline",
                 "market_hash_name": "AK-47 | Redline",
                 "icon_url": "fakeicon"}
            ],
        }
        item = SteamClient(Config()).parse_inventory(raw, 730)[0]
        self.assertEqual(item.icon_url, "fakeicon")


if __name__ == "__main__":
    unittest.main()
