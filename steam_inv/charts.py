"""Lightweight charts drawn with QPainter (no external chart dependency)."""

from __future__ import annotations

from typing import List, Optional, Tuple

from PySide6.QtCore import Qt, QRectF
from PySide6.QtGui import QBrush, QColor, QFont, QLinearGradient, QPainter, QPen
from PySide6.QtWidgets import QFrame, QLabel, QVBoxLayout, QWidget

# Steam-like accent palette for chart series
SERIES_COLORS = [
    "#66C0F4", "#FFB454", "#76E2A5", "#A78BFA", "#F0728A",
    "#4DD0E1", "#C2A366", "#8BC34A", "#5B8DEF", "#E0A458",
]


def _series_color(i: int) -> QColor:
    return QColor(SERIES_COLORS[i % len(SERIES_COLORS)])


class BarChart(QFrame):
    """Horizontal bar chart. Rows are (label, value, display)."""

    def __init__(self, title: str = "", parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)
        self.setObjectName("chartCard")
        self.title = title
        self.rows: List[Tuple[str, float, str]] = []
        self._title_label = QLabel(title)
        self._title_label.setObjectName("chartTitle")
        layout = QVBoxLayout(self)
        layout.setContentsMargins(14, 12, 14, 12)
        layout.setSpacing(6)
        layout.addWidget(self._title_label)
        layout.addStretch(1)
        self.setMinimumHeight(200)

    def set_data(self, rows: List[Tuple[str, float, str]]) -> None:
        self.rows = rows[:10]
        self.update()

    def paintEvent(self, event) -> None:  # pragma: no cover - Qt paint
        super().paintEvent(event)
        p = QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        if not self.rows:
            p.setPen(QColor("#6F8BA1"))
            p.setFont(QFont("Segoe UI", 11))
            p.drawText(self.rect(), Qt.AlignCenter, "抓取库存后显示高价值物品排行")
            p.end()
            return
        rect = self.rect().adjusted(16, 44, -16, -14)
        label_w = max(96, min(180, int(rect.width() * 0.34)))
        bar_x = rect.left() + label_w + 8
        bar_w = max(10, rect.width() - label_w - 78)
        row_h = min(30, rect.height() / max(1, len(self.rows)))
        max_v = max((r[1] for r in self.rows), default=0) or 1
        font = QFont("Segoe UI", 9)
        p.setFont(font)

        for i, (label, value, display) in enumerate(self.rows):
            y = rect.top() + i * row_h
            cy = y + row_h / 2
            # label
            p.setPen(QColor("#B8CFE0"))
            p.drawText(
                QRectF(rect.left(), y, label_w - 6, row_h),
                Qt.AlignRight | Qt.AlignVCenter,
                label if len(label) <= 20 else label[:18] + "…",
            )
            # bar track
            p.setPen(Qt.NoPen)
            p.setBrush(QColor("#223D54"))
            p.drawRoundedRect(QRectF(bar_x, cy - 6, bar_w, 12), 6, 6)
            # bar fill with gradient
            w = max(2, bar_w * (value / max_v))
            grad = QLinearGradient(bar_x, 0, bar_x + w, 0)
            c = _series_color(i)
            grad.setColorAt(0, QColor(c).darker(120))
            grad.setColorAt(1, c)
            p.setBrush(QBrush(grad))
            p.drawRoundedRect(QRectF(bar_x, cy - 6, w, 12), 6, 6)
            # value
            p.setPen(QColor("#E4F1FB"))
            p.drawText(
                QRectF(bar_x + bar_w + 8, y, 68, row_h),
                Qt.AlignLeft | Qt.AlignVCenter,
                display,
            )
        p.end()


class DonutChart(QFrame):
    """Donut chart with center total. Items are (label, value)."""

    def __init__(self, title: str = "", parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)
        self.setObjectName("chartCard")
        self.title = title
        self.rows: List[Tuple[str, float]] = []
        layout = QVBoxLayout(self)
        layout.setContentsMargins(14, 12, 14, 12)
        layout.setSpacing(6)
        self._title_label = QLabel(title)
        self._title_label.setObjectName("chartTitle")
        layout.addWidget(self._title_label)
        layout.addStretch(1)
        self.setMinimumHeight(260)

    def set_data(self, rows: List[Tuple[str, float]]) -> None:
        self.rows = rows[:8]
        self.update()

    def paintEvent(self, event) -> None:  # pragma: no cover - Qt paint
        super().paintEvent(event)
        p = QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        if not self.rows:
            p.setPen(QColor("#6F8BA1"))
            p.setFont(QFont("Segoe UI", 11))
            p.drawText(self.rect(), Qt.AlignCenter, "抓取库存后显示游戏分布")
            p.end()
            return
        rect = self.rect()
        cx = rect.center().x()
        cy = rect.top() + min(rect.height() - 40, 168)
        diameter = min(rect.width() - 230, rect.height() - 80, 150)
        diameter = max(60, diameter)
        outer = QRectF(cx - diameter / 2, cy - diameter / 2, diameter, diameter)
        inner_scale = 0.62
        inner = QRectF(
            cx - diameter * inner_scale / 2, cy - diameter * inner_scale / 2,
            diameter * inner_scale, diameter * inner_scale,
        )
        total = sum(v for _, v in self.rows) or 1
        start = 90 * 16  # start at 12 o'clock, 1/16 degree units
        p.setPen(Qt.NoPen)
        for i, (label, value) in enumerate(self.rows):
            span = int(360 * 16 * value / total)
            if span <= 0:
                continue
            p.setBrush(QBrush(_series_color(i)))
            p.drawPie(outer, -start, -span)
            start += span
        # hole
        p.setBrush(QColor("#101E2E"))
        p.drawEllipse(inner)
        # center label
        p.setPen(QColor("#E4F1FB"))
        f = QFont("Segoe UI", 14, QFont.Bold)
        f.setPointSize(14)
        p.setFont(f)
        p.drawText(inner, Qt.AlignCenter, str(int(total)))
        # legend
        lx = cx + diameter / 2 + 24
        ly = cy - min(len(self.rows) * 22, 100)
        font = QFont("Segoe UI", 9)
        p.setFont(font)
        for i, (label, value) in enumerate(self.rows):
            y = ly + i * 22
            p.setBrush(QBrush(_series_color(i)))
            p.drawRoundedRect(QRectF(lx, y + 3, 12, 12), 3, 3)
            p.setPen(QColor("#B8CFE0"))
            pct = value / total * 100
            p.drawText(
                QRectF(lx + 18, y, 150, 18), Qt.AlignLeft | Qt.AlignVCenter,
                f"{label[:12]} {pct:.0f}%",
            )
        p.end()
