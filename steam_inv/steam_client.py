"""Steam Community / Web API client with offline parsing support."""

from __future__ import annotations

import time
from typing import Any, Dict, List, Optional

from .config import Config
from .models import InventoryItem, InventorySnapshot

INVENTORY_URL = "https://steamcommunity.com/inventory/{steamid}/{appid}/{contextid}"
PRICE_URL = "https://steamcommunity.com/market/priceoverview/"
SELL_URL = "https://steamcommunity.com/market/sellitem/"


class SteamError(RuntimeError):
    """Raised for Steam API / HTTP failures."""


class SteamClient:
    """Thin, testable wrapper around Steam endpoints.

    Pass a custom ``session`` (e.g. ``requests.Session``) to enable real HTTP;
    the default uses a lazily-imported requests session.
    """

    def __init__(self, config: Config, session: Any = None) -> None:
        self.config = config
        self._session = session

    @property
    def session(self) -> Any:
        if self._session is None:
            try:
                import requests  # type: ignore
            except ImportError as exc:  # pragma: no cover - dependency guard
                raise SteamError(
                    "requests is required for online mode: pip install requests"
                ) from exc
            self._session = requests.Session()
            self._session.headers.update(
                {"User-Agent": "steam-inventory-manager/1.0 (+https://github.com)"}
            )
        return self._session

    # ---------- inventory ----------
    def fetch_inventory(
        self, appid: int, contextid: Optional[str] = None
    ) -> Dict[str, Any]:
        """Fetch raw inventory JSON for one app context."""
        ctx = contextid or self.config.contextid
        url = INVENTORY_URL.format(
            steamid=self.config.steamid, appid=appid, contextid=ctx
        )
        for attempt in range(1, self.config.max_retries + 1):
            try:
                resp = self.session.get(
                    url,
                    params={"l": self.config.language, "count": 5000},
                    timeout=self.config.request_timeout,
                )
                if resp.status_code == 429:
                    time.sleep(attempt * 2)
                    continue
                resp.raise_for_status()
                data = resp.json()
                if data.get("success") is False:
                    raise SteamError(f"Steam returned failure for appid {appid}")
                return data
            except SteamError:
                raise
            except Exception as exc:
                if attempt == self.config.max_retries:
                    raise SteamError(f"Failed to fetch inventory {appid}: {exc}") from exc
                time.sleep(attempt)
        raise SteamError(f"Failed to fetch inventory {appid}")

    def fetch_all(self) -> InventorySnapshot:
        """Fetch and merge inventories across configured app ids."""
        snapshot = InventorySnapshot(steamid=self.config.steamid, appids=list(self.config.appids))
        game_names = self._known_game_names()
        for appid in self.config.appids:
            raw = self.fetch_inventory(appid)
            snapshot.items.extend(self.parse_inventory(raw, appid, game_names))
        return snapshot

    def parse_inventory(
        self,
        raw: Dict[str, Any],
        appid: int,
        game_names: Optional[Dict[int, str]] = None,
    ) -> List[InventoryItem]:
        """Convert Steam's descriptions+assets payload into InventoryItem list."""
        game_names = game_names or self._known_game_names()
        descriptions = {
            (str(d.get("classid")), str(d.get("instanceid"))): d
            for d in raw.get("descriptions", [])
        }
        items: List[InventoryItem] = []
        for asset in raw.get("assets", []):
            key = (str(asset.get("classid")), str(asset.get("instanceid")))
            desc = descriptions.get(key, {})
            tags = {
                str(t.get("category")): str(t.get("localized_tag_name") or t.get("tag"))
                for t in desc.get("tags", [])
                if isinstance(t, dict)
            }
            items.append(
                InventoryItem(
                    item_id=str(asset.get("id", "")),
                    appid=int(asset.get("appid", appid)),
                    contextid=str(asset.get("contextid", self.config.contextid)),
                    classid=key[0],
                    instanceid=key[1],
                    market_hash_name=str(desc.get("market_hash_name") or desc.get("name", "")),
                    name=str(desc.get("name", "")),
                    game=game_names.get(int(asset.get("appid", appid)), ""),
                    item_type=tags.get("Type", ""),
                    rarity=tags.get("Rarity", ""),
                    tradable=bool(desc.get("tradable", False)),
                    marketable=bool(desc.get("marketable", False)),
                    commodity=bool(desc.get("commodity", False)),
                    amount=int(asset.get("amount", 1)),
                    icon_url=str(desc.get("icon_url", "")),
                    tags=tags,
                )
            )
        return items

    @staticmethod
    def _known_game_names() -> Dict[int, str]:
        return {
            730: "Counter-Strike 2",
            440: "Team Fortress 2",
            570: "Dota 2",
            753: "Steam",
        }

    # ---------- market ----------
    def fetch_price(self, market_hash_name: str, appid: int) -> Optional[int]:
        """Return lowest listing price in cents, or None if unavailable."""
        try:
            resp = self.session.get(
                PRICE_URL,
                params={
                    "appid": appid,
                    "currency": self.config.currency,
                    "market_hash_name": market_hash_name,
                },
                timeout=self.config.request_timeout,
            )
            resp.raise_for_status()
            data = resp.json()
            if not data.get("success"):
                return None
            lowest = data.get("lowest_price") or ""
            return self.parse_price_to_cents(lowest)
        except Exception:
            return None

    @staticmethod
    def parse_price_to_cents(text: str) -> Optional[int]:
        """Parse strings like '$1.23', '¥12.34', '1,23€' into integer cents."""
        if not text:
            return None
        digits = ""
        decimal_seen = False
        decimal_places = 0
        for ch in text:
            if ch.isdigit():
                digits += ch
                if decimal_seen:
                    decimal_places += 1
            elif ch in (".", ","):
                if decimal_seen:
                    break
                decimal_seen = True
        if not digits:
            return None
        if decimal_seen and decimal_places == 0:
            # separator used as thousands grouping, ignore it
            return int(digits)
        value = int(digits)
        if not decimal_seen:
            return value * 100
        if decimal_places == 1:
            return value * 10
        return int(round(value / (10 ** min(decimal_places, 3)) * 100))

    def submit_listing(
        self, item: InventoryItem, price_cents: int, amount: int = 1, dry_run: bool = True
    ) -> Dict[str, Any]:
        """Submit a single market listing (dry-run by default)."""
        payload = {
            "sessionid": self.config.sessionid,
            "appid": item.appid,
            "contextid": item.contextid,
            "itemid": item.item_id,
            "amount": amount,
            "price": price_cents,
        }
        if dry_run:
            return {"ok": True, "dry_run": True, "payload": payload}
        if not self.config.sessionid:
            return {"ok": False, "error": "sessionid not configured", "payload": payload}
        resp = self.session.post(
            SELL_URL, data=payload, timeout=self.config.request_timeout
        )
        resp.raise_for_status()
        data = resp.json()
        return {
            "ok": bool(data.get("success")),
            "dry_run": False,
            "response": data,
            "payload": payload,
        }
