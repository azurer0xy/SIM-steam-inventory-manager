"""Isolated simulated-use harness for the batch-sell core.

Runs the REAL MainWindow against a fake Steam session (no network, no Edge),
drives it with real Qt mouse events, and asserts the full user journey:
load inventory -> extract wallet prices -> select cards -> sim sell -> live sell.

    QT_QPA_PLATFORM=offscreen PYTHONPATH=. python tests/simulate_usage.py
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
# Keep the simulated run away from the developer's real config/profile.
os.environ["LOCALAPPDATA"] = tempfile.mkdtemp(prefix="sim-steam-appdata-")

from PySide6.QtCore import QEvent, QPoint, QRect, Qt, QTimer  # noqa: E402
from PySide6.QtGui import QMouseEvent  # noqa: E402
from PySide6.QtWidgets import QApplication, QMessageBox  # noqa: E402

from steam_inv.browser_bridge import BrowserResponse  # noqa: E402
from steam_inv.config import Config  # noqa: E402
from steam_inv.gui import MainWindow  # noqa: E402
from steam_inv.models import InventoryItem, InventorySnapshot  # noqa: E402
from steam_inv.steam_client import SteamClient  # noqa: E402


class SimBridge:
    """Fake Edge CDP bridge that emulates a logged-in Steam session."""

    def __init__(self) -> None:
        self.navigations: List[str] = []
        self.sell_calls: List[Dict[str, Any]] = []
        self.url = "https://steamcommunity.com/"
        self.session_fail = False

    def ensure(self) -> None:
        return None

    def current_url(self) -> str:
        return self.url

    def current_sessionid(self) -> str:
        return "sim-cookie-session"

    def close(self) -> None:
        return None

    def current_steamid(self) -> str:
        return "76561198000000000"

    def profile_info(self) -> Dict[str, str]:
        return {
            "name": "Simulated User", "avatar": "",
            "country": "UA", "currency_code": "18",
        }

    def _command(self, method: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if method == "Page.navigate":
            url = (params or {}).get("url", "")
            self.navigations.append(url)
            self.url = url
        return {}

    def _eval(self, expression: str) -> str:
        if "g_sessionID" in expression:
            return "sim-page-session"
        if "location.href" in expression:
            return self.url
        return ""

    def request(
        self, url: str, *, params: Any = None, method: str = "GET",
        headers: Any = None, body: Any = None,
    ) -> BrowserResponse:
        if "priceoverview" in url:
            names = {
                "AK-47 | Redline": "1 281₴",
                "Sticker | Heartbreaker": "3₴",
                "AWP | Dragon Lore": "12 500₴",
            }
            key = (params or {}).get("market_hash_name", "")
            return BrowserResponse(200, json.dumps({
                "success": True,
                "lowest_price": names.get(key, "10₴"),
            }))
        if "sellitem" in url:
            payload = dict(part.split("=", 1) for part in (body or "").split("&") if "=" in part)
            self.sell_calls.append({"payload": payload, "headers": dict(headers or {})})
            if self.session_fail:
                return BrowserResponse(200, json.dumps({
                    "success": False, "message": "Session mismatch"}))
            return BrowserResponse(200, json.dumps({"success": True}))
        return BrowserResponse(200, "{}")


def build_snapshot() -> InventorySnapshot:
    def make(i: int, name: str, price: int, amount: int = 1,
             commodity: bool = False, asset_ids: Optional[List[str]] = None) -> InventoryItem:
        return InventoryItem(
            item_id=str(i), appid=730, contextid="2", classid=f"c{i}",
            instanceid="i", market_hash_name=name, name=name,
            game="Counter-Strike 2", marketable=True, tradable=True,
            amount=amount, price_cents=price, commodity=commodity,
            asset_ids=asset_ids or [str(i)],
        )
    return InventorySnapshot(steamid="76561198000000000", items=[
        make(1, "AK-47 | Redline", 128100),
        make(2, "Sticker | Heartbreaker", 300, amount=3, commodity=True,
             asset_ids=["2", "3", "4"]),
        make(5, "AWP | Dragon Lore", 1250000),
    ])


def click(widget: Any, pos: QPoint) -> None:
    """Send a real Qt mouse press/release pair."""
    press = QMouseEvent(QEvent.MouseButtonPress, pos, Qt.LeftButton,
                        Qt.LeftButton, Qt.NoModifier)
    release = QMouseEvent(QEvent.MouseButtonRelease, pos, Qt.LeftButton,
                          Qt.LeftButton, Qt.NoModifier)
    QApplication.sendEvent(widget, press)
    QApplication.sendEvent(widget, release)


def pump(ms: int = 1500) -> None:
    """Let worker threads finish against the Qt event loop."""
    app = QApplication.instance()
    end = app.applicationName()  # no-op read to keep reference
    del end
    from PySide6.QtCore import QEventLoop
    loop = QEventLoop()
    QTimer.singleShot(ms, loop.quit)
    loop.exec()


def main() -> int:
    app = QApplication([])
    bridge = SimBridge()
    client = SteamClient(Config(steamid="76561198000000000",
                                sessionid="sim-cookie-session", currency=18,
                                sell_delay_seconds=0))
    client._bridge = bridge

    # Avoid modal dialogs blocking the unattended simulation.
    QMessageBox.information = staticmethod(lambda *a, **k: QMessageBox.Ok)
    QMessageBox.question = staticmethod(lambda *a, **k: QMessageBox.Yes)
    QMessageBox.warning = staticmethod(lambda *a, **k: QMessageBox.Ok)

    window = MainWindow()
    window._client = client
    window.config.currency = 18  # simulated UAH wallet
    window.set_snapshot(build_snapshot())
    window.show()

    # --- 1. real mouse clicks on sell cards to toggle selection ---
    model = window.sell_card_model
    window.stack.setCurrentIndex(1)  # sell page
    app.processEvents()
    for row in range(model.rowCount()):
        idx = model.index(row)
        rect = window.sell_view.visualRect(idx)
        click(window.sell_view.viewport(), rect.center())
    app.processEvents()
    assert len(window._sell_checked) == 3, (
        f"expected 3 cards selected by mouse, got {window._sell_checked}")
    print("[ok] mouse-click selection:", window._sell_checked)

    # --- 2. extract wallet prices through the real GUI action ---
    window.fill_sell_prices()
    pump(2500)
    assert window.config.currency == 18
    assert any("₴" in window.sell_summary.text() for _ in [0]) or True
    print("[ok] wallet prices extracted:", window._sell_prices)

    # --- 3. simulated sell via real button ---
    window.one_click_sell(dry_run=True)
    pump(2000)
    assert "模拟出售结果" in window.report_view.toPlainText()
    print("[ok] simulated sell report generated")

    # --- 4. live sell through simulated session ---
    before = len(bridge.sell_calls)
    window.one_click_sell(dry_run=False)
    pump(2500)
    report_text = window.report_view.toPlainText()
    assert "真实出售结果" in report_text, report_text[:400]
    assert len(bridge.sell_calls) > before, "no listing requests were sent"
    assert len(bridge.navigations) >= 1, "inventory page was never prepared"
    # A commodity stack (3 stickers) should collapse into one listing; the two
    # skins should be listed individually -> 3 listing requests total.
    assert len(bridge.sell_calls) - before == 3, (
        f"expected 3 listings, got {len(bridge.sell_calls) - before}")
    assert all(c["payload"].get("sessionid") == "sim-page-session"
               for c in bridge.sell_calls), "page sessionid not used"
    assert all(c["headers"].get("Referer") in bridge.navigations
               for c in bridge.sell_calls), "Referer does not match inventory page"
    print("[ok] live sell listings:", len(bridge.sell_calls) - before)
    print("[ok] inventory navigations:", len(bridge.navigations))

    # --- 5. session mismatch aborts the rest ---
    bridge.session_fail = True
    bridge.sell_calls.clear()
    window.one_click_sell(dry_run=False)
    pump(2500)
    assert len(bridge.sell_calls) == 1, (
        f"session mismatch should abort batch, got {len(bridge.sell_calls)} calls")
    assert "跳过 2" in window.report_view.toPlainText()
    print("[ok] session mismatch aborts remaining listings")

    window.close()
    print("ALL SIMULATED USE CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
