"""Steam inventory client - browser channel only.

All community requests are made by a real Edge/Chrome tab through the CDP
bridge, so no direct HTTP / SNI-bypass / WebAPI fallback paths remain.
"""

from __future__ import annotations

import time
from typing import Any, Dict, List, Optional
from urllib.parse import urlencode

from .config import Config
from .models import InventoryItem, InventorySnapshot

INVENTORY_URL = "https://steamcommunity.com/inventory/{steamid}/{appid}/{contextid}"
PRICE_URL = "https://steamcommunity.com/market/priceoverview/"
SELL_URL = "https://steamcommunity.com/market/sellitem/"


class SteamError(RuntimeError):
    """Raised for Steam API / HTTP failures."""


class SteamClient:
    """Inventory client that uses a browser tab as its only HTTP transport."""

    def __init__(self, config: Config, session: Any = None) -> None:
        self.config = config
        self._bridge: Any = None

    # ---------- browser channel ----------
    def _get_bridge(self) -> Any:
        if self._bridge is None:
            from .browser_bridge import BrowserBridge

            self._bridge = BrowserBridge(
                port=getattr(self.config, "browser_port", 9223),
                headless=getattr(self.config, "browser_headless", False),
            )
        return self._bridge

    def close(self) -> None:
        if self._bridge is not None:
            self._bridge.close()
            self._bridge = None

    # ---------- inventory ----------
    def fetch_inventory(
        self, appid: int, contextid: Optional[str] = None
    ) -> Dict[str, Any]:
        """Fetch a full inventory through the browser, following Steam pagination."""
        from .browser_bridge import BrowserBridgeError

        bridge = self._get_bridge()
        ctx = contextid or self.config.contextid
        url = INVENTORY_URL.format(
            steamid=self.config.steamid, appid=appid, contextid=ctx
        )
        params: Dict[str, Any] = {"l": self.config.language, "count": 75}
        assets: List[Dict[str, Any]] = []
        descriptions: Dict[str, Dict[str, Any]] = {}
        seen_assets: set = set()

        try:
            for page in range(20):  # Steam returns ~75 assets per response
                resp = None
                last_error: Optional[Exception] = None
                for retry in range(max(1, self.config.max_retries)):
                    try:
                        candidate = bridge.request(url, params=params)
                        if candidate.status_code == 429:
                            wait = 5 * (retry + 1)
                            retry_after = candidate.headers.get("Retry-After", "")
                            if retry_after.isdigit():
                                wait = max(wait, min(int(retry_after), 60))
                            last_error = SteamError(
                                f"Steam 限流(429)，等待 {wait}s 后重试"
                            )
                            time.sleep(wait)
                            continue
                        resp = candidate
                        break
                    except Exception as exc:
                        last_error = exc
                        time.sleep(1.0 + retry)
                if resp is None:
                    raise BrowserBridgeError(str(last_error))
                resp.raise_for_status()
                data = resp.json()
                if data.get("success") is False:
                    raise SteamError(
                        f"Steam 返回失败：appid {appid} 库存不可用（可能设为私密）"
                    )
                for asset in data.get("assets", []):
                    key = str(asset.get("assetid"))
                    if key and key not in seen_assets:
                        seen_assets.add(key)
                        assets.append(asset)
                for desc in data.get("descriptions", []):
                    key = f"{desc.get('classid')}:{desc.get('instanceid')}"
                    descriptions[key] = desc
                if not data.get("more_items") or not data.get("last_assetid"):
                    break
                params["start_assetid"] = data["last_assetid"]
                time.sleep(2.5)  # 模拟人工翻页，降低触发限流概率
        except SteamError:
            raise
        except BrowserBridgeError as exc:
            raise SteamError(f"浏览器抓取库存 {appid} 失败：{exc}") from exc
        except Exception as exc:
            raise SteamError(f"浏览器抓取库存 {appid} 失败：{exc}") from exc

        return {
            "success": True,
            "assets": assets,
            "inventory": assets,
            "descriptions": list(descriptions.values()),
            "total_inventory_count": len(assets),
        }

    def fetch_all(self) -> InventorySnapshot:
        """Fetch and merge all configured game inventories."""
        snapshot = InventorySnapshot(
            steamid=self.config.steamid, appids=list(self.config.appids)
        )
        game_names = self._known_game_names()
        for index, appid in enumerate(self.config.appids):
            if index:
                time.sleep(5.0)  # 游戏之间间隔，避免按 IP 限流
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
            resp = self._get_bridge().request(
                PRICE_URL,
                params={
                    "appid": appid,
                    "currency": self.config.currency,
                    "market_hash_name": market_hash_name,
                },
            )
            resp.raise_for_status()
            data = resp.json()
            if not data.get("success"):
                return None
            return self.parse_price_to_cents(data.get("lowest_price") or "")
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
        bridge = self._get_bridge()
        bridge.open_inventory(self.config.steamid, item.appid, item.contextid)
        resp = bridge.request(
            SELL_URL,
            method="POST",
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            body=urlencode(payload),
        )
        resp.raise_for_status()
        data = resp.json()
        return {
            "ok": bool(data.get("success")),
            "dry_run": False,
            "response": data,
            "payload": payload,
        }
