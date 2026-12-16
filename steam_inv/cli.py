"""Command line interface: python -m steam_inv <command>."""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any, List

from .config import Config
from .exporters import data_to_json, items_to_csv, load_snapshot, snapshot_to_json
from .inventory import duplicates, filter_items, statistics, top_items
from .market import BatchSeller, PriceMode
from .models import InventorySnapshot
from .steam_client import SteamClient


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="steam_inv", description="Steam inventory manager CLI"
    )
    parser.add_argument("--config", help="path to config JSON")
    parser.add_argument("--snapshot", help="use an offline snapshot JSON instead of API")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("fetch", help="fetch live inventory and save a snapshot")

    p_list = sub.add_parser("list", help="list/filter inventory items")
    p_list.add_argument("--appid", type=int)
    p_list.add_argument("--game")
    p_list.add_argument("--rarity")
    p_list.add_argument("--name")
    p_list.add_argument("--sellable-only", action="store_true")
    p_list.add_argument("--limit", type=int, default=50)

    sub.add_parser("stats", help="show inventory statistics")
    sub.add_parser("dupes", help="show duplicate / stacked items")
    p_top = sub.add_parser("top", help="show most valuable items")
    p_top.add_argument("--limit", type=int, default=10)

    p_export = sub.add_parser("export", help="export inventory")
    p_export.add_argument("format", choices=["csv", "json"])
    p_export.add_argument("path")

    p_sell = sub.add_parser("sell", help="plan or execute a batch sell")
    p_sell.add_argument("--mode", choices=[m.value for m in PriceMode], default="lowest")
    p_sell.add_argument("--undercut", type=int, default=1)
    p_sell.add_argument("--fixed-price", type=int, help="cents, only for fixed mode")
    p_sell.add_argument("--execute", action="store_true", help="really submit listings")
    p_sell.add_argument("--yes", action="store_true", help="confirm real execution")
    p_sell.add_argument("--out", help="write sell report JSON to this path")

    return parser


def load_snapshot_or_fetch(args: argparse.Namespace, config: Config) -> InventorySnapshot:
    if args.snapshot:
        return load_snapshot(args.snapshot)
    if not config.is_configured:
        raise SystemExit(
            "No steamid configured. Set STEAMID env var, config JSON, or pass --snapshot."
        )
    return SteamClient(config).fetch_all()


def confirm(plan: List[Any]) -> bool:
    print(f"About to submit {len(plan)} real market listings.")
    answer = input("Type 'yes' to continue: ").strip().lower()
    return answer == "yes"


def parse_args(argv: List[str] | None = None) -> argparse.Namespace:
    """Parse global flags even when they appear after the subcommand."""
    argv = list(sys.argv[1:] if argv is None else argv)
    globals_parser = argparse.ArgumentParser(add_help=False)
    globals_parser.add_argument("--config")
    globals_parser.add_argument("--snapshot")
    global_args, remaining = globals_parser.parse_known_args(argv)
    args = build_parser().parse_args(remaining)
    args.config = global_args.config
    args.snapshot = global_args.snapshot
    return args


def main(argv: List[str] | None = None) -> int:
    args = parse_args(argv)
    config = Config.load(args.config)

    if args.command == "fetch":
        snapshot = SteamClient(config).fetch_all()
        path = args.snapshot or "inventory_snapshot.json"
        snapshot_to_json(snapshot, path)
        print(f"Saved {len(snapshot.items)} stacks to {path}")
        return 0

    snapshot = load_snapshot_or_fetch(args, config)
    items = snapshot.items

    if args.command == "list":
        found = filter_items(
            items,
            appid=args.appid,
            game=args.game,
            rarity=args.rarity,
            name_contains=args.name,
            sellable_only=args.sellable_only,
        )[: args.limit]
        for item in found:
            price = f"${(item.price_cents or 0) / 100:.2f}"
            print(f"[{item.appid}] {item.market_hash_name} x{item.amount} {price} "
                  f"{'SELLABLE' if item.is_sellable else ''}")
        return 0

    if args.command == "stats":
        print(json.dumps(statistics(items), ensure_ascii=False, indent=2))
        return 0

    if args.command == "dupes":
        print(json.dumps(duplicates(items), ensure_ascii=False, indent=2, default=str))
        return 0

    if args.command == "top":
        for item in top_items(items, args.limit):
            print(f"{(item.price_cents or 0) * item.amount / 100:>10.2f}  "
                  f"{item.market_hash_name} x{item.amount}")
        return 0

    if args.command == "export":
        if args.format == "csv":
            rows = items_to_csv(items, args.path)
            print(f"Wrote {rows} rows to {args.path}")
        else:
            snapshot_to_json(snapshot, args.path)
            print(f"Wrote snapshot to {args.path}")
        return 0

    if args.command == "sell":
        seller = BatchSeller(SteamClient(config), confirm_callback=lambda p: args.yes)
        plan = seller.build_plan(
            items,
            PriceMode(args.mode),
            undercut_cents=args.undercut,
            fixed_price_cents=args.fixed_price,
        )
        report = seller.execute(plan, dry_run=not args.execute)
        print(json.dumps(report.to_dict(), ensure_ascii=False, indent=2))
        if args.out:
            data_to_json(report.to_dict(), args.out)
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
