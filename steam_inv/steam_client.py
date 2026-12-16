"""Steam inventory client - browser channel only.

All community requests are made by a real Edge/Chrome tab through the CDP
bridge, so no direct HTTP / SNI-bypass / WebAPI fallback paths remain.
"""

from __future__ import annotations

import re
import time
from typing import Any, Dict, List, Optional
from urllib.parse import urlencode

from .config import Config
from .models import InventoryItem, InventorySnapshot

INVENTORY_URL = "https://steamcommunity.com/inventory/{steamid}/{appid}/{contextid}"
PRICE_URL = "https://steamcommunity.com/market/priceoverview/"
SELL_URL = "https://steamcommunity.com/market/sellitem/"

# Transient Steam replies that succeed on retry after a cooldown (mirrors
# Steam Economy Enhancer's isRetryMessage). They are NOT fatal: the listing
# was not created, so requeueing is safe.
RETRYABLE_MESSAGES = (
    "you cannot sell any items until your previous action completes",
    "there was a problem listing your item",
    "we were unable to contact the game's item server",
    "try again",
)


class SteamError(RuntimeError):
    """Raised for Steam API / HTTP failures."""


class SteamClient:
    """Inventory client that uses a browser tab as its only HTTP transport."""

    def __init__(self, config: Config, session: Any = None) -> None:
        self.config = config
        self._bridge: Any = None
        self._wallet_checked = False
        # A batch of listings shares one inventory-page session. Re-navigating
        # for every assetid is slow and can invalidate the in-flight session.
        self._listing_session = ""
        self._listing_url = ""
        self._listing_force = False
        self._wallet_fees_cache: Any = None

    # ---------- browser channel ----------
    def _get_bridge(self) -> Any:
        if self._bridge is None:
            from .browser_bridge import create_browser_bridge

            self._bridge = create_browser_bridge(
                port=getattr(self.config, "browser_port", 9223),
                headless=getattr(self.config, "browser_headless", True),
            )
        return self._bridge

    def close(self) -> None:
        if self._bridge is not None:
            self._bridge.close()
            self._bridge = None

    def resolve_identity(self) -> str:
        """Read SteamID64 / sessionid from the silent browser session."""
        bridge = self._get_bridge()
        steamid = bridge.current_steamid()
        if not steamid:
            raise SteamError(
                "未检测到 Steam 登录状态。请先通过“扫码登录 Steam”入口登录，"
                "再点击“登录完成”。"
            )
        self.config.steamid = steamid
        self.config.sessionid = bridge.current_sessionid()
        self.detect_wallet_currency()
        return steamid

    def detect_wallet_currency(self) -> int:
        """Read the wallet currency code from the logged-in Steam market page.

        Every price (lookup, display and listing) must be computed in the
        wallet's own currency, so this overrides the configured default with
        the real value from the account. Cached for the lifetime of the client.
        """
        if self._wallet_checked:
            return self.config.currency
        profile: Dict[str, str] = {}
        try:
            profile = self.profile_info()
            code = int(profile.get("currency_code") or 0)
            if code > 0:
                self.config.currency = code
            country = profile.get("country") or ""
            if country:
                self.config.wallet_country = country
        except Exception:
            pass
        # Reuse the market-page data already fetched by profile_info(); no
        # second request is needed to learn the fee configuration.
        self.detect_wallet_fees(profile)
        self._wallet_checked = True
        return self.config.currency

    # ---------- market fees ----------
    def wallet_fees(self) -> Any:
        """Return the logged-in wallet's fee config (parsed once, cached)."""
        if self._wallet_fees_cache is None:
            # Avoid an extra network request: derive fee config from config
            # defaults (already refreshed from profile_info on login if any).
            self.detect_wallet_fees()
        return self._wallet_fees_cache

    def detect_wallet_fees(self, profile: Optional[Dict[str, str]] = None) -> Any:
        """Build the wallet's fee config from already-fetched profile data.

        ``profile_info()`` parses the fee fields from the market page in the
        same request it uses for currency detection; passing that dict here
        avoids a second HTTP round trip.  Falls back to the CS2/Dota/TF2
        defaults (5% + 10%, min one minor unit) when fields are unavailable.
        """
        from .fees import WalletFees

        def to_float(value: Any, default: float) -> float:
            try:
                return float(value) if value not in (None, "") else default
            except (TypeError, ValueError):
                return default

        def to_int(value: Any, default: int) -> int:
            try:
                return int(float(value)) if value not in (None, "") else default
            except (TypeError, ValueError):
                return default

        from .fees import currency_uses_round

        p = profile or {}
        currency = p.get("currency_code") or self.config.currency
        fees = WalletFees(
            fee_percent=to_float(p.get("fee_percent"), self.config.fee_percent),
            publisher_fee=to_float(p.get("publisher_fee"), self.config.publisher_fee),
            minimum_fee=to_int(p.get("minimum_fee"), self.config.minimum_fee),
            fee_base=to_int(p.get("fee_base"), self.config.fee_base),
            use_round=currency_uses_round(currency),
        )
        self.config.fee_percent = fees.fee_percent
        self.config.publisher_fee = fees.publisher_fee
        self.config.minimum_fee = fees.minimum_fee
        self.config.fee_base = fees.fee_base
        self._wallet_fees_cache = fees
        return fees

    def minimum_listing_price(self) -> int:
        """Lowest buyer price Steam accepts for this wallet, in minor units."""
        return self.wallet_fees().minimum_listing_price()

    def net_income(self, listing_price_cents: int) -> int:
        """Seller net (what lands in the wallet) for a buyer/listing price."""
        return self.wallet_fees().received_for_listing_price(listing_price_cents)

    def profile_info(self) -> Dict[str, str]:
        """Persona name, avatar URL and wallet region from the browser session."""
        return self._get_bridge().profile_info()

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
        steamid = self.resolve_identity()
        snapshot = InventorySnapshot(
            steamid=steamid, appids=list(self.config.appids)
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
        """Convert Steam's descriptions+assets payload into stacked items.

        Steam returns one asset (and one assetid) per copy, so identical
        stickers/cases/skins arrive as many near-duplicate entries. We merge
        assets sharing classid:instanceid into a single InventoryItem with the
        amounts summed and every assetid retained for listing.
        """
        game_names = game_names or self._known_game_names()
        descriptions = {
            (str(d.get("classid")), str(d.get("instanceid"))): d
            for d in raw.get("descriptions", [])
        }
        stacks: Dict[tuple, Dict[str, Any]] = {}
        order: List[tuple] = []
        for asset in raw.get("assets", []):
            key = (str(asset.get("classid")), str(asset.get("instanceid")))
            asset_id = str(asset.get("assetid") or asset.get("id") or "")
            qty = int(asset.get("amount", 1) or 1)
            if key not in stacks:
                stacks[key] = {
                    "asset_ids": [],
                    "amount": 0,
                    "appid": int(asset.get("appid", appid)),
                    "contextid": str(asset.get("contextid", self.config.contextid)),
                }
                order.append(key)
            stack = stacks[key]
            if asset_id:
                stack["asset_ids"].append(asset_id)
            stack["amount"] += qty

        items: List[InventoryItem] = []
        for key in order:
            stack = stacks[key]
            desc = descriptions.get(key, {})
            tags = {
                str(t.get("category")): str(t.get("localized_tag_name") or t.get("tag"))
                for t in desc.get("tags", [])
                if isinstance(t, dict)
            }
            asset_ids = stack["asset_ids"]
            primary_id = asset_ids[0] if asset_ids else ""
            items.append(
                InventoryItem(
                    item_id=primary_id,
                    appid=stack["appid"],
                    contextid=stack["contextid"],
                    classid=key[0],
                    instanceid=key[1],
                    market_hash_name=str(desc.get("market_hash_name") or desc.get("name", "")),
                    name=str(desc.get("name", "")),
                    game=game_names.get(stack["appid"], ""),
                    item_type=tags.get("Type", ""),
                    rarity=tags.get("Rarity", ""),
                    tradable=bool(desc.get("tradable", False)),
                    marketable=bool(desc.get("marketable", False)),
                    commodity=bool(desc.get("commodity", False)),
                    amount=max(stack["amount"], len(asset_ids), 1),
                    icon_url=str(desc.get("icon_url", "")),
                    tags=tags,
                    asset_ids=asset_ids,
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
        """Return the real lowest listing price in wallet currency cents.

        Uses the wallet's own currency code (auto-detected from the logged-in
        session), never a hardcoded default, so prices are comparable to what
        the user actually sees on the Steam market and to listing prices.
        """
        bridge = self._get_bridge()
        # Ensure the wallet currency has been resolved from the account.
        if not self._wallet_checked:
            self.detect_wallet_currency()
        last_error: Optional[Exception] = None
        for retry in range(max(1, self.config.max_retries)):
            try:
                resp = bridge.request(
                    PRICE_URL,
                    params={
                        "appid": appid,
                        "currency": self.config.currency,
                        "market_hash_name": market_hash_name,
                    },
                )
                if resp.status_code == 429:
                    wait = min(5 * (retry + 1), 30)
                    time.sleep(wait)
                    continue
                resp.raise_for_status()
                data = resp.json()
                if not data.get("success"):
                    return None
                raw = data.get("lowest_price") or data.get("median_price") or ""
                return self.parse_price_to_cents(raw)
            except Exception as exc:
                last_error = exc
                time.sleep(1.0 + retry)
        return None

    @staticmethod
    def parse_price_to_cents(text: str) -> Optional[int]:
        """Parse a Steam market price into integer cents (minor units).

        Steam formats prices differently per wallet locale:
          '$28.21', '¥ 189.38', 'R 497.08', 'ARS$ 46.000,32',
          '1 281₴', '3₴', '1,42₴'
        The last separator in the string is the decimal mark; earlier ones
        (and spaces) are thousands grouping. Result is always cents.
        """
        if not text:
            return None
        s = str(text).strip()
        # Keep only digits and the two candidate separators. Spaces/dots/
        # commas all become one of "." (decimal candidate) or "," (grouping),
        # decided below — we start by keeping them as markers.
        cleaned = "".join(
            ch for ch in s if ch.isdigit() or ch in ".," or ch.isspace()
        ).strip()
        if not cleaned or not any(ch.isdigit() for ch in cleaned):
            return None

        # Locate the decimal separator: the last "," or "." whose following
        # digit run is 1-2 digits long. A run of exactly 3 digits is grouping
        # (e.g. '1 281', '1.281', '46.000' before a comma decimal).
        decimal_pos = -1
        for idx in range(len(cleaned) - 1, -1, -1):
            if cleaned[idx] in ".,":
                trailing = re.sub(r"[^0-9]", "", cleaned[idx + 1:])
                if 1 <= len(trailing) <= 2:
                    decimal_pos = idx
                break  # only the last separator can be the decimal mark

        if decimal_pos >= 0:
            int_raw = cleaned[:decimal_pos]
            frac_raw = cleaned[decimal_pos + 1:]
        else:
            int_raw = cleaned
            frac_raw = ""

        int_part = re.sub(r"[^0-9]", "", int_raw)
        frac_part = re.sub(r"[^0-9]", "", frac_raw)
        if not int_part and not frac_part:
            return None
        if not int_part:
            int_part = "0"

        # Normalise fraction to exactly 2 digits (cents).
        if not frac_part:
            frac_part = "00"
        elif len(frac_part) == 1:
            frac_part += "0"
        else:
            frac_part = frac_part[:2]

        return int(int_part) * 100 + int(frac_part)

    def prepare_listing_session(self, force: bool = False) -> str:
        """Navigate to the inventory page once and cache its sessionid.

        Steam validates market sell requests against the inventory page origin.
        Reusing one prepared session for the whole batch avoids a 2.5s
        navigation per assetid and keeps every listing in the same context.
        """
        if self._listing_session and not force and not self._listing_force:
            return self._listing_session
        # A previous fatal session error forces a fresh navigation regardless
        # of the cached URL, because the old page sessionid is no longer valid.
        force = force or self._listing_force
        if not self.config.steamid or not self.config.sessionid:
            self.resolve_identity()
        bridge = self._get_bridge()
        bridge.ensure()
        inv_url = (
            f"https://steamcommunity.com/profiles/{self.config.steamid}/inventory"
        )
        current = bridge.current_url()
        already_there = (
            "steamcommunity.com" in current
            and f"/profiles/{self.config.steamid}/inventory" in current
        )
        if force or not already_there:
            bridge._command("Page.navigate", {"url": inv_url})
            deadline = time.time() + 10.0
            while time.time() < deadline:
                if bridge._eval(
                    "typeof g_sessionID !== 'undefined' ? g_sessionID : ''"
                ):
                    break
                time.sleep(0.2)
        page_sid = bridge._eval(
            "typeof g_sessionID !== 'undefined' ? g_sessionID : ''"
        )
        session = page_sid or self.config.sessionid or bridge.current_sessionid()
        self.config.sessionid = session
        self._listing_session = session
        self._listing_url = inv_url
        self._listing_force = False
        return session

    def submit_listing(
        self, item: InventoryItem, price_cents: int, amount: int = 1, dry_run: bool = True
    ) -> Dict[str, Any]:
        """Backward-compatible wrapper: list the item's primary assetid."""
        return self.submit_listing_asset(
            item, price_cents, [item.item_id] if item.item_id else [],
            amount=amount, dry_run=dry_run,
        )

    def submit_listing_asset(
        self,
        item: InventoryItem,
        price_cents: int,
        asset_ids: List[str],
        *,
        amount: Optional[int] = None,
        dry_run: bool = True,
    ) -> Dict[str, Any]:
        """Submit one listing for the given assetid(s) (dry-run by default).

        ``price_cents`` is in the WALLET currency's minor units (e.g. UAH
        kopiykas). Commodity stacks pass several assetids with an amount;
        non-commodity items pass exactly one assetid with amount 1. The request
        must originate from the inventory page with the page's own sessionid
        and a matching Referer, or Steam rejects it as Session mismatch.
        """
        ids = [a for a in asset_ids if a]
        if not ids:
            ids = [a for a in item.asset_ids if a]
        primary = ids[0] if ids else item.item_id
        list_amount = amount if amount is not None else (
            len(ids) if item.commodity else 1
        )
        payload = {
            "sessionid": self.config.sessionid,
            "appid": item.appid,
            "contextid": item.contextid,
            # ``assetid`` is the field the current Steam inventory script and
            # every mature client (steampy, node-steam-community, SIH) send.
            # ``itemid`` is kept as a compatibility alias for older Steam
            # endpoints; sending both is harmless and maximally compatible.
            "assetid": primary,
            "itemid": primary,
            "amount": list_amount,
            "price": price_cents,
        }
        if dry_run:
            return {"ok": True, "dry_run": True, "payload": payload,
                    "currency": self.config.currency}
        if not self.config.sessionid or not self.config.steamid:
            self.resolve_identity()
        if not self.config.sessionid or not self.config.steamid:
            return {"ok": False, "error": "浏览器会话未登录 Steam", "payload": payload}
        if not primary:
            return {"ok": False, "error": "物品缺少 assetid，无法上架", "payload": payload}
        # Steam rejects listings below the wallet's minimum price (net 1 minor
        # unit + fees, typically 3 units: 1 seller + 1 Steam + 1 publisher).
        # Reject locally with a clear reason instead of burning an API call.
        minimum_price = self.minimum_listing_price()
        if price_cents < minimum_price:
            return {
                "ok": False,
                "error": (
                    f"价格 {price_cents} 低于 Steam 最低挂牌价 {minimum_price}"
                    "（最小单位），请提高价格"
                ),
                "minimum_price": minimum_price,
                "payload": payload,
            }

        session = self.prepare_listing_session()
        payload["sessionid"] = session
        bridge = self._get_bridge()
        inv_url = self._listing_url
        attempts = max(1, int(getattr(self.config, "max_retries", 3)))
        resp: Any = None
        for attempt in range(attempts):
            resp = bridge.request(
                SELL_URL,
                method="POST",
                headers={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Referer": inv_url,
                    "X-Requested-With": "XMLHttpRequest",
                    "Origin": "https://steamcommunity.com",
                },
                body=urlencode(payload),
            )
            if resp.status_code != 429:
                break
            wait = 2 * (attempt + 1)
            retry_after = str((resp.headers or {}).get("Retry-After", ""))
            if retry_after.isdigit():
                wait = min(int(retry_after), 30)
            if attempt < attempts - 1 and wait > 0:
                time.sleep(wait)
        if resp.status_code == 429:
            return {
                "ok": False, "error": "Steam 限流(429)，请稍后重试",
                "payload": payload, "currency": self.config.currency,
                "response": {"status": 429}, "fatal": False,
            }
        data: Any
        try:
            data = resp.json()
        except Exception:
            data = {"raw": resp.text[:500]}
        ok = bool(data.get("success")) if isinstance(data, dict) else False
        message = str(data.get("message", "")) if isinstance(data, dict) else ""
        fatal = False
        retryable = False
        error_kind = ""
        if not ok:
            lowered = f"{message} {data}".lower()
            retryable = any(m in lowered for m in RETRYABLE_MESSAGES)
            # Session problems are fatal: every later request in the batch
            # would fail for the same reason, so stop immediately.
            session_markers = (
                "session mismatch", "invalid session", "not logged in",
                "no valid session", "please log in", "expired",
                "会话", "未登录", "登录状态",
            )
            # Trade/market restrictions are also fatal for the whole batch:
            # a restricted account cannot list anything until the hold lapses.
            restriction_markers = (
                "not eligible", "not available for sale", "trade restriction",
                "market restriction", "unable to use the market",
                "temporarily", "15 days", "交易限制", "市场限制",
            )
            if any(m in lowered for m in session_markers):
                fatal = True
                error_kind = "session"
            elif any(m in lowered for m in restriction_markers):
                fatal = True
                error_kind = "restriction"
            elif "minimum" in lowered or "price" in lowered and "low" in lowered:
                error_kind = "price"
            elif "confirm" in lowered:
                error_kind = "confirmation"
            else:
                error_kind = "other"
        if fatal:
            # The cached page session (or account eligibility) is now known
            # to be bad. Drop it so a later batch re-navigates and reads a
            # fresh sessionid (e.g. after the user re-scans the QR code).
            self._listing_session = ""
            self._listing_force = True
        return {
            "ok": ok,
            "dry_run": False,
            "response": data,
            "message": message,
            "fatal": fatal,
            "retryable": retryable,
            "error_kind": error_kind,
            "payload": payload,
            "currency": self.config.currency,
        }
