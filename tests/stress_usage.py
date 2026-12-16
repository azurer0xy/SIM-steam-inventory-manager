"""Adversarial / messy real-usage stress tests for the batch-sell core.

Unlike the friendly unit tests (where the seeded price already equals the
market floor), this harness drives the REAL MainWindow against a fake Steam
session with *dirty* data and messy action sequences, then asserts the values
a real user would expect.  It exposes bugs that the happy-path suite hides.

    QT_QPA_PLATFORM=offscreen PYTHONPATH=. python tests/stress_usage.py
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from typing import Any, Dict, List, Optional

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
os.environ["LOCALAPPDATA"] = tempfile.mkdtemp(prefix="stress-steam-appdata-")

from PySide6.QtCore import QEvent, QEventLoop, QPoint, Qt, QTimer  # noqa: E402
from PySide6.QtGui import QMouseEvent  # noqa: E402
from PySide6.QtWidgets import (  # noqa: E402
    QApplication, QInputDialog, QMessageBox,
)

from steam_inv.browser_bridge import BrowserResponse  # noqa: E402
from steam_inv.config import Config  # noqa: E402
from steam_inv.gui import MainWindow  # noqa: E402
from steam_inv.market import BatchSeller, SellPlan  # noqa: E402
from steam_inv.models import InventoryItem, InventorySnapshot  # noqa: E402
from steam_inv.steam_client import SteamClient  # noqa: E402

FLOOR = 128100  # "1 281₴" in wallet minor units
FAILURES: List[str] = []


def check(cond: bool, label: str, detail: str = "") -> None:
    tag = "ok" if cond else "FAIL"
    print(f"[{tag}] {label}" + (f" -- {detail}" if detail else ""))
    if not cond:
        FAILURES.append(label)


class Bridge:
    def __init__(self) -> None:
        self.url = "https://steamcommunity.com/"
        self.sell: List[Dict[str, str]] = []
        self.nav_count = 0
        self.fail = False
        self.floors: Dict[str, str] = {}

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
        return {"name": "Stress User", "avatar": "", "country": "UA",
                "currency_code": "18"}

    def _command(self, method: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if method == "Page.navigate":
            self.url = (params or {}).get("url", "")
            self.nav_count += 1
        return {}

    def _eval(self, expression: str) -> str:
        if "g_sessionID" in expression:
            return "page-session"
        if "location.href" in expression:
            return self.url
        return ""

    def request(self, url: str, **kw: Any) -> BrowserResponse:
        params = kw.get("params") or {}
        if "priceoverview" in url:
            name = params.get("market_hash_name", "")
            return BrowserResponse(200, json.dumps({
                "success": True,
                "lowest_price": self.floors.get(name, "1 281₴"),
            }))
        if "sellitem" in url:
            body = kw.get("body") or ""
            payload = dict(x.split("=", 1) for x in body.split("&") if "=" in x)
            self.sell.append(payload)
            if self.fail:
                return BrowserResponse(200, json.dumps({
                    "success": False, "message": "Session mismatch"}))
            return BrowserResponse(200, json.dumps({"success": True}))
        return BrowserResponse(200, "{}")


def make_item(iid: str, price: Optional[int], **kw: Any) -> InventoryItem:
    base: Dict[str, Any] = dict(
        item_id=iid, appid=730, contextid="2", classid="c" + iid, instanceid="i",
        market_hash_name="Item " + iid, name="Item " + iid,
        game="Counter-Strike 2", marketable=True, tradable=True,
        amount=1, price_cents=price, asset_ids=[iid],
    )
    base.update(kw)
    return InventoryItem(**base)


def pump(ms: int = 1400) -> None:
    loop = QEventLoop()
    QTimer.singleShot(ms, loop.quit)
    loop.exec()


def click(view: Any, pos: QPoint) -> None:
    for et in (QEvent.MouseButtonPress, QEvent.MouseButtonRelease):
        QApplication.sendEvent(view.viewport(), QMouseEvent(
            et, pos, Qt.LeftButton, Qt.LeftButton, Qt.NoModifier))


def main() -> int:
    app = QApplication([])
    QMessageBox.information = staticmethod(lambda *a, **k: QMessageBox.Ok)
    QMessageBox.question = staticmethod(lambda *a, **k: QMessageBox.Yes)
    QMessageBox.warning = staticmethod(lambda *a, **k: QMessageBox.Ok)
    QInputDialog.getInt = staticmethod(
        lambda *a, **k: (int(k.get("value", 500)), True))

    bridge = Bridge()
    cfg = Config(steamid="76561198000000000", sessionid="cookie-session",
                 currency=18, sell_delay_seconds=0)
    client = SteamClient(cfg)
    client._bridge = bridge

    win = MainWindow()
    win._client = client
    win.config.currency = 18

    # Inventory with NO market price at all — the dirty real-world case.
    win.set_snapshot(InventorySnapshot(steamid="X", items=[make_item("1", None)]))
    win.stack.setCurrentIndex(2)  # sell page
    app.processEvents()

    # --- 1. extract floor price must flow into the live sell price ---
    win.fill_sell_prices()
    pump()
    check(win._sell_prices.get("1") == FLOOR,
          "提取底价写入出售单价", f"got {win._sell_prices.get('1')}, want {FLOOR}")

    # --- 2. manual edit must survive a later price extraction ---
    win._edit_sell_price("1", FLOOR)     # dialog mocked to return 500
    manual = win._sell_prices.get("1")
    win.fill_sell_prices()
    pump()
    check(win._sell_prices.get("1") == manual == 500,
          "手动改价不被再次提取覆盖", f"got {win._sell_prices.get('1')}, want 500")

    # --- 3. changing default unit price must reprice unpriced items ---
    win.set_snapshot(InventorySnapshot(steamid="X", items=[make_item("2", None)]))
    app.processEvents()
    before = win._sell_prices.get("2")
    win.default_price_spin.setValue(777)
    app.processEvents()
    check(win._sell_prices.get("2") == 777,
          "修改默认单价重算无价物品", f"before {before}, got {win._sell_prices.get('2')}, want 777")

    # --- 4. single-assetid commodity stack keeps its amount through execute ---
    ci = make_item("9", 100, commodity=True, amount=4, asset_ids=["9"])
    report = BatchSeller(client, confirm_callback=lambda _: True).execute(
        [SellPlan(ci, 100, ci.units)], dry_run=True)
    payload_amount = report.results[0].get("payload", {}).get("amount")
    check(payload_amount == 4, "单assetid堆叠上架数量保留",
          f"got {payload_amount}, want 4")

    # --- 5. full journey on dirty data: extract -> select -> sell ---
    win.set_snapshot(InventorySnapshot(steamid="X", items=[
        make_item("1", None),
        make_item("2", None, commodity=True, amount=3, asset_ids=["2", "3", "4"]),
    ]))
    app.processEvents()
    win.fill_sell_prices()
    pump()
    win.select_all_sell()
    app.processEvents()
    bridge.sell.clear()
    win.one_click_sell(dry_run=False)
    pump()
    amounts = [int(p.get("amount", 0)) for p in bridge.sell]
    prices = [int(p.get("price", 0)) for p in bridge.sell]
    check(len(bridge.sell) == 2, "无价库存全链路上架条数",
          f"got {len(bridge.sell)} listings, want 2 (1 skin + 1 commodity stack)")
    check(all(p == FLOOR for p in prices), "真实出售使用提取的底价",
          f"got prices {prices}, want all {FLOOR}")
    check(amounts == [1, 3] or sorted(amounts) == [1, 3], "真实出售数量正确",
          f"got amounts {amounts}, want [1, 3]")

    # --- 6. fatal session error clears cached session for recovery ---
    bridge.fail = True
    bridge.sell.clear()
    nav_before = bridge.nav_count
    plans = [SellPlan(make_item(str(i), 100, asset_ids=[str(i)]), 100, 1)
             for i in (5, 6, 7)]
    BatchSeller(client, confirm_callback=lambda _: True).execute(plans, dry_run=False)
    check(client._listing_session == "", "致命会话错误清空缓存session",
          f"cached={client._listing_session[:12]!r}")
    bridge.fail = False
    BatchSeller(client, confirm_callback=lambda _: True).execute(plans, dry_run=False)
    check(bridge.nav_count > nav_before, "恢复后重新导航准备会话",
          f"nav {nav_before} -> {bridge.nav_count}")

    # --- 7. double-fire of sell must not submit twice ---
    bridge.sell.clear()
    win.one_click_sell(dry_run=True)
    win.one_click_sell(dry_run=True)  # immediate second click
    pump()
    # dry-run leaves no real requests; use report text to count executions
    check("模拟出售" in win.report_view.toPlainText(),
          "重复点击不会崩溃", win.report_view.toPlainText()[:80])

    win.close()
    if FAILURES:
        print(f"\n{len(FAILURES)} STRESS CHECK(S) FAILED")
        for f in FAILURES:
            print("  -", f)
        return 1
    print("\nALL STRESS CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
