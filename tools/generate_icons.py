"""Generate crisp vector-based Steam icon resources.

The icon is drawn from scratch with QPainter paths at the native target size,
so every ICO frame (16px through 256px) is rendered without upscaling blur or
jagged edges.  Run: python tools/generate_icons.py
"""

from __future__ import annotations

import struct
from pathlib import Path

from PySide6.QtCore import QBuffer, QPointF, QRectF, Qt
from PySide6.QtGui import (
    QColor,
    QFont,
    QFontMetrics,
    QGuiApplication,
    QImage,
    QLinearGradient,
    QPainter,
    QPainterPath,
    QPen,
    QRadialGradient,
)

ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "steam_inv" / "resources"
OUT_DIR.mkdir(parents=True, exist_ok=True)

DEEP = QColor("#07111F")
DEEPER = QColor("#030912")
WHITE = QColor("#FFFFFF")
ACCENT = QColor("#5BC4FF")


def make_mark(size: int = 256) -> QImage:
    """Draw the Steam valve mark as vectors at the exact requested size."""
    canvas = QImage(size, size, QImage.Format_ARGB32)
    canvas.fill(Qt.transparent)
    p = QPainter(canvas)
    p.setRenderHints(
        QPainter.Antialiasing
        | QPainter.SmoothPixmapTransform
        | QPainter.TextAntialiasing
    )
    s = float(size)

    # Rounded-square background with a deep blue gradient.
    radius = s * 0.22
    panel = QPainterPath()
    panel.addRoundedRect(QRectF(1.5, 1.5, s - 3, s - 3), radius, radius)
    grad = QLinearGradient(0, 0, s, s)
    grad.setColorAt(0.0, QColor("#0C2036"))
    grad.setColorAt(0.55, QColor("#071525"))
    grad.setColorAt(1.0, DEEPER)
    p.setPen(Qt.NoPen)
    p.setBrush(grad)
    p.drawPath(panel)

    # Pure-white disc.
    p.setBrush(WHITE)
    p.drawEllipse(QRectF(s * 0.085, s * 0.085, s * 0.83, s * 0.83))

    # Dark valve symbol: connecting arm, lower hub, upper ring.
    p.setBrush(DEEP)
    p.setPen(QPen(DEEP, s * 0.135, Qt.SolidLine, Qt.RoundCap, Qt.RoundJoin))
    p.drawLine(QPointF(s * 0.605, s * 0.405), QPointF(s * 0.365, s * 0.645))
    p.setPen(Qt.NoPen)
    p.drawEllipse(QRectF(s * 0.245, s * 0.525, s * 0.235, s * 0.235))
    p.drawEllipse(QRectF(s * 0.475, s * 0.205, s * 0.345, s * 0.345))
    p.setBrush(WHITE)
    p.drawEllipse(QRectF(s * 0.55, s * 0.28, s * 0.195, s * 0.195))

    # Crisp accent outline.
    p.setPen(QPen(ACCENT, max(1.5, s / 128), Qt.SolidLine))
    p.setBrush(Qt.NoBrush)
    p.drawPath(panel)
    p.end()
    return canvas


def make_brand(mark: QImage) -> QImage:
    width, height = 720, 180
    brand = QImage(width, height, QImage.Format_ARGB32)
    brand.fill(Qt.transparent)
    painter = QPainter(brand)
    painter.setRenderHints(
        QPainter.Antialiasing
        | QPainter.SmoothPixmapTransform
        | QPainter.TextAntialiasing
    )

    panel = QRectF(4, 4, width - 8, height - 8)
    path = QPainterPath()
    path.addRoundedRect(panel, 26, 26)
    gradient = QLinearGradient(0, 0, width, height)
    gradient.setColorAt(0.0, QColor("#070D18"))
    gradient.setColorAt(0.55, QColor("#05121F"))
    gradient.setColorAt(1.0, QColor("#08283A"))
    painter.setPen(Qt.NoPen)
    painter.setBrush(gradient)
    painter.drawPath(path)

    glow = QRadialGradient(QPointF(width - 70, 30), 300)
    glow.setColorAt(0.0, QColor(91, 196, 255, 52))
    glow.setColorAt(1.0, QColor(91, 196, 255, 0))
    painter.setBrush(glow)
    painter.drawPath(path)

    painter.setPen(QPen(ACCENT, 2))
    painter.drawPath(path)

    icon = mark.scaled(132, 132, Qt.KeepAspectRatio, Qt.SmoothTransformation)
    painter.drawImage(24, 24, icon)

    title_font = QFont("Segoe UI", 46, QFont.Bold)
    title_font.setBold(True)
    painter.setFont(title_font)
    painter.setPen(WHITE)
    painter.drawText(QRectF(188, 28, 490, 78), Qt.AlignLeft | Qt.AlignVCenter, "Steam")

    sub_font = QFont("Segoe UI", 13, QFont.DemiBold)
    metrics = QFontMetrics(sub_font)
    painter.setFont(sub_font)
    painter.setPen(ACCENT)
    x, y = 192.0, 118.0
    for char in "INVENTORY MANAGER":
        painter.drawText(int(x), int(y), char)
        x += metrics.horizontalAdvance(char) + 2.4

    painter.setPen(QPen(QColor(91, 196, 255, 120), 2))
    painter.drawLine(QPointF(192, 96), QPointF(620, 96))
    painter.end()
    return brand


def png_bytes(image: QImage, size: int) -> bytes:
    buffer = QBuffer()
    buffer.open(QBuffer.WriteOnly)
    image.scaled(size, size, Qt.KeepAspectRatio, Qt.SmoothTransformation).save(
        buffer, "PNG"
    )
    buffer.close()
    return bytes(buffer.data())


def make_ico(path: Path) -> None:
    sizes = [16, 24, 32, 48, 64, 128, 256]
    # Render every frame natively at its own size for maximum sharpness.
    blobs = [png_bytes(make_mark(size), size) for size in sizes]
    header = struct.pack("<HHH", 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    entries = bytearray()
    for size, blob in zip(sizes, blobs):
        encoded_size = 0 if size == 256 else size
        entries += struct.pack(
            "<BBBBHHII", encoded_size, encoded_size, 0, 0, 1, 32, len(blob), offset
        )
        offset += len(blob)
    path.write_bytes(header + bytes(entries) + b"".join(blobs))


def main() -> None:
    app = QGuiApplication([])  # required for font metrics/text painting
    mark = make_mark(256)
    brand = make_brand(mark)
    mark.save(str(OUT_DIR / "steam_mark.png"), "PNG")
    brand.save(str(OUT_DIR / "steam_brand.png"), "PNG")
    brand.scaled(360, 90, Qt.KeepAspectRatio, Qt.SmoothTransformation).save(
        str(OUT_DIR / "steam_brand_small.png"), "PNG"
    )
    make_ico(OUT_DIR / "steam_app.ico")
    print(f"Generated icons in {OUT_DIR}")


if __name__ == "__main__":
    main()
