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

    def test_price_parser_wallet_formats(self):
        # Real formats observed from Steam priceoverview for various wallets.
        cases = {
            "$28.21": 2821,       # USD
            "¥ 189.38": 18938,    # CNY
            "R 497.08": 49708,    # ZAR
            "ARS$ 46.000,32": 4600032,  # ARS: dot grouping, comma decimal
            "NZ$ 52.78": 5278,    # NZD
            "1 281₴": 128100,     # UAH: space grouping, no decimals
            "3₴": 300,            # UAH: integer
            "1,42₴": 142,         # UAH: comma decimal
            "1 497,63₴": 149763,  # UAH: space grouping + comma decimal
            "1.281₴": 128100,     # dot used as thousands grouping
        }
        for text, expected in cases.items():
            with self.subTest(text=text):
                self.assertEqual(SteamClient.parse_price_to_cents(text), expected)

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

    def test_duplicate_assets_are_stacked(self):
        """Identical stickers/cases arrive as many assetids -> one stack card."""
        raw = {
            "assets": [
                {"assetid": "11", "classid": "10", "instanceid": "20",
                 "appid": 730, "contextid": "2", "amount": "1"},
                {"assetid": "12", "classid": "10", "instanceid": "20",
                 "appid": 730, "contextid": "2", "amount": "1"},
                {"assetid": "13", "classid": "10", "instanceid": "20",
                 "appid": 730, "contextid": "2", "amount": "1"},
                {"assetid": "99", "classid": "77", "instanceid": "88",
                 "appid": 730, "contextid": "2", "amount": "1"},
            ],
            "descriptions": [
                {"classid": "10", "instanceid": "20", "name": "Sticker | X",
                 "market_hash_name": "Sticker | X", "marketable": 1,
                 "tradable": 1, "commodity": 1},
                {"classid": "77", "instanceid": "88", "name": "AK-47 | A",
                 "market_hash_name": "AK-47 | A", "marketable": 1,
                 "tradable": 1, "commodity": 0},
            ],
        }
        items = SteamClient(Config()).parse_inventory(raw, 730)
        self.assertEqual(len(items), 2)  # 3 stickers collapsed into 1 card
        sticker = [i for i in items if i.market_hash_name == "Sticker | X"][0]
        self.assertEqual(sticker.amount, 3)
        self.assertEqual(sticker.units, 3)
        self.assertEqual(sticker.asset_ids, ["11", "12", "13"])
        self.assertEqual(sticker.item_id, "11")

    def test_expand_commodity_vs_skin(self):
        sticker = make_item(item_id="11", amount=3, price_cents=100,
                            commodity=True)
        sticker.asset_ids = ["11", "12", "13"]
        # commodity -> one listing with amount=3; skin -> three listings of 1
        from steam_inv.market import SellPlan
        commodity_plans = SellPlan(sticker, 100, 3).expand()
        self.assertEqual(len(commodity_plans), 1)
        self.assertEqual(commodity_plans[0].amount, 3)
        skin = make_item(item_id="21", amount=3, price_cents=100, commodity=False)
        skin.asset_ids = ["21", "22", "23"]
        skin_plans = SellPlan(skin, 100, 3).expand()
        self.assertEqual(len(skin_plans), 3)
        self.assertTrue(all(p.amount == 1 for p in skin_plans))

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
