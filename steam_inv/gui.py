"""PySide6 desktop GUI for Steam inventory management."""

from __future__ import annotations

import base64
import json
import os
import sys
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from PySide6.QtCore import QByteArray, QSize, Qt, QThread, Signal
from PySide6.QtGui import QAction, QFont, QIcon, QPixmap, QPainter, QColor
from PySide6.QtWidgets import (
    QAbstractItemView,
    QApplication,
    QCheckBox,
    QComboBox,
    QDockWidget,
    QDoubleSpinBox,
    QFileDialog,
    QFormLayout,
    QFrame,
    QGroupBox,
    QHBoxLayout,
    QHeaderView,
    QLabel,
    QLineEdit,
    QMainWindow,
    QMessageBox,
    QPushButton,
    QSpinBox,
    QSplitter,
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
from .exporters import data_to_json, items_to_csv, load_snapshot, snapshot_to_json
from .local_accounts import list_local_accounts
from .inventory import duplicates, filter_items, statistics, top_items
from .market import BatchSeller, PriceMode, SellPlan
from .models import InventoryItem, InventorySnapshot
from .steam_client import SteamClient
from .theme import DARK_QSS

CURRENCY_SYMBOL = {1: "$", 23: "¥"}


def money(cents: Optional[int], currency: int = 1) -> str:
    if cents is None:
        return "-"
    return f"{CURRENCY_SYMBOL.get(currency, '$')}{cents / 100:,.2f}"


def app_dir() -> Path:
    base = Path(os.environ.get("APPDATA", str(Path.home()))) / "SteamInventoryManager"
    base.mkdir(parents=True, exist_ok=True)
    return base


def config_path() -> Path:
    """Persist settings in a stable location for both source and packaged exe."""
    return app_dir() / "config.json"


def cache_path(steamid: str) -> Path:
    """Last successful inventory snapshot, used as offline fallback on 429."""
    return app_dir() / f"inventory_cache_{steamid or 'demo'}.json"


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


# ---------- models ----------
from PySide6.QtCore import QAbstractTableModel  # noqa: E402


class InventoryModel(QAbstractTableModel):
    HEADERS = ["图片", "ID", "AppID", "游戏", "名称", "稀有度", "类型", "数量", "单价", "总价", "可出售"]

    def __init__(self, currency: int = 1, parent: Optional[QWidget] = None) -> None:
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
        if role == Qt.TextAlignmentRole and col in (1, 2, 7, 8, 9):
            return int(Qt.AlignRight | Qt.AlignVCenter)
        return None

    def headerData(self, section, orientation, role=Qt.DisplayRole):
        if role == Qt.DisplayRole and orientation == Qt.Horizontal:
            return self.HEADERS[section]
        return None


class PlanModel(QAbstractTableModel):
    HEADERS = ["物品", "AppID", "数量", "单价", "总价", "价格(¢)"]

    def __init__(self, currency: int = 1, parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)
        self.plans: List[SellPlan] = []
        self.currency = currency

    def set_plans(self, plans: List[SellPlan]) -> None:
        self.beginResetModel()
        self.plans = list(plans)
        self.endResetModel()

    def rowCount(self, parent=None) -> int:
        return len(self.plans)

    def columnCount(self, parent=None) -> int:
        return len(self.HEADERS)

    def data(self, index, role=Qt.DisplayRole):
        if not index.isValid() or not (0 <= index.row() < len(self.plans)):
            return None
        plan = self.plans[index.row()]
        cols = [
            plan.item.market_hash_name, plan.item.appid, plan.amount,
            money(plan.price_cents, self.currency),
            money(plan.price_cents * plan.amount, self.currency), plan.price_cents,
        ]
        if role == Qt.DisplayRole:
            return str(cols[index.column()])
        if role == Qt.UserRole:
            return cols[index.column()]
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
            scaled = pix.scaled(
                size, Qt.KeepAspectRatio, Qt.SmoothTransformation
            )
            x = option.rect.x() + (option.rect.width() - scaled.width()) // 2
            y = option.rect.y() + (option.rect.height() - scaled.height()) // 2
            painter.drawPixmap(x, y, scaled)
        else:
            super().paint(painter, option, index)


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
        self.plan: List[SellPlan] = []
        self._worker: Optional[Worker] = None
        self._icon_worker: Optional[Worker] = None
        self._icons: Dict[str, QPixmap] = {}
        self._browser_bridge: Any = None

        self._build_ui()
        self._load_settings()
        self.log("就绪。可加载快照、抓取实时库存或先用演示数据体验。")

    # ---------- UI ----------
    def _build_ui(self) -> None:
        self.tabs = QTabWidget()
        self.setCentralWidget(self.tabs)
        self.tabs.addTab(self._inventory_tab(), "库存总览")
        self.tabs.addTab(self._stats_tab(), "统计估值")
        self.tabs.addTab(self._sell_tab(), "批量出售")
        self.tabs.addTab(self._settings_tab(), "设置")
        self._build_menu()
        self._build_log()

    def _build_menu(self) -> None:
        bar = self.menuBar()
        file_menu = bar.addMenu("文件")
        for text, slot in [
            ("加载快照 JSON", self.load_snapshot_dialog),
            ("抓取实时库存", self.fetch_live),
            ("检测本机 Steam 账号", self.detect_local_accounts),
            ("抓取本机所选账号库存", self.fetch_selected_account),
            ("导出 CSV", self.export_csv),
            ("导出快照 JSON", self.export_snapshot),
        ]:
            act = QAction(text, self)
            act.triggered.connect(slot)
            file_menu.addAction(act)
        quit_act = QAction("退出", self)
        quit_act.triggered.connect(self.close)
        file_menu.addAction(quit_act)

        help_menu = bar.addMenu("帮助")
        about = QAction("关于", self)
        about.triggered.connect(self._about)
        help_menu.addAction(about)

    def _build_log(self) -> None:
        dock = QDockWidget("运行日志", self)
        self.log_view = QTextEdit()
        self.log_view.setReadOnly(True)
        self.log_view.setMaximumHeight(140)
        self.log_view.setFont(QFont("Consolas", 9))
        dock.setWidget(self.log_view)
        self.addDockWidget(Qt.BottomDockWidgetArea, dock)

    def log(self, msg: str) -> None:
        self.log_view.append(msg)

    def _busy(self, busy: bool, text: str = "") -> None:
        for btn in self.findChildren(QPushButton):
            btn.setEnabled(not busy)
        self.statusBar().showMessage(text or ("处理中..." if busy else "就绪"))

    def _run(self, fn: Callable[..., Any], on_done: Callable[[Any], None], *args: Any) -> None:
        self._busy(True)
        worker = Worker(fn, *args)
        self._worker = worker

        def done(result: Any) -> None:
            try:
                on_done(result)
            finally:
                self._busy(False)

        worker.succeeded.connect(done)
        worker.failed.connect(lambda err: (self.log(f"错误: {err}"), self._busy(False)))
        worker.start()

    # ---------- inventory tab ----------
    def _inventory_tab(self) -> QWidget:
        widget = QWidget()
        layout = QVBoxLayout(widget)
        layout.setContentsMargins(14, 14, 14, 14)
        layout.setSpacing(12)

        filter_box = QGroupBox("筛选")
        fl = QHBoxLayout(filter_box)
        self.name_edit = QLineEdit()
        self.name_edit.setPlaceholderText("名称包含...")
        self.name_edit.returnPressed.connect(self.apply_filter)
        self.game_combo = QComboBox()
        self.game_combo.addItem("全部游戏")
        self.rarity_combo = QComboBox()
        self.rarity_combo.addItem("全部稀有度")
        self.sellable_check = QCheckBox("仅可出售")
        self.min_price = QSpinBox()
        self.min_price.setRange(0, 100000000)
        self.min_price.setPrefix("最低¢")
        self.max_price = QSpinBox()
        self.max_price.setRange(0, 100000000)
        self.max_price.setPrefix("最高¢")
        self.max_price.setValue(100000000)
        fl.addWidget(QLabel("名称"))
        fl.addWidget(self.name_edit, 2)
        fl.addWidget(QLabel("游戏"))
        fl.addWidget(self.game_combo, 1)
        fl.addWidget(QLabel("稀有度"))
        fl.addWidget(self.rarity_combo, 1)
        fl.addWidget(self.sellable_check)
        fl.addWidget(self.min_price)
        fl.addWidget(self.max_price)
        btn = QPushButton("应用筛选")
        btn.clicked.connect(self.apply_filter)
        fl.addWidget(btn)
        layout.addWidget(filter_box)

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
        layout.addWidget(self.table)

        action_row = QHBoxLayout()
        for text, slot in [
            ("加载快照", self.load_snapshot_dialog),
            ("抓取实时库存", self.fetch_live),
            ("本机账号抓取", self.fetch_selected_account),
            ("查看重复/堆叠", self.show_duplicates),
            ("导出 CSV", self.export_csv),
        ]:
            b = QPushButton(text)
            b.clicked.connect(slot)
            action_row.addWidget(b)
        action_row.addStretch()
        self.count_label = QLabel("0 个堆叠")
        action_row.addWidget(self.count_label)
        layout.addLayout(action_row)
        return widget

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

    def set_snapshot(self, snapshot: InventorySnapshot, cache: bool = True) -> None:
        self.snapshot = snapshot
        if cache and snapshot.items and snapshot.steamid:
            try:
                snapshot_to_json(snapshot, str(cache_path(snapshot.steamid)))
            except Exception:
                pass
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
        self.log(f"已载入 {len(snapshot.items)} 个堆叠 / {snapshot.steamid or 'DEMO'}")
        self._load_icons_async(snapshot.items)

    def _load_icons_async(self, items: List[InventoryItem]) -> None:
        """Load item thumbnails in the background, then paint them in the table."""
        if self._icon_worker is not None and self._icon_worker.isRunning():
            return
        urls = sorted({i.icon_url for i in items if getattr(i, "icon_url", "")})
        missing = [u for u in urls if u not in self._icons]
        if not missing:
            self.model.set_icons(self._icons)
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
            self.log(f"已加载 {len(data)} 个物品图标")

        worker.succeeded.connect(done)
        worker.failed.connect(lambda err: self.log(f"图标加载失败: {err}"))
        worker.start()

    def apply_filter(self) -> None:
        game = None if self.game_combo.currentIndex() == 0 else self.game_combo.currentText()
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
        self.model.set_items(self.filtered)
        self.count_label.setText(
            f"{len(self.filtered)} / {len(self.snapshot.items)} 个堆叠"
        )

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
        layout.setContentsMargins(14, 14, 14, 14)
        layout.setSpacing(12)

        # KPI cards
        self.stats_labels: Dict[str, QLabel] = {}
        grid = QHBoxLayout()
        grid.setSpacing(12)
        for key, title in [
            ("total_value_cents", "总估值"),
            ("total_units", "物品总数"),
            ("sellable_units", "可出售数量"),
            ("priced_stacks", "已估价堆叠"),
        ]:
            card = QFrame()
            card.setObjectName("kpiCard")
            v = QVBoxLayout(card)
            v.setContentsMargins(16, 14, 16, 14)
            t = QLabel(title)
            t.setObjectName("kpiTitle")
            label = QLabel("-")
            label.setObjectName("kpiValue")
            v.addWidget(t)
            v.addWidget(label)
            self.stats_labels[key] = label
            grid.addWidget(card)
        layout.addLayout(grid)

        # charts row
        charts_row = QHBoxLayout()
        charts_row.setSpacing(12)
        self.game_donut = DonutChart("游戏分布")
        self.top_bar = BarChart("高价值物品 Top 10")
        charts_row.addWidget(self.game_donut, 4)
        charts_row.addWidget(self.top_bar, 6)
        layout.addLayout(charts_row, 3)

        # detail tables row
        detail = QSplitter(Qt.Horizontal)
        detail.setChildrenCollapsible(False)
        self.game_table = QTableWidget()
        self.rarity_table = QTableWidget()
        detail.addWidget(self.game_table)
        detail.addWidget(self.rarity_table)
        layout.addWidget(detail, 2)
        return widget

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

    # ---------- sell tab ----------
    def _sell_tab(self) -> QWidget:
        widget = QWidget()
        layout = QVBoxLayout(widget)
        layout.setContentsMargins(14, 14, 14, 14)
        layout.setSpacing(12)
        box = QGroupBox("出售计划参数")
        form = QFormLayout(box)
        self.mode_combo = QComboBox()
        self.mode_combo.addItems([m.value for m in PriceMode])
        self.undercut_spin = QSpinBox()
        self.undercut_spin.setRange(1, 100000)
        self.undercut_spin.setValue(1)
        self.fixed_spin = QSpinBox()
        self.fixed_spin.setRange(1, 100000000)
        self.fixed_spin.setEnabled(False)
        self.mode_combo.currentTextChanged.connect(
            lambda t: self.fixed_spin.setEnabled(t == PriceMode.FIXED.value)
        )
        self.use_sellable_only = QCheckBox("仅当前筛选中的可出售物品")
        self.use_sellable_only.setChecked(True)
        form.addRow("定价模式", self.mode_combo)
        form.addRow("压价 (¢)", self.undercut_spin)
        form.addRow("固定价 (¢)", self.fixed_spin)
        form.addRow("范围", self.use_sellable_only)
        layout.addWidget(box)

        btn_row = QHBoxLayout()
        gen = QPushButton("生成出售计划")
        gen.clicked.connect(self.generate_plan)
        dry = QPushButton("模拟执行 (dry-run)")
        dry.clicked.connect(lambda: self.execute_plan(dry_run=True))
        live = QPushButton("真实上架")
        live.clicked.connect(lambda: self.execute_plan(dry_run=False))
        btn_row.addWidget(gen)
        btn_row.addWidget(dry)
        btn_row.addWidget(live)
        layout.addLayout(btn_row)

        self.plan_model = PlanModel(self.config.currency)
        self.plan_table = QTableView()
        self.plan_table.setModel(self.plan_model)
        self.plan_table.setAlternatingRowColors(True)
        self.plan_table.horizontalHeader().setSectionResizeMode(QHeaderView.Stretch)
        layout.addWidget(self.plan_table)

        self.report_view = QTextEdit()
        self.report_view.setReadOnly(True)
        self.report_view.setPlaceholderText("执行报告显示在这里")
        layout.addWidget(self.report_view)
        return widget

    def generate_plan(self) -> None:
        source = self.filtered if self.use_sellable_only.isChecked() else self.snapshot.items
        mode = PriceMode(self.mode_combo.currentText())
        seller = BatchSeller(SteamClient(self.config))

        def build() -> List[SellPlan]:
            return seller.build_plan(
                source, mode,
                undercut_cents=self.undercut_spin.value(),
                fixed_price_cents=self.fixed_spin.value() if mode == PriceMode.FIXED else None,
            )

        self._run(build, self._on_plan)

    def _on_plan(self, plan: List[SellPlan]) -> None:
        self.plan = plan
        self.plan_model.set_plans(plan)
        total = sum(p.price_cents * p.amount for p in plan)
        self.log(f"出售计划: {len(plan)} 条, 预计收入 {money(total, self.config.currency)}")
        self.report_view.setPlainText(
            f"计划 {len(plan)} 条\n预计收入: {money(total, self.config.currency)}\n"
            "默认 dry-run。真实上架需在设置中配置 sessionid 并二次确认。"
        )

    def execute_plan(self, dry_run: bool) -> None:
        if not self.plan:
            QMessageBox.warning(self, "无计划", "请先生成出售计划。")
            return
        if not dry_run:
            if not self.config.sessionid:
                QMessageBox.warning(self, "缺少凭据", "请先在设置中填写 sessionid。")
                return
            reply = QMessageBox.question(
                self, "确认真实上架",
                f"即将真实上架 {len(self.plan)} 条物品，是否继续？",
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No,
            )
            if reply != QMessageBox.Yes:
                return
        seller = BatchSeller(SteamClient(self.config))

        def execute():
            return seller.execute(self.plan, dry_run=dry_run)

        self._run(execute, lambda report: self._on_report(report, dry_run))

    def _on_report(self, report: Any, dry_run: bool) -> None:
        data = report.to_dict()
        self.report_view.setPlainText(json.dumps(data, ensure_ascii=False, indent=2)[:8000])
        self.log(f"执行完成({'' if dry_run else '真实'}): 成功 {report.succeeded}, 失败 {report.failed}")

    # ---------- settings tab ----------
    def _settings_tab(self) -> QWidget:
        widget = QWidget()
        layout = QVBoxLayout(widget)
        layout.setContentsMargins(14, 14, 14, 14)
        layout.setSpacing(12)
        box = QGroupBox("Steam 账户与接口")
        form = QFormLayout(box)
        self.steamid_edit = QLineEdit()
        self.session_edit = QLineEdit()
        self.session_edit.setEchoMode(QLineEdit.Password)
        self.currency_combo = QComboBox()
        self.currency_combo.addItems(["USD ($)", "CNY (¥)"])
        self.appids_edit = QLineEdit()
        self.appids_edit.setPlaceholderText("730,440,570,753")
        self.delay_spin = QDoubleSpinBox()
        self.delay_spin.setRange(0.0, 30.0)
        self.delay_spin.setSingleStep(0.5)
        self.icon_spin = QSpinBox()
        self.icon_spin.setRange(48, 160)
        self.icon_spin.setSingleStep(16)
        form.addRow("SteamID64", self.steamid_edit)
        form.addRow("SessionID", self.session_edit)
        form.addRow("货币", self.currency_combo)
        form.addRow("AppIDs", self.appids_edit)
        form.addRow("出售间隔(秒)", self.delay_spin)
        form.addRow("图标尺寸", self.icon_spin)
        layout.addWidget(box)

        local_box = QGroupBox("本机已登录 Steam 账号（自动发现）")
        lv = QVBoxLayout(local_box)
        self.local_accounts_combo = QComboBox()
        self.local_accounts_combo.addItem("未检测")
        row = QHBoxLayout()
        detect = QPushButton("检测本机账号")
        detect.clicked.connect(self.detect_local_accounts)
        apply_acc = QPushButton("使用所选账号")
        apply_acc.clicked.connect(self.apply_local_account)
        grab = QPushButton("抓取所选账号库存")
        grab.clicked.connect(self.fetch_selected_account)
        row.addWidget(detect)
        row.addWidget(apply_acc)
        row.addWidget(grab)
        lv.addWidget(self.local_accounts_combo)
        lv.addLayout(row)
        layout.addWidget(local_box)

        open_browser = QPushButton("打开浏览器库存会话（可在此登录 Steam）")
        open_browser.clicked.connect(self.open_browser_session)
        layout.addWidget(open_browser)
        save = QPushButton("保存设置")
        save.clicked.connect(self.save_settings)
        layout.addWidget(save)
        note = QLabel(
            "抓取只走浏览器通道（无需 API Key / SNI / 代理设置）。\n"
            "sessionid 仅保存在本机 %APPDATA%\\SteamInventoryManager\\config.json；真实上架默认关闭。"
        )
        note.setWordWrap(True)
        layout.addWidget(note)
        layout.addStretch()
        return widget

    def _load_settings(self) -> None:
        c = self.config
        self.steamid_edit.setText(c.steamid)
        self.session_edit.setText(c.sessionid)
        self.currency_combo.setCurrentIndex(0 if c.currency == 1 else 1)
        self.appids_edit.setText(",".join(str(a) for a in c.appids))
        self.delay_spin.setValue(float(c.sell_delay_seconds))
        self.icon_spin.setValue(int(getattr(c, "icon_size", 96)))

    def save_settings(self) -> None:
        try:
            old_icon_size = self.config.icon_size
            self.config.steamid = self.steamid_edit.text().strip()
            self.config.sessionid = self.session_edit.text().strip()
            self.config.currency = 1 if self.currency_combo.currentIndex() == 0 else 23
            self.config.appids = [
                int(a.strip()) for a in self.appids_edit.text().split(",") if a.strip()
            ]
            self.config.sell_delay_seconds = self.delay_spin.value()
            self.config.icon_size = self.icon_spin.value()
            path = config_path()
            path.write_text(
                json.dumps(self.config.to_dict(), ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            self.model.currency = self.config.currency
            self.plan_model.currency = self.config.currency
            self.model.layoutChanged.emit()
            self.plan_model.layoutChanged.emit()
            self.apply_filter()
            self._refresh_stats()
            if old_icon_size != self.config.icon_size:
                self._icons.clear()
                self._load_icons_async(self.snapshot.items)
            self.log(f"设置已保存到 {path}")
            QMessageBox.information(self, "已保存", "设置已写入 config.json")
        except Exception as exc:
            QMessageBox.warning(self, "保存失败", str(exc))

    def open_browser_session(self) -> None:
        """Launch the bridge browser and show the inventory page for login."""
        if self._worker is not None and self._worker.isRunning():
            QMessageBox.information(self, "请稍候", "上一个任务还在运行中。")
            return

        def _open() -> str:
            from .browser_bridge import BrowserBridge

            bridge = BrowserBridge(
                port=getattr(self.config, "browser_port", 9223),
                headless=getattr(self.config, "browser_headless", False),
            )
            bridge.open_inventory(self.steamid_edit.text().strip() or self.config.steamid)
            self._browser_bridge = bridge
            return "浏览器库存会话已打开；如需访问私密库存，请在该窗口登录 Steam。"

        self.log("正在打开浏览器库存会话…")
        self._worker = Worker(_open)
        self._worker.succeeded.connect(lambda msg: self.log(str(msg)))
        self._worker.failed.connect(lambda err: self.log(f"打开浏览器失败: {err}"))
        self._worker.start()

    # ---------- local Steam accounts ----------
    def detect_local_accounts(self) -> None:
        accounts = list_local_accounts()
        self.local_accounts_combo.clear()
        if not accounts:
            self.local_accounts_combo.addItem("未检测到本机 Steam 账号")
            self.log("未检测到本机 Steam 账号（未安装 Steam 或未登录过）")
            return
        for account in accounts:
            self.local_accounts_combo.addItem(account.label, account.steamid)
        current = accounts[0]
        self.local_accounts_combo.setCurrentIndex(0)
        self.log(
            f"检测到 {len(accounts)} 个本机账号；当前自动登录: {current.label}"
        )
        QMessageBox.information(
            self, "检测完成",
            f"检测到 {len(accounts)} 个本机 Steam 账号。\n"
            f"当前自动登录: {current.label}\n\n"
            "选择账号后点「使用所选账号」填入 SteamID64，或直接点「抓取所选账号库存」。",
        )

    def _selected_steamid(self) -> Optional[str]:
        idx = self.local_accounts_combo.currentIndex()
        if idx < 0:
            return None
        data = self.local_accounts_combo.itemData(idx)
        return str(data) if data else None

    def apply_local_account(self) -> None:
        steamid = self._selected_steamid()
        if not steamid:
            QMessageBox.warning(self, "未选择账号", "请先点「检测本机账号」并选择一个账号。")
            return
        self.steamid_edit.setText(steamid)
        self.save_settings()
        self.log(f"已填入本机账号 SteamID64: {steamid}")

    def fetch_selected_account(self) -> None:
        steamid = self._selected_steamid()
        if not steamid:
            QMessageBox.warning(self, "未选择账号", "请先点「检测本机账号」并选择一个账号。")
            return
        self.steamid_edit.setText(steamid)
        self.config.steamid = steamid
        self.log(f"开始抓取所选账号库存: {steamid}")
        self._fetch_graceful()

    def _fetch_graceful(self) -> None:
        """Fetch live inventory via the browser channel."""
        self._busy(True)
        worker = Worker(SteamClient(self.config).fetch_all)
        self._worker = worker

        def done(snapshot: InventorySnapshot) -> None:
            try:
                self.set_snapshot(snapshot)
            finally:
                self._busy(False)

        def failed(err: str) -> None:
            self._busy(False)
            self.log(f"错误: {err}")
            QMessageBox.warning(
                self, "抓取失败",
                f"{err}\n\n请稍后重试；也可手动加载之前保存的快照 JSON。",
            )

        worker.succeeded.connect(done)
        worker.failed.connect(failed)
        worker.start()

    # ---------- actions ----------
    def load_snapshot_dialog(self) -> None:
        path, _ = QFileDialog.getOpenFileName(self, "选择快照 JSON", "", "JSON (*.json)")
        if path:
            try:
                self.set_snapshot(load_snapshot(path))
            except Exception as exc:
                QMessageBox.warning(self, "加载失败", str(exc))

    def fetch_live(self) -> None:
        if not self.config.steamid:
            QMessageBox.warning(self, "缺少 SteamID", "请先在设置中填写 SteamID64。")
            return
        self._fetch_graceful()

    def export_csv(self) -> None:
        path, _ = QFileDialog.getSaveFileName(self, "导出 CSV", "inventory.csv", "CSV (*.csv)")
        if path:
            n = items_to_csv(self.filtered or self.snapshot.items, path)
            self.log(f"已导出 {n} 行到 {path}")

    def export_snapshot(self) -> None:
        path, _ = QFileDialog.getSaveFileName(
            self, "导出快照", "inventory_snapshot.json", "JSON (*.json)"
        )
        if path:
            snapshot_to_json(self.snapshot, path)
            self.log(f"已导出快照到 {path}")

    def _about(self) -> None:
        QMessageBox.about(
            self, "关于",
            "Steam Inventory Manager GUI\n\n"
            "库存查询 / 筛选 / 统计估值 / 批量出售辅助。\n"
            "真实出售默认关闭，请自行遵守 Steam 服务条款。",
        )


def main() -> int:
    app = QApplication(sys.argv)
    window = MainWindow()
    window.show()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
