"""PySide6 desktop GUI for Steam inventory management (browser channel only)."""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from PySide6.QtCore import (
    QAbstractListModel, QAbstractTableModel, QByteArray, QEvent, QRect, QRectF,
    QSize, Qt, QThread, QTimer, Signal,
)
from PySide6.QtGui import (
    QAction, QColor, QFont, QFontMetrics, QIcon, QLinearGradient, QMouseEvent,
    QPainter, QPainterPath, QPen, QPixmap,
)
from PySide6.QtWidgets import (
    QAbstractItemView,
    QApplication,
    QButtonGroup,
    QCheckBox,
    QComboBox,
    QFileDialog,
    QFormLayout,
    QFrame,
    QGroupBox,
    QHBoxLayout,
    QHeaderView,
    QInputDialog,
    QLabel,
    QLineEdit,
    QListView,
    QMainWindow,
    QMessageBox,
    QPushButton,
    QSpinBox,
    QSplitter,
    QStackedWidget,
    QStyle,
    QStyledItemDelegate,
    QTabWidget,
    QTableView,
    QTableWidget,
    QTableWidgetItem,
    QTextEdit,
    QVBoxLayout,
    QWidget,
)

from .charts import BarChart, DonutChart
from .config import Config
from .exporters import items_to_csv
from .inventory import duplicates, filter_items, statistics, top_items
from .market import BatchSeller, SellPlan
from .models import InventoryItem, InventorySnapshot
from .steam_client import SteamClient
from .theme import DARK_QSS

# Steam currency codes -> display symbols. The active code is detected from
# the logged-in wallet at runtime, never hardcoded.
CURRENCY_SYMBOL = {
    1: "$", 2: "£", 3: "€", 4: "CHF ", 5: "₽", 6: "zł", 7: "R$", 8: "¥",
    9: "kr", 10: "A$", 11: "kr", 12: "₹", 13: "HK$", 14: "NT$", 15: "₺",
    16: "C$", 17: "NZ$", 18: "₴", 19: "S$", 20: "Rp", 21: "₩", 22: "NZ$",
    23: "¥", 24: "COL$", 25: "SR", 26: "د.إ", 27: "₪", 28: "R$", 29: "Kč",
    30: "Lei", 31: "Ft", 32: "лв", 33: "kr", 34: "ARS$", 35: "дин",
}


def money(cents: Optional[int], currency: int = 18) -> str:
    if cents is None:
        return "-"
    return f"{CURRENCY_SYMBOL.get(currency, '')}{cents / 100:,.2f}"


def app_dir() -> Path:
    base = Path(os.environ.get("APPDATA", str(Path.home()))) / "SteamInventoryManager"
    base.mkdir(parents=True, exist_ok=True)
    return base


def config_path() -> Path:
    """Persist non-sensitive preferences in a stable location."""
    return app_dir() / "config.json"


def resource_path(name: str) -> Path:
    """Resolve bundled resources both in source and in the PyInstaller exe."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "steam_inv" / "resources" / name
    return Path(__file__).resolve().parent / "resources" / name


def resource_pixmap(name: str) -> QPixmap:
    return QPixmap(str(resource_path(name)))


def glyph_pixmap(kind: str, size: int = 64, color: str = "#8FA8BD") -> QPixmap:
    """Draw a clean, transparent geometric glyph. No brand asset, no color block."""
    pm = QPixmap(size, size)
    pm.fill(Qt.transparent)
    p = QPainter(pm)
    p.setRenderHint(QPainter.Antialiasing)
    p.setPen(QPen(QColor(color), max(2, size // 22), Qt.SolidLine, Qt.RoundCap, Qt.RoundJoin))
    p.setBrush(Qt.NoBrush)
    u = size / 100.0

    def X(v: float) -> int:
        return int(v * u)

    if kind == "grid":  # inventory — 2x2 squares
        w, g, m = X(24), X(10), X(20)
        for x, y in ((m, m), (m + w + g, m), (m, m + w + g), (m + w + g, m + w + g)):
            p.drawRoundedRect(QRect(x, y, w, w), X(5), X(5))
    elif kind == "chart":  # statistics — bars
        base = X(80)
        p.drawLine(X(14), base, X(86), base)
        for x, top in ((X(26), X(40)), (X(50), X(22)), (X(74), X(50))):
            p.drawLine(x, base, x, top)
    elif kind == "tag":  # sell — price tag
        pts = [(X(20), X(52)), (X(52), X(20)), (X(80), X(20)),
               (X(80), X(48)), (X(48), X(80))]
        for i in range(len(pts) - 1):
            p.drawLine(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1])
        p.drawLine(pts[-1][0], pts[-1][1], pts[0][0], pts[0][1])
        p.drawEllipse(QRect(X(64), X(34), X(9), X(9)))
    elif kind == "user":  # profile — head + shoulders
        p.drawEllipse(QRect(X(36), X(16), X(28), X(28)))
        p.drawArc(QRect(X(18), X(46), X(64), X(46)), 0, 180 * 16)
    elif kind == "login":  # sign in — key
        p.drawEllipse(QRect(X(14), X(18), X(34), X(34)))
        p.drawLine(X(36), X(40), X(82), X(80))
        p.drawLine(X(68), X(66), X(80), X(54))
    elif kind == "image":  # neutral artwork placeholder
        p.drawRoundedRect(QRect(X(14), X(18), X(72), X(64)), X(8), X(8))
        p.drawEllipse(QRect(X(24), X(28), X(13), X(13)))
        p.drawLine(X(18), X(74), X(44), X(48))
        p.drawLine(X(44), X(48), X(60), X(62))
        p.drawLine(X(60), X(62), X(76), X(48))
    p.end()
    return pm


def glyph_icon(kind: str, size: int = 64, color: str = "#8FA8BD") -> QIcon:
    return QIcon(glyph_pixmap(kind, size, color))


# ---------- threads ----------
class Worker(QThread):
    """Run a blocking callable off the UI thread."""

    succeeded = Signal(object)
    failed = Signal(str)

    def __init__(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> None:
        super().__init__()
        self._fn = fn
        self._args = args
        self._kwargs = kwargs

    def run(self) -> None:  # pragma: no cover - Qt event loop
        try:
            self.succeeded.emit(self._fn(*self._args, **self._kwargs))
        except Exception as exc:
            self.failed.emit(str(exc))


# ---------- table model ----------
class InventoryModel(QAbstractTableModel):
    HEADERS = ["图片", "ID", "AppID", "游戏", "名称", "稀有度", "类型", "数量", "单价", "总价", "可出售"]
    ITEM_ROLE = Qt.UserRole + 1

    def __init__(self, currency: int = 23, parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)
        self.items: List[InventoryItem] = []
        self.currency = currency
        self.icons: Dict[str, QPixmap] = {}

    def set_items(self, items: List[InventoryItem]) -> None:
        self.beginResetModel()
        self.items = list(items)
        self.endResetModel()

    def set_icons(self, icons: Dict[str, QPixmap]) -> None:
        self.icons = icons
        if self.rowCount():
            top = self.index(0, 0)
            bottom = self.index(self.rowCount() - 1, 0)
            self.dataChanged.emit(top, bottom, [Qt.DecorationRole])

    def rowCount(self, parent=None) -> int:
        return len(self.items)

    def columnCount(self, parent=None) -> int:
        return len(self.HEADERS)

    def _value(self, item: InventoryItem, col: int) -> Any:
        return [
            "", item.item_id, item.appid, item.game, item.market_hash_name,
            item.rarity, item.item_type, item.amount,
            item.price_cents or 0, (item.price_cents or 0) * item.amount,
            "是" if item.is_sellable else "否",
        ][col]

    def data(self, index, role=Qt.DisplayRole):
        if not index.isValid() or not (0 <= index.row() < len(self.items)):
            return None
        item = self.items[index.row()]
        col = index.column()
        if role == Qt.DisplayRole:
            if col == 0:
                return ""
            if col == 8:
                return money(item.price_cents, self.currency)
            if col == 9:
                return money((item.price_cents or 0) * item.amount, self.currency)
            return str(self._value(item, col))
        if role == Qt.DecorationRole and col == 0:
            return self.icons.get(item.icon_url)
        if role == Qt.UserRole:
            return self._value(item, col)
        if role == self.ITEM_ROLE:
            return item
        if role == Qt.TextAlignmentRole and col in (1, 2, 7, 8, 9):
            return int(Qt.AlignRight | Qt.AlignVCenter)
        return None

    def headerData(self, section, orientation, role=Qt.DisplayRole):
        if role == Qt.DisplayRole and orientation == Qt.Horizontal:
            return self.HEADERS[section]
        return None


def fill_table(table: QTableWidget, headers: List[str], rows: List[List[str]]) -> None:
    table.clear()
    table.setColumnCount(len(headers))
    table.setHorizontalHeaderLabels(headers)
    table.setRowCount(len(rows))
    for r, row in enumerate(rows):
        for c, value in enumerate(row):
            table.setItem(r, c, QTableWidgetItem(str(value)))
    table.resizeColumnsToContents()


def load_item_icons(urls: List[str], size: int) -> Dict[str, str]:
    """Download Steam economy icons (static CDN only, not inventory API)."""
    import requests  # type: ignore
    import urllib3  # type: ignore

    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
    out: Dict[str, str] = {}
    session = requests.Session()
    for icon in urls:
        if not icon:
            continue
        url = (
            f"https://community.fastly.steamstatic.com/economy/image/"
            f"{icon}/{size}fx{size}f"
        )
        try:
            resp = session.get(url, timeout=12, verify=False)
            if resp.status_code == 200 and "image" in resp.headers.get("content-type", ""):
                out[icon] = base64.b64encode(resp.content).decode("ascii")
        except Exception:
            continue
    return out


class IconDelegate(QStyledItemDelegate):
    """Draw Steam item icons centered in the first column."""

    def paint(self, painter, option, index) -> None:
        pix = index.data(Qt.DecorationRole)
        if isinstance(pix, QPixmap) and not pix.isNull():
            size = option.rect.size() - QSize(6, 6)
            scaled = pix.scaled(size, Qt.KeepAspectRatio, Qt.SmoothTransformation)
            x = option.rect.x() + (option.rect.width() - scaled.width()) // 2
            y = option.rect.y() + (option.rect.height() - scaled.height()) // 2
            painter.drawPixmap(x, y, scaled)
        else:
            super().paint(painter, option, index)


# ---------- mobile-style card grid ----------
WEAR_ZH = {
    "factory new": "崭新出厂", "minimal wear": "略有磨损",
    "field-tested": "久经沙场", "well-worn": "破损不堪",
    "battle-scarred": "战痕累累",
}
WEAR_ORDER = ["factory new", "minimal wear", "field-tested", "well-worn", "battle-scarred"]


def wear_info(name: str) -> tuple[str, int]:
    """Return (wear label, wear rank 0-4) parsed from market_hash_name."""
    low = name.lower()
    for idx, key in enumerate(WEAR_ORDER):
        if key in low:
            return WEAR_ZH[key], idx
    if "stattrak" in low:
        return "暗金", -1
    if "souvenir" in low:
        return "纪念品", -1
    return ("普通级", -1)


def display_name(name: str) -> str:
    """Shorten English market name for card display: keep weapon + skin."""
    if "|" in name:
        left, right = name.split("|", 1)
        right = right.split("(")[0].strip()
        return f"{left.strip()} | {right}"
    return name.split("(")[0].strip()


class CardItemModel(QAbstractListModel):
    """Flat list model for the icon-grid view."""

    def __init__(self, parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)
        self.items: List[InventoryItem] = []
        self.currency = 23
        self.icons: Dict[str, QPixmap] = {}

    def rowCount(self, parent=None) -> int:
        return len(self.items)

    def set_items(self, items: List[InventoryItem]) -> None:
        self.beginResetModel()
        self.items = list(items)
        self.endResetModel()

    def set_icons(self, icons: Dict[str, QPixmap]) -> None:
        self.icons = icons
        if self.items:
            self.dataChanged.emit(self.index(0), self.index(len(self.items) - 1))

    def data(self, index, role=Qt.DisplayRole):
        if not index.isValid() or not (0 <= index.row() < len(self.items)):
            return None
        item = self.items[index.row()]
        if role == InventoryModel.ITEM_ROLE:
            return item
        if role == Qt.DecorationRole:
            return self.icons.get(item.icon_url)
        if role == Qt.DisplayRole:
            return display_name(item.market_hash_name)
        return None


class CardDelegate(QStyledItemDelegate):
    """Modern inventory card: every dark surface gets a generous radius."""

    CARD_W, CARD_H = 246, 318

    def __init__(self, currency: int = 23, parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)
        self.currency = currency
        self._fallback = glyph_pixmap("image", 160, "#3E5C73")

    def sizeHint(self, option, index) -> QSize:
        return QSize(self.CARD_W, self.CARD_H)

    @staticmethod
    def _rounded(painter: QPainter, rect: QRect, radius: float) -> QPainterPath:
        path = QPainterPath()
        path.addRoundedRect(QRectF(rect), radius, radius)
        return path

    def paint(self, painter: QPainter, option, index) -> None:
        item = index.data(InventoryModel.ITEM_ROLE)
        painter.save()
        painter.setRenderHints(
            QPainter.Antialiasing | QPainter.SmoothPixmapTransform | QPainter.TextAntialiasing
        )
        rect = option.rect.adjusted(10, 8, -10, -8)
        selected = bool(option.state & QStyle.State_Selected)

        card_path = self._rounded(painter, rect, 22)
        card_grad = QLinearGradient(rect.topLeft(), rect.bottomRight())
        if selected:
            card_grad.setColorAt(0, QColor("#1E4A66"))
            card_grad.setColorAt(1, QColor("#123044"))
        else:
            card_grad.setColorAt(0, QColor("#182D42"))
            card_grad.setColorAt(1, QColor("#111F30"))
        painter.setPen(Qt.NoPen)
        painter.setBrush(card_grad)
        painter.drawPath(card_path)
        painter.setPen(QPen(QColor("#66C0F4" if selected else "#31536F"), 1))
        painter.drawPath(card_path)

        if not isinstance(item, InventoryItem):
            painter.restore()
            return

        img = QRect(rect.x() + 14, rect.y() + 52, rect.width() - 28, 128)
        img_path = self._rounded(painter, img, 18)
        img_grad = QLinearGradient(img.topLeft(), img.bottomRight())
        img_grad.setColorAt(0, QColor("#122637"))
        img_grad.setColorAt(1, QColor("#1A3A50"))
        painter.setPen(Qt.NoPen)
        painter.setBrush(img_grad)
        painter.drawPath(img_path)

        pix = index.data(Qt.DecorationRole)
        painter.save()
        painter.setClipPath(img_path)
        if isinstance(pix, QPixmap) and not pix.isNull():
            scaled = pix.scaled(img.size() - QSize(16, 16), Qt.KeepAspectRatio,
                                Qt.SmoothTransformation)
            x = img.x() + (img.width() - scaled.width()) // 2
            y = img.y() + (img.height() - scaled.height()) // 2
            painter.drawPixmap(x, y, scaled)
        elif not self._fallback.isNull():
            fallback = self._fallback.scaled(88, 88, Qt.KeepAspectRatio, Qt.SmoothTransformation)
            painter.setOpacity(0.32)
            painter.drawPixmap(img.center().x() - fallback.width() // 2,
                               img.center().y() - fallback.height() // 2, fallback)
        painter.restore()

        wear, rank = wear_info(item.market_hash_name)
        badge_colors = ["#3EC46D", "#8BC34A", "#E0B13A", "#F09A3C", "#EF5B5B"]
        badge_color = QColor(badge_colors[rank] if rank >= 0 else "#5D7B92")
        font = QFont("Segoe UI", 9, QFont.Bold)
        painter.setFont(font)
        fm = QFontMetrics(font)
        badge_w = fm.horizontalAdvance(wear) + 22
        badge_rect = QRect(rect.x() + 14, rect.y() + 14, badge_w, 26)
        painter.setPen(Qt.NoPen)
        painter.setBrush(badge_color)
        painter.drawPath(self._rounded(painter, badge_rect, 13))
        painter.setPen(QColor("#FFFFFF"))
        painter.drawText(badge_rect, Qt.AlignCenter, wear)

        bar_y = img.bottom() + 10
        track = QRect(img.x(), bar_y, img.width(), 6)
        painter.setPen(Qt.NoPen)
        painter.setBrush(QColor("#284257"))
        painter.drawPath(self._rounded(painter, track, 3))
        if rank >= 0:
            fill = QRect(img.x(), bar_y, max(10, int(img.width() * (rank + 1) / 5)), 6)
            painter.setBrush(badge_color)
            painter.drawPath(self._rounded(painter, fill, 3))
        if item.amount > 1:
            dup = QRect(img.x(), bar_y + 9,
                        max(12, int(img.width() * min(item.amount, 10) / 10)), 4)
            painter.setBrush(QColor("#E35D5D"))
            painter.drawPath(self._rounded(painter, dup, 2))

        font = QFont("Segoe UI", 8)
        painter.setFont(font)
        painter.setPen(QColor("#7A96AC"))
        painter.drawText(QRect(img.x(), bar_y + 15, img.width(), 16),
                         Qt.AlignLeft | Qt.AlignVCenter, str(item.item_id))

        font = QFont("Segoe UI", 10, QFont.Bold)
        painter.setFont(font)
        painter.setPen(QColor("#E8F3FB"))
        name_rect = QRect(img.x(), bar_y + 30, img.width(), 34)
        painter.drawText(name_rect, Qt.TextWordWrap | Qt.AlignTop,
                         display_name(item.market_hash_name))

        price_rect = QRect(rect.x() + 14, rect.bottom() - 38, rect.width() - 28, 28)
        font = QFont("Segoe UI", 14, QFont.Bold)
        painter.setFont(font)
        painter.setPen(QColor("#FFB454"))
        painter.drawText(price_rect, Qt.AlignLeft | Qt.AlignVCenter,
                         money(item.price_cents, self.currency))
        if item.amount > 1:
            font = QFont("Segoe UI", 9, QFont.Bold)
            painter.setFont(font)
            painter.setPen(QColor("#8FA8BD"))
            painter.drawText(price_rect, Qt.AlignRight | Qt.AlignVCenter, f"x{item.amount}")
        painter.restore()


class SellCardDelegate(QStyledItemDelegate):
    """Compact selectable card for the batch-sell grid.

    Click anywhere on the card to toggle selection, or click the price chip to
    edit the unit price in place.  Signals notify the window of both actions.
    """

    CARD_W, CARD_H = 186, 196
    toggled = Signal(str)
    priceClicked = Signal(str, int)

    def __init__(self, checked: set, prices: Dict[str, int], currency: int,
                 parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)

        self.checked = checked
        self.prices = prices
        self.currency = currency
        self._fallback = glyph_pixmap("image", 160, "#3E5C73")

    def sizeHint(self, option, index) -> QSize:
        return QSize(self.CARD_W, self.CARD_H)

    @staticmethod
    def _rounded(rect: QRect, radius: float) -> QPainterPath:
        path = QPainterPath()
        path.addRoundedRect(QRectF(rect), radius, radius)
        return path

    def _price_rect(self, rect: QRect) -> QRect:
        return QRect(rect.x() + 12, rect.bottom() - 38, rect.width() - 24, 28)

    def paint(self, painter: QPainter, option, index) -> None:
        item = index.data(InventoryModel.ITEM_ROLE)
        if not isinstance(item, InventoryItem):
            return
        painter.save()
        painter.setRenderHints(
            QPainter.Antialiasing | QPainter.SmoothPixmapTransform | QPainter.TextAntialiasing
        )
        rect = option.rect.adjusted(6, 6, -6, -6)
        is_checked = item.item_id in self.checked

        card_path = self._rounded(rect, 16)
        grad = QLinearGradient(rect.topLeft(), rect.bottomRight())
        if is_checked:
            grad.setColorAt(0, QColor("#1C4A66"))
            grad.setColorAt(1, QColor("#123347"))
        else:
            grad.setColorAt(0, QColor("#172B3F"))
            grad.setColorAt(1, QColor("#101E2E"))
        painter.setPen(Qt.NoPen)
        painter.setBrush(grad)
        painter.drawPath(card_path)
        painter.setPen(QPen(QColor("#66C0F4" if is_checked else "#2E4E68"), 1 if is_checked else 1))
        painter.drawPath(card_path)

        # Check badge (top-left)
        check = QRect(rect.x() + 10, rect.y() + 10, 22, 22)
        if is_checked:
            painter.setBrush(QColor("#1A9FFF"))
            painter.setPen(QPen(QColor("#8FD6FF"), 1))
            painter.drawPath(self._rounded(check, 11))
            painter.setPen(QPen(QColor("#061523"), 2.4, Qt.SolidLine, Qt.RoundCap))
            painter.drawLine(check.center().x() - 5, check.center().y(),
                             check.center().x() - 1, check.center().y() + 4)
            painter.drawLine(check.center().x() - 1, check.center().y() + 4,
                             check.center().x() + 6, check.center().y() - 4)
        else:
            painter.setBrush(QColor(12, 26, 40, 230))
            painter.setPen(QPen(QColor("#52738E"), 1))
            painter.drawPath(self._rounded(check, 11))

        # Wear badge
        wear, rank = wear_info(item.market_hash_name)
        colors = ["#3EC46D", "#8BC34A", "#E0B13A", "#F09A3C", "#EF5B5B"]
        badge_color = QColor(colors[rank] if rank >= 0 else "#5D7B92")
        font = QFont("Segoe UI", 8, QFont.Bold)
        painter.setFont(font)
        fm = QFontMetrics(font)
        bw = fm.horizontalAdvance(wear) + 16
        badge = QRect(check.right() + 8, rect.y() + 10, bw, 22)
        painter.setPen(Qt.NoPen)
        painter.setBrush(badge_color)
        painter.drawPath(self._rounded(badge, 11))
        painter.setPen(QColor("#FFFFFF"))
        painter.drawText(badge, Qt.AlignCenter, wear)

        # Quantity (top-right, plain text)
        if item.amount > 1:
            qty = QRect(rect.right() - 52, rect.y() + 9, 46, 22)
            font_q = QFont("Segoe UI", 9, QFont.Bold)
            painter.setFont(font_q)
            painter.setPen(QColor("#C9A46A"))
            painter.drawText(qty, Qt.AlignRight | Qt.AlignVCenter, f"x{item.amount}")

        # Artwork
        img = QRect(rect.x() + 12, rect.y() + 40, rect.width() - 24, 74)
        img_path = self._rounded(img, 14)
        painter.setPen(Qt.NoPen)
        painter.setBrush(QColor("#12283A"))
        painter.drawPath(img_path)
        pix = index.data(Qt.DecorationRole)
        painter.save()
        painter.setClipPath(img_path)
        if isinstance(pix, QPixmap) and not pix.isNull():
            scaled = pix.scaled(img.size() - QSize(12, 12), Qt.KeepAspectRatio,
                                Qt.SmoothTransformation)
            painter.drawPixmap(img.x() + (img.width() - scaled.width()) // 2,
                               img.y() + (img.height() - scaled.height()) // 2, scaled)
        elif not self._fallback.isNull():
            fallback = self._fallback.scaled(52, 52, Qt.KeepAspectRatio, Qt.SmoothTransformation)
            painter.setOpacity(0.3)
            painter.drawPixmap(img.center().x() - fallback.width() // 2,
                               img.center().y() - fallback.height() // 2, fallback)
        painter.restore()

        # Name (single line, elided to avoid clashing with the price row)
        font = QFont("Segoe UI", 9, QFont.Bold)
        painter.setFont(font)
        painter.setPen(QColor("#E4F1FB"))
        name_rect = QRect(img.x(), img.bottom() + 6, img.width(), 24)
        name_text = QFontMetrics(font).elidedText(
            display_name(item.market_hash_name), Qt.ElideRight, name_rect.width())
        painter.drawText(name_rect, Qt.AlignLeft | Qt.AlignVCenter, name_text)

        # Price (click to edit) — plain text with a thin baseline hint
        price_rect = self._price_rect(rect)
        price = self.prices.get(item.item_id,
                                item.price_cents or (self.parent().default_price_spin.value()
                                                     if hasattr(self.parent(), "default_price_spin") else 100))
        painter.setPen(QPen(QColor("#3A5A72"), 1))
        painter.drawLine(price_rect.topLeft(), price_rect.topRight())
        font.setPointSize(12)
        font.setBold(True)
        painter.setFont(font)
        painter.setPen(QColor("#FFB454"))
        painter.drawText(price_rect, Qt.AlignLeft | Qt.AlignVCenter,
                         money(price * item.amount, self.currency))
        font.setPointSize(8)
        font.setBold(False)
        painter.setFont(font)
        painter.setPen(QColor("#7F9BB2"))
        unit_symbol = CURRENCY_SYMBOL.get(self.currency, "")
        painter.drawText(price_rect, Qt.AlignRight | Qt.AlignVCenter,
                         f"{unit_symbol}{price}")
        painter.restore()

    def editorEvent(self, event, model, option, index):
        if event.type() == QEvent.MouseButtonPress and isinstance(event, QMouseEvent):
            if event.button() != Qt.LeftButton:
                return False
            item = index.data(InventoryModel.ITEM_ROLE)
            if not isinstance(item, InventoryItem):
                return False
            pos = event.position().toPoint()
            rect = option.rect.adjusted(6, 6, -6, -6)
            if self._price_rect(rect).contains(pos):
                self.priceClicked.emit(item.item_id, item.price_cents or 100)
                return True
            self.toggled.emit(item.item_id)
            return True
        return super().editorEvent(event, model, option, index)


# ---------- main window ----------
class MainWindow(QMainWindow):
    def __init__(self) -> None:
        super().__init__()
        self.setWindowTitle("Steam Inventory Manager")
        self.resize(1280, 820)
        self.setStyleSheet(DARK_QSS)
        self.config = Config.load(str(config_path()))
        self.snapshot = InventorySnapshot()
        self.filtered: List[InventoryItem] = []
        self._filter_applied = False
        self._worker: Optional[Worker] = None
        self._icon_worker: Optional[Worker] = None
        self._icons: Dict[str, QPixmap] = {}
        self._client: Optional[SteamClient] = None
        self._login_bridge: Any = None
        self._sell_items: List[InventoryItem] = []
        self._sell_checked: set[str] = set()
        self._sell_prices: Dict[str, int] = {}
        # item_ids whose unit price was edited by the user. Auto-refresh
        # (default price / market floor) must never clobber these values.
        self._sell_manual_prices: set[str] = set()
        self._sell_updating = False

        self._build_ui()
        self._load_settings()
        self.log("就绪。点击「抓取实时库存」即可读取浏览器中已登录 Steam 账号的库存。")

    # ---------- UI ----------
    def _build_ui(self) -> None:
        self.setWindowIcon(QIcon(str(resource_path("steam_app.ico"))))
        central = QWidget()
        central.setObjectName("centralwidget")
        self.setCentralWidget(central)
        root = QVBoxLayout(central)
        root.setContentsMargins(0, 0, 0, 0)
        root.setSpacing(0)
        root.addWidget(self._top_bar())

        body = QHBoxLayout()
        body.setContentsMargins(0, 0, 0, 0)
        body.setSpacing(0)
        body.addWidget(self._sidebar(), 0)

        shell = QFrame()
        shell.setObjectName("contentShell")
        shell_layout = QVBoxLayout(shell)
        shell_layout.setContentsMargins(18, 16, 18, 16)
        shell_layout.setSpacing(0)
        self.stack = QStackedWidget()
        self.stack.addWidget(self._inventory_tab())
        self.stack.addWidget(self._stats_tab())
        self.stack.addWidget(self._sell_tab())
        self.stack.addWidget(self._profile_tab())
        self.stack.addWidget(self._settings_tab())
        shell_layout.addWidget(self.stack)
        body.addWidget(shell, 1)
        root.addLayout(body, 1)
        self.statusBar().setFixedHeight(26)
        self._apply_unified_icons()

    def _top_bar(self) -> QFrame:
        bar = QFrame()
        bar.setObjectName("topBar")
        bar.setFixedHeight(76)
        row = QHBoxLayout(bar)
        row.setContentsMargins(20, 10, 20, 10)
        row.setSpacing(16)

        brand = QLabel()
        brand_pix = resource_pixmap("steam_brand.png")
        if not brand_pix.isNull():
            brand.setPixmap(brand_pix.scaled(196, 49, Qt.KeepAspectRatio,
                                             Qt.SmoothTransformation))
        brand.setFixedSize(198, 52)
        row.addWidget(brand)

        divider = QFrame()
        divider.setFrameShape(QFrame.VLine)
        divider.setStyleSheet("color: #244661;")
        row.addWidget(divider)

        self.status_chip = QLabel("浏览器会话 · 未检测")
        self.status_chip.setObjectName("statusPill")
        self.status_chip.setMinimumWidth(180)
        row.addWidget(self.status_chip)
        row.addStretch(1)

        hint = QLabel("Edge 后台通道")
        hint.setObjectName("muted")
        row.addWidget(hint)

        self.fetch_button = QPushButton("抓取实时库存")
        self.fetch_button.setObjectName("primaryButton")
        self.fetch_button.clicked.connect(self.fetch_live)
        row.addWidget(self.fetch_button)
        return bar

    def _sidebar(self) -> QFrame:
        side = QFrame()
        side.setObjectName("sidebar")
        side.setFixedWidth(218)
        layout = QVBoxLayout(side)
        layout.setContentsMargins(14, 20, 14, 16)
        layout.setSpacing(8)

        section = QLabel("工作区")
        section.setObjectName("sectionTitle")
        layout.addWidget(section)

        self.nav_buttons: List[QPushButton] = []
        group = QButtonGroup(self)
        group.setExclusive(True)
        pages = [
            ("库存总览", "grid"),
            ("统计估值", "chart"),
            ("批量出售", "tag"),
            ("个人中心", "user"),
            ("Steam 登录", "login"),
        ]
        for index, (text, glyph) in enumerate(pages):
            btn = QPushButton(text)
            btn.setObjectName("navButton")
            btn.setIcon(glyph_icon(glyph, 40))
            btn.setIconSize(QSize(19, 19))
            btn.setCheckable(True)
            btn.setChecked(index == 0)
            btn.clicked.connect(lambda _checked=False, i=index: self._switch_page(i))
            group.addButton(btn, index)
            self.nav_buttons.append(btn)
            layout.addWidget(btn)
        layout.addStretch(1)

        about_btn = QPushButton("关于")
        about_btn.setObjectName("ghostButton")
        about_btn.clicked.connect(self._about)
        layout.addWidget(about_btn)
        version = QLabel("v1.0 · 浏览器通道")
        version.setObjectName("muted")
        version.setAlignment(Qt.AlignCenter)
        layout.addWidget(version)
        return side

    def _page_header(self, title: str, subtitle: str, badge: str = "实时浏览器通道") -> QFrame:
        frame = QFrame()
        frame.setObjectName("pageHeader")
        row = QHBoxLayout(frame)
        row.setContentsMargins(2, 0, 2, 14)
        row.setSpacing(12)
        texts = QVBoxLayout()
        texts.setSpacing(3)
        title_label = QLabel(title)
        title_label.setObjectName("pageTitle")
        sub_label = QLabel(subtitle)
        sub_label.setObjectName("pageSubtitle")
        texts.addWidget(title_label)
        texts.addWidget(sub_label)
        row.addLayout(texts)
        row.addStretch(1)
        badge_label = QLabel(badge)
        badge_label.setObjectName("badge")
        row.addWidget(badge_label, 0, Qt.AlignVCenter)
        return frame

    def _apply_unified_icons(self) -> None:
        """Keep action buttons text-only; only the sidebar uses geometric glyphs."""
        for btn in self.findChildren(QPushButton):
            if btn.objectName() != "navButton":
                btn.setIcon(QIcon())

    def _switch_page(self, index: int) -> None:
        self.stack.setCurrentIndex(index)
        for i, btn in enumerate(self.nav_buttons):
            btn.setChecked(i == index)

    def log(self, msg: str) -> None:
        self.statusBar().showMessage(msg, 7000)
        if hasattr(self, "status_chip"):
            short = msg if len(msg) <= 38 else msg[:37] + "…"
            self.status_chip.setText(short)

    def _set_status(self, text: str, ok: bool = False) -> None:
        if hasattr(self, "status_chip"):
            self.status_chip.setObjectName("statusPillOk" if ok else "statusPill")
            self.status_chip.setText(text if len(text) <= 38 else text[:37] + "…")
            self.status_chip.style().unpolish(self.status_chip)
            self.status_chip.style().polish(self.status_chip)
        if hasattr(self, "login_status"):
            self.login_status.setText(text)

    def _sync_currency_ui(self) -> None:
        """Keep every price view on the wallet currency detected at login."""
        code = self.config.currency
        for name in ("card_model", "sell_card_model"):
            model = getattr(self, name, None)
            if model is not None:
                model.currency = code
        for name in ("card_delegate", "sell_delegate"):
            delegate = getattr(self, name, None)
            if delegate is not None:
                delegate.currency = code
        symbol = CURRENCY_SYMBOL.get(code, "")
        label = getattr(self, "default_price_label", None)
        if label is not None:
            label.setText(f"默认单价({symbol}最小单位)")
        for spin, word in (("min_price", "最低"), ("max_price", "最高")):
            box = getattr(self, spin, None)
            if box is not None:
                box.setPrefix(f"{word}{symbol}")

    def _busy(self, busy: bool, text: str = "") -> None:
        for btn in self.findChildren(QPushButton):
            btn.setEnabled(not busy)
        message = text or ("处理中..." if busy else "就绪")
        self.statusBar().showMessage(message)

    def _run(self, fn: Callable[..., Any], on_done: Callable[[Any], None], *args: Any) -> None:
        # Guard against rapid double-clicks: a second Worker would replace the
        # first while it is still running, and destroying a live QThread at
        # shutdown can crash the process. One task at a time.
        if self._worker is not None and self._worker.isRunning():
            return
        self._busy(True)
        worker = Worker(fn, *args)
        self._worker = worker

        def done(result: Any) -> None:
            try:
                on_done(result)
            finally:
                self._busy(False)

        worker.succeeded.connect(done)

        def failed(err: str) -> None:
            self.log(f"错误: {err}")
            if hasattr(self, "report_view"):
                self.report_view.setPlainText(f"执行失败：{err}")
            self._busy(False)

        worker.failed.connect(failed)
        worker.start()

    def closeEvent(self, event: Any) -> None:
        # Let any in-flight worker finish before Qt destroys it; destroying a
        # running QThread during shutdown is a hard crash on Windows.
        for worker in (self._worker, self._icon_worker):
            if worker is not None and worker.isRunning():
                worker.requestInterruption()
                worker.wait(3000)
        if self._login_bridge is not None:
            self._login_bridge.close()
            self._login_bridge = None
        if self._client is not None:
            self._client.close()
            self._client = None
        super().closeEvent(event)

    # ---------- inventory tab ----------
    def _inventory_tab(self) -> QWidget:
        widget = QWidget()
        layout = QVBoxLayout(widget)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(12)
        layout.addWidget(self._page_header(
            "库存总览", "实时读取浏览器中的 Steam 库存，支持筛选、搜索与卡片浏览"
        ))

        # Game category tabs — mirrors Steam's own inventory top strip.
        self.game_tabs = QFrame()
        self.game_tabs.setObjectName("gameTabs")
        self.game_tabs_layout = QHBoxLayout(self.game_tabs)
        self.game_tabs_layout.setContentsMargins(4, 4, 4, 4)
        self.game_tabs_layout.setSpacing(6)
        self.game_tab_buttons: List[QPushButton] = []
        self.active_game: Optional[str] = None
        layout.addWidget(self.game_tabs)

        filter_panel = QFrame()
        filter_panel.setObjectName("panel")
        filter_layout = QVBoxLayout(filter_panel)
        filter_layout.setContentsMargins(16, 14, 16, 14)
        filter_layout.setSpacing(10)
        filter_title = QLabel("筛选条件")
        filter_title.setObjectName("sectionTitle")
        filter_layout.addWidget(filter_title)
        fl = QHBoxLayout()
        fl.setSpacing(10)
        self.name_edit = QLineEdit()
        self.name_edit.setPlaceholderText("搜索物品名称...")
        self.name_edit.returnPressed.connect(self.apply_filter)
        self.game_combo = QComboBox()
        self.game_combo.addItem("全部游戏")
        self.rarity_combo = QComboBox()
        self.rarity_combo.addItem("全部稀有度")
        self.sellable_check = QCheckBox("仅可出售")
        self.min_price = QSpinBox()
        self.min_price.setRange(0, 100000000)
        self.max_price = QSpinBox()
        self.max_price.setRange(0, 100000000)
        self.max_price.setValue(100000000)
        self.game_combo.hide()  # replaced by the game category tabs above
        fl.addWidget(QLabel("名称"))
        fl.addWidget(self.name_edit, 2)
        fl.addWidget(QLabel("稀有度"))
        fl.addWidget(self.rarity_combo, 1)
        fl.addWidget(self.sellable_check)
        fl.addWidget(self.min_price)
        fl.addWidget(self.max_price)
        btn = QPushButton("筛选")
        btn.clicked.connect(self.apply_filter)
        fl.addWidget(btn)
        filter_layout.addLayout(fl)
        layout.addWidget(filter_panel)

        view_bar = QHBoxLayout()
        view_bar.setSpacing(8)
        view_label = QLabel("展示方式")
        view_label.setObjectName("muted")
        view_bar.addWidget(view_label)
        self.card_radio = QPushButton("卡片网格")
        self.table_radio = QPushButton("详细表格")
        self.card_radio.setObjectName("segmentButton")
        self.table_radio.setObjectName("segmentButton")
        self.card_radio.setCheckable(True)
        self.table_radio.setCheckable(True)
        self.card_radio.setChecked(True)
        self.card_radio.clicked.connect(lambda: self._switch_view("card"))
        self.table_radio.clicked.connect(lambda: self._switch_view("table"))
        view_bar.addWidget(self.card_radio)
        view_bar.addWidget(self.table_radio)
        view_bar.addStretch()
        self.count_label = QLabel("0 个堆叠")
        self.count_label.setObjectName("badge")
        view_bar.addWidget(self.count_label)
        layout.addLayout(view_bar)

        self.model = InventoryModel(self.config.currency)
        self.table = QTableView()
        self.table.setModel(self.model)
        self.table.setItemDelegateForColumn(0, IconDelegate(self.table))
        self.table.setColumnWidth(0, 62)
        self.table.verticalHeader().setDefaultSectionSize(56)
        self.table.setAlternatingRowColors(True)
        self.table.setSelectionBehavior(QAbstractItemView.SelectRows)
        self.table.setSortingEnabled(True)
        self.table.horizontalHeader().setSectionResizeMode(QHeaderView.Interactive)
        self.table.horizontalHeader().setStretchLastSection(True)
        self.table.doubleClicked.connect(self._show_item_detail)

        self.card_model = CardItemModel(self)
        self.card_model.currency = self.config.currency
        self.card_view = QListView()
        self.card_view.setModel(self.card_model)
        self.card_delegate = CardDelegate(self.config.currency, self.card_view)
        self.card_view.setItemDelegate(self.card_delegate)
        self.card_view.setViewMode(QListView.IconMode)
        self.card_view.setFlow(QListView.LeftToRight)
        self.card_view.setWrapping(True)
        self.card_view.setResizeMode(QListView.Adjust)
        self.card_view.setMovement(QListView.Static)
        self.card_view.setGridSize(QSize(266, 334))
        self.card_view.setSpacing(4)
        self.card_view.setSelectionMode(QAbstractItemView.SingleSelection)
        self.card_view.doubleClicked.connect(self._show_item_detail)

        self.view_stack = QStackedWidget()
        self.view_stack.addWidget(self.card_view)
        self.view_stack.addWidget(self.table)
        layout.addWidget(self.view_stack, 1)

        self.empty_state = QFrame()
        self.empty_state.setObjectName("panel")
        empty_layout = QVBoxLayout(self.empty_state)
        empty_layout.setAlignment(Qt.AlignCenter)
        empty_layout.setSpacing(12)
        empty_icon = QLabel()
        mark = glyph_pixmap("grid", 96, "#4A6C86")
        if not mark.isNull():
            empty_icon.setPixmap(mark.scaled(72, 72, Qt.KeepAspectRatio, Qt.SmoothTransformation))
        empty_icon.setAlignment(Qt.AlignCenter)
        empty_title = QLabel("还没有库存数据")
        empty_title.setObjectName("emptyTitle")
        empty_hint = QLabel("点击右上角「抓取实时库存」，读取浏览器中已登录的 Steam 账号")
        empty_hint.setObjectName("emptyHint")
        empty_layout.addWidget(empty_icon)
        empty_layout.addWidget(empty_title)
        empty_layout.addWidget(empty_hint)
        layout.addWidget(self.empty_state, 1)
        self.empty_state.setVisible(True)
        self.view_stack.setVisible(False)

        action_row = QHBoxLayout()
        action_row.setSpacing(8)
        for text, slot in [
            ("补全价格", self.fill_prices),
            ("查看重复 / 堆叠", self.show_duplicates),
            ("导出 CSV", self.export_csv),
        ]:
            b = QPushButton(text)
            b.setObjectName("ghostButton")
            b.clicked.connect(slot)
            action_row.addWidget(b)
        action_row.addStretch()
        return widget

    def _switch_view(self, mode: str) -> None:
        card = mode == "card"
        self.card_radio.setChecked(card)
        self.table_radio.setChecked(not card)
        self.view_stack.setCurrentIndex(0 if card else 1)

    def _show_item_detail(self, index) -> None:
        row = index.row()
        if 0 <= row < len(self.filtered):
            item = self.filtered[row]
            QMessageBox.information(
                self, "物品详情",
                f"名称: {item.market_hash_name}\nAppID: {item.appid}\n"
                f"稀有度: {item.rarity or '-'}\n类型: {item.item_type or '-'}\n"
                f"数量: {item.amount}\n价格: {money(item.price_cents, self.config.currency)}\n"
                f"可出售: {'是' if item.is_sellable else '否'}\nID: {item.item_id}",
            )

    def _rebuild_game_tabs(self) -> None:
        """Build one text-only category tab per game, with its item count."""
        for btn in self.game_tab_buttons:
            self.game_tabs_layout.removeWidget(btn)
            btn.deleteLater()
        self.game_tab_buttons.clear()

        # Count stacked units per game; keep a stable, value-descending order.
        counts: Dict[str, int] = {}
        for item in self.snapshot.items:
            if item.game:
                counts[item.game] = counts.get(item.game, 0) + item.units
        ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
        total = sum(i.units for i in self.snapshot.items)

        entries = [("全部游戏", total)] + list(ordered)
        for idx, (name, count) in enumerate(entries):
            btn = QPushButton(f"{name}  ({count})")
            btn.setObjectName("gameTab")
            btn.setCheckable(True)
            value = None if idx == 0 else name
            btn.setProperty("gameValue", value)
            btn.setChecked(value == self.active_game)
            btn.clicked.connect(lambda _c=False, v=value: self._on_game_tab(v))
            self.game_tabs_layout.addWidget(btn)
            self.game_tab_buttons.append(btn)
        self.game_tabs_layout.addStretch(1)
        self.game_tabs.setVisible(bool(ordered))

    def _on_game_tab(self, value: Optional[str]) -> None:
        self.active_game = value
        for btn in self.game_tab_buttons:
            btn.setChecked(btn.property("gameValue") == value)
        self.apply_filter()

    def set_snapshot(self, snapshot: InventorySnapshot) -> None:
        self.snapshot = snapshot
        # A fresh inventory invalidates selections and per-item price overrides
        # keyed by the old assetids. Drop stale ids so a re-fetch cannot list
        # items the user never picked or reuse a price for a different item.
        live_ids = {i.item_id for i in snapshot.items}
        self._sell_checked.intersection_update(live_ids)
        self._sell_manual_prices.intersection_update(live_ids)
        self._sell_prices = {k: v for k, v in self._sell_prices.items() if k in live_ids}
        self.active_game = None
        self._rebuild_game_tabs()
        games = sorted({i.game for i in snapshot.items if i.game})
        rarities = sorted({i.rarity for i in snapshot.items if i.rarity})
        for combo, values in ((self.game_combo, games), (self.rarity_combo, rarities)):
            current = combo.currentText()
            combo.clear()
            combo.addItem("全部" + ("游戏" if combo is self.game_combo else "稀有度"))
            combo.addItems(values)
            idx = combo.findText(current)
            combo.setCurrentIndex(idx if idx >= 0 else 0)
        self.apply_filter()
        self._refresh_stats()
        self.log(f"已载入 {len(snapshot.items)} 个堆叠 / {snapshot.steamid or '浏览器会话'}")
        self._load_icons_async(snapshot.items)

    def _load_icons_async(self, items: List[InventoryItem]) -> None:
        """Load item thumbnails in the background, then paint them in the table."""
        if self._icon_worker is not None and self._icon_worker.isRunning():
            return
        urls = sorted({i.icon_url for i in items if getattr(i, "icon_url", "")})
        missing = [u for u in urls if u not in self._icons]
        if not missing:
            self.model.set_icons(self._icons)
            self.card_model.set_icons(self._icons)
            if hasattr(self, "sell_card_model"):
                self.sell_card_model.set_icons(self._icons)
                self.sell_view.viewport().update()
            return

        size = int(getattr(self.config, "icon_size", 96))
        worker = Worker(load_item_icons, missing, size)
        self._icon_worker = worker

        def done(data: Dict[str, str]) -> None:
            for icon, encoded in data.items():
                pixmap = QPixmap()
                pixmap.loadFromData(QByteArray.fromBase64(encoded.encode("ascii")))
                if not pixmap.isNull():
                    self._icons[icon] = pixmap
            self.model.set_icons(self._icons)
            self.card_model.set_icons(self._icons)
            if hasattr(self, "sell_card_model"):
                self.sell_card_model.set_icons(self._icons)
                self.sell_view.viewport().update()
            self.log(f"已加载 {len(data)} 个物品图标")

        worker.succeeded.connect(done)
        worker.failed.connect(lambda err: self.log(f"图标加载失败: {err}"))
        worker.start()

    def apply_filter(self) -> None:
        self._sync_currency_ui()
        game = getattr(self, "active_game", None)
        rarity = None if self.rarity_combo.currentIndex() == 0 else self.rarity_combo.currentText()
        self.filtered = filter_items(
            self.snapshot.items,
            game=game,
            rarity=rarity,
            name_contains=self.name_edit.text().strip() or None,
            sellable_only=self.sellable_check.isChecked(),
            min_price_cents=self.min_price.value() or None,
            max_price_cents=(
                None if self.max_price.value() >= 100000000 else self.max_price.value()
            ),
        )
        self._filter_applied = True
        self.model.set_items(self.filtered)
        self.card_model.set_items(self.filtered)
        shown_units = sum(i.units for i in self.filtered)
        total_units = sum(i.units for i in self.snapshot.items)
        self.count_label.setText(
            f"{len(self.filtered)} / {len(self.snapshot.items)} 项 · {shown_units} 件"
        )
        has_items = bool(self.filtered)
        self.empty_state.setVisible(not has_items)
        self.view_stack.setVisible(has_items)
        self.refresh_sell_list()

    def fill_prices(self) -> None:
        """Fetch current market prices for all items via the browser bridge."""
        items = list(self.snapshot.items)
        if not items:
            QMessageBox.information(self, "补全价格", "请先抓取库存。")
            return

        def work() -> Dict[str, int]:
            client = self._client or SteamClient(self.config)
            if self._client is None:
                self._client = client
            out: Dict[str, int] = {}
            seen = set()
            for item in items:
                key = f"{item.appid}|{item.market_hash_name}"
                if key in seen or not item.market_hash_name:
                    continue
                seen.add(key)
                price = client.fetch_price(item.market_hash_name, item.appid)
                if price:
                    out[key] = price
                time.sleep(0.35)
            return out

        def done(prices: Dict[str, int]) -> None:
            for item in self.snapshot.items:
                key = f"{item.appid}|{item.market_hash_name}"
                if key in prices:
                    item.price_cents = prices[key]
            self.apply_filter()
            self._refresh_stats()
            self.log(f"已补全 {len(prices)} 个市场价格")

        self._run(work, done)

    def fill_sell_prices(self) -> None:
        """Extract the real market floor price for every sellable item.

        Prices are fetched in the wallet currency detected from the logged-in
        session, and written both to the item and to the live sell-plan price
        map, so one-click sell uses the real floor price by default.
        """
        if self._sell_items:
            items = list(self._sell_items)
        else:
            source = (
                self.filtered if getattr(self, "_filter_applied", False)
                else self.snapshot.items
            )
            items = [i for i in source if i.is_sellable]
        if not items:
            QMessageBox.information(self, "提取底价", "请先抓取库存或勾选可售物品。")
            return

        def work() -> Dict[str, int]:
            client = self._client or SteamClient(self.config)
            if self._client is None:
                self._client = client
            client.detect_wallet_currency()
            out: Dict[str, int] = {}
            seen = set()
            for item in items:
                key = f"{item.appid}|{item.market_hash_name}"
                if key in seen or not item.market_hash_name:
                    continue
                seen.add(key)
                price = client.fetch_price(item.market_hash_name, item.appid)
                if price:
                    out[key] = price
                time.sleep(0.3)
            return out

        def done(prices: Dict[str, int]) -> None:
            for item in self.snapshot.items:
                key = f"{item.appid}|{item.market_hash_name}"
                if key in prices:
                    item.price_cents = prices[key]
            # refresh_sell_list() recomputes auto prices from item.price_cents,
            # but leaves any price the user edited by hand untouched.
            self.refresh_sell_list()
            self.apply_filter()
            sym = CURRENCY_SYMBOL.get(self.config.currency, "")
            self.log(f"已按钱包货币({sym})提取 {len(prices)} 件物品的市场底价")

        self._run(work, done)

    def show_duplicates(self) -> None:
        dups = duplicates(self.filtered or self.snapshot.items)
        if not dups:
            QMessageBox.information(self, "重复物品", "未发现重复/堆叠物品。")
            return
        rows = [
            [d["market_hash_name"], str(d["copies"]), str(d["sellable_copies"]),
             money(d["price_cents"], self.config.currency) if d["price_cents"] else "-"]
            for d in dups
        ]
        dialog = QWidget()
        dialog.setWindowTitle("重复 / 堆叠物品")
        layout = QVBoxLayout(dialog)
        table = QTableWidget()
        fill_table(table, ["名称", "总数", "可出售", "单价"], rows)
        layout.addWidget(table)
        dialog.resize(720, 480)
        dialog.show()
        self._dup_window = dialog

    # ---------- stats tab ----------
    def _stats_tab(self) -> QWidget:
        widget = QWidget()
        layout = QVBoxLayout(widget)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(14)
        layout.addWidget(self._page_header(
            "统计估值", "直观查看库存规模、可出售数量、游戏分布与高价值物品"
        ))

        self.stats_labels: Dict[str, QLabel] = {}
        grid = QHBoxLayout()
        grid.setSpacing(14)
        for key, title, accent in [
            ("total_value_cents", "总估值", True),
            ("total_units", "物品总数", False),
            ("sellable_units", "可出售数量", False),
            ("priced_stacks", "已估价堆叠", False),
        ]:
            card = QFrame()
            card.setObjectName("kpiCard")
            v = QVBoxLayout(card)
            v.setContentsMargins(18, 16, 18, 16)
            v.setSpacing(6)
            t = QLabel(title)
            t.setObjectName("kpiTitle")
            label = QLabel("-")
            label.setObjectName("kpiValue")
            if accent:
                label.setObjectName("kpiAccent")
            v.addWidget(t)
            v.addWidget(label)
            self.stats_labels[key] = label
            grid.addWidget(card, 1)
        layout.addLayout(grid)

        charts_row = QHBoxLayout()
        charts_row.setSpacing(14)
        self.game_donut = DonutChart("游戏分布")
        self.top_bar = BarChart("高价值物品 Top 10")
        charts_row.addWidget(self.game_donut, 4)
        charts_row.addWidget(self.top_bar, 6)
        layout.addLayout(charts_row, 3)

        detail = QHBoxLayout()
        detail.setSpacing(14)
        for title, table in (("按游戏", self._stats_table()), ("按稀有度", self._stats_table())):
            panel = QFrame()
            panel.setObjectName("panel")
            panel_layout = QVBoxLayout(panel)
            panel_layout.setContentsMargins(14, 12, 14, 12)
            panel_layout.setSpacing(10)
            title_label = QLabel(title)
            title_label.setObjectName("sectionTitle")
            panel_layout.addWidget(title_label)
            panel_layout.addWidget(table)
            if title == "按游戏":
                self.game_table = table
            else:
                self.rarity_table = table
            detail.addWidget(panel, 1)
        layout.addLayout(detail, 2)
        return widget

    def _stats_table(self) -> QTableWidget:
        table = QTableWidget()
        table.verticalHeader().setVisible(False)
        table.horizontalHeader().setSectionResizeMode(QHeaderView.Stretch)
        return table

    def _refresh_stats(self) -> None:
        stats = statistics(self.snapshot.items)
        self.stats_labels["total_value_cents"].setText(
            money(stats["total_value_cents"], self.config.currency)
        )
        self.stats_labels["total_units"].setText(str(stats["total_units"]))
        self.stats_labels["sellable_units"].setText(str(stats["sellable_units"]))
        self.stats_labels["priced_stacks"].setText(str(stats["priced_stacks"]))

        games = stats["by_game"]
        self.game_donut.set_data([(k, float(v)) for k, v in games.items()])
        top = top_items(self.snapshot.items, 10)
        self.top_bar.set_data([
            (i.market_hash_name, float((i.price_cents or 0) * i.amount),
             money((i.price_cents or 0) * i.amount, self.config.currency))
            for i in top
        ])

        fill_table(self.game_table, ["游戏", "数量"],
                   [[k, str(v)] for k, v in games.items()])
        fill_table(self.rarity_table, ["稀有度", "数量"],
                   [[k, str(v)] for k, v in stats["by_rarity"].items()])

    # ---------- sell tab (select + one click) ----------
    def _sell_tab(self) -> QWidget:
        widget = QWidget()
        layout = QVBoxLayout(widget)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(14)
        layout.addWidget(self._page_header(
            "批量出售", "勾选物品、确认单价，一次完成上架；真实出售前会再次确认"
        ))

        note = QFrame()
        note.setObjectName("noteCard")
        note_layout = QHBoxLayout(note)
        note_layout.setContentsMargins(16, 12, 16, 12)
        tip = QLabel(
            "点击卡片勾选要出售的物品；点击卡片右下角的价格即可修改单价。"
            "单价填的是买家看到的挂牌价（含 Steam 手续费），按钱包货币最小单位填写；"
            "「预计到手」已扣除 Steam 交易费与发行商手续费。低于 Steam 最低挂牌价的物品会被跳过，"
            "没有市场价的物品使用默认单价。"
        )
        tip.setWordWrap(True)
        note_layout.addWidget(tip, 1)
        self.sell_summary = QLabel("已选 0 件 · 预计 ¥0.00")
        self.sell_summary.setObjectName("badge")
        note_layout.addWidget(self.sell_summary)
        layout.addWidget(note)

        self.sell_card_model = CardItemModel(self)
        self.sell_card_model.currency = self.config.currency
        self.sell_view = QListView()
        self.sell_view.setModel(self.sell_card_model)
        self.sell_delegate = SellCardDelegate(
            self._sell_checked, self._sell_prices, self.config.currency, self.sell_view
        )
        self.sell_view.setItemDelegate(self.sell_delegate)
        self.sell_view.setViewMode(QListView.IconMode)
        self.sell_view.setFlow(QListView.LeftToRight)
        self.sell_view.setWrapping(True)
        self.sell_view.setResizeMode(QListView.Adjust)
        self.sell_view.setMovement(QListView.Static)
        self.sell_view.setGridSize(QSize(198, 188))
        self.sell_view.setSpacing(4)
        self.sell_view.setSelectionMode(QAbstractItemView.NoSelection)
        self.sell_delegate.toggled.connect(self._toggle_sell_item)
        self.sell_delegate.priceClicked.connect(self._edit_sell_price)
        layout.addWidget(self.sell_view, 3)

        actions = QFrame()
        actions.setObjectName("panel")
        row = QHBoxLayout(actions)
        row.setContentsMargins(14, 10, 14, 10)
        row.setSpacing(8)
        symbol = CURRENCY_SYMBOL.get(self.config.currency, "")
        self.default_price_label = QLabel(f"默认单价({symbol}最小单位)")
        row.addWidget(self.default_price_label)
        self.default_price_spin = QSpinBox()
        self.default_price_spin.setRange(1, 100000000)
        self.default_price_spin.setValue(100)
        self.default_price_spin.valueChanged.connect(self.refresh_sell_list)
        row.addWidget(self.default_price_spin)
        for text, slot, name in [
            ("提取市场底价", self.fill_sell_prices, "primaryButton"),
            ("全选", self.select_all_sell, "ghostButton"),
            ("清空勾选", self.clear_sell_selection, "ghostButton"),
            ("模拟出售", lambda: self.one_click_sell(dry_run=True), "ghostButton"),
            ("一键出售", lambda: self.one_click_sell(dry_run=False), "dangerButton"),
        ]:
            b = QPushButton(text)
            b.setObjectName(name)
            b.clicked.connect(slot)
            row.addWidget(b)
        row.addStretch()
        layout.addWidget(actions)

        self.report_view = QTextEdit()
        self.report_view.setObjectName("reportView")
        self.report_view.setReadOnly(True)
        self.report_view.setPlaceholderText("执行报告会显示在这里")
        layout.addWidget(self.report_view, 1)
        return widget

    def refresh_sell_list(self) -> None:
        if not hasattr(self, "sell_card_model"):
            return
        self._sync_currency_ui()
        # Use the filtered view as-is: when a filter yields zero rows the sell
        # grid must also be empty. ``filtered or snapshot.items`` would fall
        # back to the whole inventory and silently re-add hidden items.
        source = self.filtered if getattr(self, "_filter_applied", False) else self.snapshot.items
        self._sell_items = [i for i in source if i.is_sellable]
        default_price = (
            self.default_price_spin.value() if hasattr(self, "default_price_spin") else 100
        )
        for item in self._sell_items:
            # Never overwrite a price the user edited by hand. For every other
            # item, prefer the (possibly just extracted) market floor and fall
            # back to the default price. Recomputing here is what makes both
            # "extract floor price" and "change default price" take effect.
            if item.item_id in self._sell_manual_prices:
                self._sell_prices.setdefault(item.item_id, item.price_cents or default_price)
                continue
            self._sell_prices[item.item_id] = item.price_cents or default_price
        self.sell_card_model.set_items(self._sell_items)
        self.sell_card_model.set_icons(self._icons)
        self.sell_view.viewport().update()
        self._update_sell_summary()

    def _toggle_sell_item(self, item_id: str) -> None:
        if item_id in self._sell_checked:
            self._sell_checked.discard(item_id)
        else:
            self._sell_checked.add(item_id)
        self.sell_view.viewport().update()
        self._update_sell_summary()

    def _edit_sell_price(self, item_id: str, current: int) -> None:
        symbol = CURRENCY_SYMBOL.get(self.config.currency, "")
        value, ok = QInputDialog.getInt(
            self, "修改单价", f"单价（{symbol} 最小单位）：",
            int(current), 0, 100000000, 1
        )
        if not ok:
            return
        self._sell_prices[item_id] = value
        self._sell_manual_prices.add(item_id)
        self.sell_view.viewport().update()
        self._update_sell_summary()

    def _net_income_cents(self, plans: List[SellPlan]) -> int:
        """Seller payout for the selected plans, net of Steam fees.

        ``price_cents`` is the buyer/listing price; showing its raw sum as
        "income" overstates the payout by ~15%.  Use the logged-in wallet's
        fee config to display what actually lands in the Steam Wallet.
        """
        client = self._client
        total = 0
        for p in plans:
            if client is not None:
                try:
                    total += client.net_income(p.price_cents) * p.amount
                    continue
                except Exception:
                    pass
            from .fees import estimate_income_cents
            total += estimate_income_cents(p.price_cents, currency=self.config.currency) * p.amount
        return total

    def _update_sell_summary(self) -> None:
        if not hasattr(self, "sell_summary"):
            return
        plans, _missing = self._selected_sell_plans()
        total = self._net_income_cents(plans)
        self.sell_summary.setText(
            f"已选 {len(plans)} 件 · 预计到手 {money(total, self.config.currency)}"
        )

    def select_all_sell(self) -> None:
        self._sell_checked.clear()
        self._sell_checked.update(i.item_id for i in self._sell_items)
        self.refresh_sell_list()

    def clear_sell_selection(self) -> None:
        self._sell_checked.clear()
        self.refresh_sell_list()

    def _selected_sell_plans(self) -> tuple[List[SellPlan], int]:
        plans: List[SellPlan] = []
        missing = 0
        for item in self._sell_items:
            if item.item_id not in self._sell_checked:
                continue
            price = int(self._sell_prices.get(
                item.item_id,
                item.price_cents or (self.default_price_spin.value()
                                     if hasattr(self, "default_price_spin") else 100),
            ))
            if price <= 0:
                missing += 1
                continue
            plans.append(SellPlan(item=item, price_cents=price, amount=item.units))
        return plans, missing

    def one_click_sell(self, dry_run: bool = False) -> None:
        plans, missing = self._selected_sell_plans()
        if not plans:
            QMessageBox.information(self, "未选择物品", "请先勾选物品并确认单价大于 0。")
            return
        if missing:
            QMessageBox.warning(
                self, "价格缺失",
                f"有 {missing} 件勾选物品单价为 0，已跳过。请填写价格后重试。",
            )
            return
        total = self._net_income_cents(plans)
        if not dry_run:
            reply = QMessageBox.question(
                self, "确认出售",
                f"即将在 Steam 市场上架 {len(plans)} 件物品，预计到手 "
                f"{money(total, self.config.currency)}"
                f"（已扣除 Steam 交易费与发行商手续费）。\n确认继续？",
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No,
            )
            if reply != QMessageBox.Yes:
                return

        def work() -> Any:
            if self._client is None:
                self._client = SteamClient(self.config)
            if not dry_run:
                self._client.resolve_identity()
            seller = BatchSeller(self._client, confirm_callback=lambda _: True)
            return seller.execute(plans, dry_run=dry_run)

        self.log(f"{'模拟' if dry_run else '真实'}出售 {len(plans)} 件…")
        self._run(work, lambda report: self._on_report(report, dry_run))

    def _on_report(self, report: Any, dry_run: bool) -> None:
        self._sync_currency_ui()
        self.sell_view.viewport().update()
        self.card_view.viewport().update()
        data = report.to_dict()
        lines = [
            f"{'模拟' if dry_run else '真实'}出售结果：计划 {report.planned} 条 · "
            f"成功 {report.succeeded} · 失败 {report.failed} · 跳过 {report.skipped}"
        ]
        failures = [
            r for r in report.results if not r.get("ok") and not r.get("dry_run")
        ]
        if failures:
            lines += ["", "需要处理的条目："]
            for entry in failures[:20]:
                name = entry.get("plan", {}).get("name", "未知物品")
                reason = (entry.get("error") or entry.get("message")
                          or entry.get("response", ""))
                lines.append(f"  · {name}: {reason}")
            if len(failures) > 20:
                lines.append(f"  … 另有 {len(failures) - 20} 条，见下方明细")
        lines += ["", "明细（JSON）：",
                  json.dumps(data, ensure_ascii=False, indent=2)[:6000]]
        self.report_view.setPlainText("\n".join(lines))
        self.log(
            f"执行完成({'模拟' if dry_run else '真实'}): "
            f"成功 {report.succeeded}, 失败 {report.failed}, 跳过 {report.skipped}"
        )

    # ---------- profile tab ----------
    def _profile_tab(self) -> QWidget:
        widget = QWidget()
        layout = QVBoxLayout(widget)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(14)
        layout.addWidget(self._page_header(
            "个人中心", "查看当前浏览器会话中的 Steam 昵称、头像与钱包地区"
        ))

        hero = QFrame()
        hero.setObjectName("heroCard")
        hero_row = QHBoxLayout(hero)
        hero_row.setContentsMargins(26, 24, 26, 24)
        hero_row.setSpacing(24)

        self.avatar_label = QLabel()
        self.avatar_label.setFixedSize(104, 104)
        self.avatar_label.setAlignment(Qt.AlignCenter)
        mark = glyph_pixmap("user", 128, "#5A7E99")
        if not mark.isNull():
            self.avatar_label.setPixmap(mark.scaled(96, 96, Qt.KeepAspectRatio,
                                                    Qt.SmoothTransformation))
        hero_row.addWidget(self.avatar_label, 0, Qt.AlignTop)

        info = QVBoxLayout()
        info.setSpacing(8)
        self.profile_name = QLabel("未登录")
        self.profile_name.setObjectName("pageTitle")
        self.profile_id = QLabel("SteamID64: -")
        self.profile_id.setObjectName("muted")
        self.profile_wallet = QLabel("钱包地区: -")
        self.profile_wallet.setObjectName("badge")
        info.addWidget(self.profile_name)
        info.addWidget(self.profile_id)
        info.addWidget(self.profile_wallet, 0, Qt.AlignLeft)

        actions = QHBoxLayout()
        actions.setSpacing(8)
        refresh = QPushButton("刷新个人资料")
        refresh.setObjectName("primaryButton")
        refresh.clicked.connect(self.refresh_profile)
        login_btn = QPushButton("扫码登录 Steam")
        login_btn.setObjectName("ghostButton")
        login_btn.clicked.connect(self.begin_browser_login)
        actions.addWidget(refresh)
        actions.addWidget(login_btn)
        actions.addStretch()
        info.addLayout(actions)
        hero_row.addLayout(info, 1)

        brand = QLabel()
        brand_pix = resource_pixmap("steam_brand_small.png")
        if not brand_pix.isNull():
            brand.setPixmap(brand_pix.scaled(260, 65, Qt.KeepAspectRatio,
                                             Qt.SmoothTransformation))
        brand.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
        hero_row.addWidget(brand, 0, Qt.AlignRight | Qt.AlignVCenter)
        layout.addWidget(hero)

        hint = QFrame()
        hint.setObjectName("noteCard")
        hint_layout = QHBoxLayout(hint)
        hint_layout.setContentsMargins(16, 12, 16, 12)
        text = QLabel("个人资料来自 Steam 社区页面；刷新前请确保浏览器会话已登录。")
        text.setObjectName("muted")
        hint_layout.addWidget(text)
        layout.addWidget(hint)
        layout.addStretch(1)
        return widget

    def refresh_profile(self) -> None:
        def work() -> Dict[str, Any]:
            if self._client is None:
                self._client = SteamClient(self.config)
            steamid = self._client.resolve_identity()
            info = dict(self._client.profile_info())
            info["steamid"] = steamid
            avatar = b""
            if info.get("avatar"):
                try:
                    import requests  # type: ignore
                    import urllib3  # type: ignore

                    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
                    resp = requests.get(info["avatar"], timeout=12, verify=False)
                    if resp.status_code == 200 and "image" in resp.headers.get("content-type", ""):
                        avatar = resp.content
                except Exception:
                    pass
            info["avatar_bytes"] = base64.b64encode(avatar).decode("ascii")
            return info

        def done(info: Dict[str, Any]) -> None:
            name = str(info.get("name") or "").strip() or "已登录 Steam 账号"
            self.profile_name.setText(name)
            self.profile_id.setText(f"SteamID64: {info.get('steamid', '-')}")
            country = str(info.get("country") or "").upper()
            country_zh = {
                "CN": "中国大陆", "US": "美国", "UA": "乌克兰", "HK": "中国香港",
                "TW": "中国台湾", "JP": "日本", "KR": "韩国", "GB": "英国",
                "DE": "德国", "FR": "法国", "CA": "加拿大", "AU": "澳大利亚",
                "RU": "俄罗斯", "SG": "新加坡",
            }.get(country, country or "-")
            cur = str(info.get("currency_code") or "")
            cur_name = {"1": "USD", "2": "GBP", "3": "EUR", "18": "UAH",
                        "23": "CNY", "21": "HKD"}.get(cur, "")
            suffix = f" · {cur_name}" if cur_name else ""
            self.profile_wallet.setText(f"钱包地区: {country_zh}{suffix}")
            raw = str(info.get("avatar_bytes") or "")
            if raw:
                pix = QPixmap()
                pix.loadFromData(QByteArray.fromBase64(raw.encode("ascii")))
                if not pix.isNull():
                    self.avatar_label.setPixmap(
                        pix.scaled(88, 88, Qt.KeepAspectRatio, Qt.SmoothTransformation)
                    )
            self.log(f"个人资料已更新：{name} / {country_zh}")

        self._run(work, done)

    # ---------- Steam login tab ----------
    def _settings_tab(self) -> QWidget:
        widget = QWidget()
        layout = QVBoxLayout(widget)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(14)
        layout.addWidget(self._page_header(
            "Steam 登录", "扫码登录一次，之后所有抓取与出售都在后台浏览器中静默运行"
        ))

        hero = QFrame()
        hero.setObjectName("heroCard")
        hero_row = QHBoxLayout(hero)
        hero_row.setContentsMargins(26, 22, 26, 22)
        hero_row.setSpacing(20)
        mark = QLabel()
        mark_pix = glyph_pixmap("login", 120, "#5A93B8")
        if not mark_pix.isNull():
            mark.setPixmap(mark_pix.scaled(88, 88, Qt.KeepAspectRatio, Qt.SmoothTransformation))
        hero_row.addWidget(mark, 0, Qt.AlignTop)
        text_col = QVBoxLayout()
        text_col.setSpacing(6)
        title = QLabel("连接你的 Steam 账号")
        title.setObjectName("pageTitle")
        desc = QLabel("系统会用 Microsoft Edge 打开 Steam 登录页，支持手机 App 扫码或账号密码。")
        desc.setObjectName("pageSubtitle")
        desc.setWordWrap(True)
        text_col.addWidget(title)
        text_col.addWidget(desc)
        hero_row.addLayout(text_col, 1)
        layout.addWidget(hero)

        status_panel = QFrame()
        status_panel.setObjectName("panel")
        status_layout = QVBoxLayout(status_panel)
        status_layout.setContentsMargins(18, 16, 18, 16)
        status_layout.setSpacing(10)
        status_title = QLabel("当前会话")
        status_title.setObjectName("sectionTitle")
        self.login_status = QLabel("未检测")
        self.login_status.setObjectName("statusPill")
        self.login_status.setWordWrap(True)
        transport = QLabel("抓取方式：Microsoft Edge 后台通道（无窗口静默运行）")
        transport.setObjectName("muted")
        status_layout.addWidget(status_title)
        status_layout.addWidget(self.login_status)
        status_layout.addWidget(transport)
        layout.addWidget(status_panel)

        actions = QFrame()
        actions.setObjectName("panel")
        row = QHBoxLayout(actions)
        row.setContentsMargins(16, 12, 16, 12)
        row.setSpacing(8)
        for text, slot, name in [
            ("扫码登录 Steam", self.begin_browser_login, "primaryButton"),
            ("登录完成", self.finish_browser_login, "ghostButton"),
            ("刷新状态", self.refresh_browser_identity, "ghostButton"),
        ]:
            b = QPushButton(text)
            b.setObjectName(name)
            b.clicked.connect(slot)
            row.addWidget(b)
        row.addStretch()
        layout.addWidget(actions)

        steps = QFrame()
        steps.setObjectName("noteCard")
        steps_layout = QVBoxLayout(steps)
        steps_layout.setContentsMargins(16, 12, 16, 12)
        steps_layout.setSpacing(6)
        for line in [
            "1. 点击「扫码登录 Steam」，在打开的页面扫码或输入账号密码。",
            "2. 回到这里点击「登录完成」，登录窗口会自动关闭并保存会话。",
            "3. 回到「库存总览」点击「抓取实时库存」，后续操作不再弹窗。",
        ]:
            label = QLabel(line)
            label.setObjectName("muted")
            steps_layout.addWidget(label)
        layout.addWidget(steps)
        layout.addStretch(1)
        return widget

    def _load_settings(self) -> None:
        self._set_status("未检测；抓取时会自动读取浏览器登录态")

    def begin_browser_login(self) -> None:
        """Open a visible Edge window for QR / password login."""
        if self._worker is not None and self._worker.isRunning():
            QMessageBox.information(self, "请稍候", "上一个任务还在运行中。")
            return
        if self._login_bridge is not None:
            self._login_bridge.close()
            self._login_bridge = None
        if self._client is not None:
            self._client.close()
            self._client = None

        def work() -> Any:
            from .browser_bridge import create_browser_bridge

            bridge = create_browser_bridge(
                port=int(getattr(self.config, "browser_port", 9223)) + 1,
                headless=False,
            )
            bridge.ensure()
            bridge.open_login()
            return bridge

        def done(bridge: Any) -> None:
            self._login_bridge = bridge
            self._set_status("登录页已打开：请用手机扫码或输入账号密码")
            self.log("Steam 登录页已打开，请使用手机 App 扫码（或输入账号密码）。")

        self.log("正在打开 Steam 登录页…")
        self._run(work, done)

    def finish_browser_login(self) -> None:
        if self._login_bridge is not None:
            self._login_bridge.close()
            self._login_bridge = None
            time.sleep(1.0)  # 等待浏览器释放配置目录锁
        self.refresh_browser_identity()

    def refresh_browser_identity(self) -> None:
        def work() -> str:
            if self._client is None:
                self._client = SteamClient(self.config)
            return self._client.resolve_identity()

        def done(steamid: str) -> None:
            self._set_status(f"已登录：{steamid}", ok=True)
            self.log(f"已识别浏览器登录账号：{steamid}")
            QTimer.singleShot(0, self.refresh_profile)

        self._run(work, done)

    # ---------- fetch ----------
    def _fetch_graceful(self) -> None:
        """Fetch live inventory via the silent browser channel."""
        if self._worker is not None and self._worker.isRunning():
            return
        self._busy(True)
        if self._login_bridge is not None:
            self._login_bridge.close()
            self._login_bridge = None
            time.sleep(1.0)
        if self._client is None:
            self._client = SteamClient(self.config)
        worker = Worker(self._client.fetch_all)
        self._worker = worker

        def done(snapshot: InventorySnapshot) -> None:
            try:
                self.set_snapshot(snapshot)
                self._set_status(f"已登录：{snapshot.steamid}", ok=True)
                QTimer.singleShot(0, self.refresh_profile)
            finally:
                self._busy(False)

        def failed(err: str) -> None:
            self._busy(False)
            self.log(f"错误: {err}")
            QMessageBox.warning(
                self, "抓取失败",
                f"{err}\n\n请确认已扫码登录 Steam；若 Steam 正在限流，请稍后重试。",
            )

        worker.succeeded.connect(done)
        worker.failed.connect(failed)
        worker.start()

    def fetch_live(self) -> None:
        self._fetch_graceful()

    def export_csv(self) -> None:
        path, _ = QFileDialog.getSaveFileName(self, "导出 CSV", "inventory.csv", "CSV (*.csv)")
        if path:
            n = items_to_csv(self.filtered or self.snapshot.items, path)
            self.log(f"已导出 {n} 行到 {path}")

    def _about(self) -> None:
        QMessageBox.about(
            self, "关于",
            "Steam Inventory Manager GUI\n\n"
            "浏览器通道实时抓取 / 筛选统计 / 勾选一键出售。\n"
            "真实上架会二次确认，请自行遵守 Steam 服务条款。",
        )


def main() -> int:
    app = QApplication(sys.argv)
    app.setApplicationName("Steam Inventory Manager")
    app.setWindowIcon(QIcon(str(resource_path("steam_app.ico"))))
    window = MainWindow()
    window.show()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
