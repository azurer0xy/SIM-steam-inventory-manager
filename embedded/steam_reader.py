#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""内嵌浏览器批量出售工具 —— 不用插件、独立 exe。

Python 只做极简外壳：开一个内嵌 Chromium 加载 Steam，页面就绪后注入
engine.js。全部业务逻辑（库存/定价/上架/重试）都在页面内 JS 里执行，
与 SEE / SIH 插件环境等价。没有任何业务桥接层。

运行 : python steam_reader.py            （左侧登录 Steam 后操作右侧）
打包 : pyinstaller -F -w --add-data "engine.js;." steam_reader.py
"""
import sys
import json
import os
from PySide6.QtWidgets import (QApplication, QMainWindow, QWidget, QSplitter,
                               QVBoxLayout, QHBoxLayout, QLabel, QPushButton,
                               QTextEdit, QComboBox, QSpinBox, QCheckBox)
from PySide6.QtWebEngineWidgets import QWebEngineView
from PySide6.QtCore import Qt, QTimer

HERE = __import__("pathlib").Path(__file__).resolve().parent
ENGINE_JS = (HERE / "engine.js").read_text(encoding="utf-8")

# 常用游戏: 名称 -> (appid, contextid)
GAMES = {
    "CS2 (730/2)": ("730", "2"),
    "Dota 2 (570/2)": ("570", "2"),
    "TF2 (440/2)": ("440", "2"),
    "Steam 卡牌 (753/6)": ("753", "6"),
}

# 注入到页面：定义 window.__logs 供 JS 累加日志（仅此一个回显通道，无业务逻辑）
BRIDGE_JS = r"""
window.__logs = [];
window.__log = function(msg) { window.__logs.push(String(msg)); };
"""


class Win(QMainWindow):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("Steam 内嵌批量出售（无需插件）")
        self.resize(1280, 820)
        self.engine_ready = False
        self.items = []

        # ---- 左侧：内嵌浏览器 ----
        self.view = QWebEngineView()
        self.view.load("https://steamcommunity.com/market/")
        try:
            self.view.settings().setAttribute(
                __import__("PySide6.QtWebEngineCore", fromlist=["QWebEngineSettings"])
                .QWebEngineSettings.WebAttribute.JavascriptEnabled, True)
        except Exception:
            pass
        self.view.loadFinished.connect(self.on_page_loaded)

        # ---- 右侧：控制面板 ----
        panel = QWidget()
        lay = QVBoxLayout(panel)

        self.lbl_status = QLabel("状态：页面加载中…")
        lay.addWidget(self.lbl_status)

        row1 = QHBoxLayout()
        self.cmb_game = QComboBox()
        self.cmb_game.addItems(list(GAMES))
        self.btn_status = QPushButton("检查登录")
        self.btn_load = QPushButton("抓取库存")
        row1.addWidget(QLabel("游戏:"))
        row1.addWidget(self.cmb_game)
        row1.addWidget(self.btn_status)
        row1.addWidget(self.btn_load)
        lay.addLayout(row1)

        row2 = QHBoxLayout()
        self.btn_price = QPushButton("抓取底价")
        self.chk_undercut = QPushButton("定价参数↓")
        self.spin_undercut = QSpinBox()
        self.spin_undercut.setPrefix("压价 ")
        self.spin_undercut.setMaximum(100000)
        self.spin_undercut.setValue(1)
        self.spin_min = QSpinBox()
        self.spin_min.setPrefix("最低到手 ")
        self.spin_min.setMaximum(100000)
        self.spin_min.setValue(0)
        row2.addWidget(self.btn_price)
        row2.addWidget(self.spin_undercut)
        row2.addWidget(self.spin_min)
        lay.addLayout(row2)

        self.btn_sell = QPushButton("▶ 批量出售（按当前压价/底价）")
        lay.addWidget(self.btn_sell)

        tip = QLabel("价格单位=钱包最小单位(分)。压价=在“到手价”基础上减多少分；"
                     "最低到手=低于此价不卖。上架提交的是到手价，Steam 自动加手续费显示给买家。")
        tip.setWordWrap(True)
        lay.addWidget(tip)

        self.log = QTextEdit()
        self.log.setReadOnly(True)
        lay.addWidget(self.log)

        sp = QSplitter(Qt.Horizontal)
        sp.addWidget(self.view)
        sp.addWidget(panel)
        sp.setStretchFactor(0, 3)
        sp.setStretchFactor(1, 2)
        self.setCentralWidget(sp)

        self.btn_status.clicked.connect(self.check_status)
        self.btn_load.clicked.connect(self.load_inventory)
        self.btn_price.clicked.connect(self.fetch_prices)
        self.btn_sell.clicked.connect(self.batch_sell)

        # 定时检查引擎是否注入成功 + 拉取 JS 日志
        self._inject_timer = QTimer(self)
        self._inject_timer.timeout.connect(self.try_inject)
        self._inject_timer.start(1000)
        self._log_timer = QTimer(self)
        self._log_timer.timeout.connect(self.pull_logs)
        self._log_timer.start(300)
        self._last_log_count = 0

    # ---------- 注入 ----------
    def on_page_loaded(self, ok):
        if ok:
            self.append("页面已加载，正在注入引擎…")

    def try_inject(self):
        if self.engine_ready:
            self._inject_timer.stop()
            return
        # 只在 steamcommunity 域注入
        self.view.page().runJavaScript(
            "location.hostname",
            lambda host: self._do_inject() if host and "steamcommunity.com" in host else None,
        )

    def _do_inject(self):
        self.view.page().runJavaScript(BRIDGE_JS)
        self.view.page().runJavaScript(ENGINE_JS)
        self.view.page().runJavaScript(
            "!!window.SteamSeller",
            lambda ok: self._on_engine(ok),
        )

    def _on_engine(self, ok):
        if ok:
            self.engine_ready = True
            self.lbl_status.setText("状态：引擎就绪 ✅")
            self.append("引擎注入成功（steamcommunity.com 同源环境）")
            self.check_status()
        else:
            self.append("引擎注入失败，等待页面刷新后重试…")

    def pull_logs(self):
        def done(r):
            try:
                logs = json.loads(r) if isinstance(r, str) else (r or [])
            except Exception:
                return
            if len(logs) > self._last_log_count:
                for msg in logs[self._last_log_count:]:
                    self.append(msg)
                self._last_log_count = len(logs)
        self.view.page().runJavaScript("JSON.stringify(window.__logs || [])", done)

    # ---------- 调用引擎 ----------
    def _call(self, js, cb):
        if not self.engine_ready:
            self.append("引擎未就绪，请先等待登录/页面加载完成")
            return
        self.view.page().runJavaScript(js, cb)

    def check_status(self):
        def done(r):
            try:
                d = json.loads(r) if isinstance(r, str) else r
            except Exception:
                self.append("状态解析失败: " + str(r)); return
            if d.get("logged_in"):
                self.lbl_status.setText(
                    f"状态：已登录 ✅ | {d.get('currency')} | steamid {d.get('steamid')}"
                )
                self.append(f"已登录，钱包币种 {d.get('currency')}，session 正常")
            else:
                self.lbl_status.setText("状态：未登录 ⚠️ 请在左侧登录 Steam")
                self.append("未登录：请在左侧内嵌页面登录 Steam")
        self._call("JSON.stringify(window.SteamSeller.status())", done)

    def load_inventory(self):
        appid, ctx = GAMES[self.cmb_game.currentText()]
        self.append(f"正在抓取库存 {appid}/{ctx} …")
        def done(r):
            try:
                self.items = json.loads(r) if isinstance(r, str) else r
            except Exception:
                self.append("库存解析失败: " + str(r)); return
            self.append(f"抓到 {len(self.items)} 件可售物品")
        self._call(f"JSON.stringify(window.SteamSeller.loadInventory('{appid}','{ctx}'))", done)

    def fetch_prices(self):
        if not self.items:
            self.append("请先抓取库存"); return
        self.append(f"正在抓取 {len(self.items)} 件物品底价…")
        js = "JSON.stringify(window.SteamSeller.fetchPrices(window.__items, 4))"
        self.view.page().runJavaScript("null")  # noop
        self.view.page().runJavaScript(
            f"window.__items = {json.dumps(self.items, ensure_ascii=False)}; 'ok'"
        )
        def done(r):
            try:
                self.items = json.loads(r) if isinstance(r, str) else r
            except Exception:
                self.append("底价解析失败: " + str(r)); return
            priced = sum(1 for i in self.items if i.get("lowest"))
            self.append(f"底价抓取完成：{priced}/{len(self.items)} 件有市场底价")
        self._call(js, done)

    def batch_sell(self):
        if not self.items:
            self.append("请先抓取库存"); return
        undercut = self.spin_undercut.value()
        min_received = self.spin_min.value()
        self.view.page().runJavaScript(
            f"window.__items = {json.dumps(self.items, ensure_ascii=False)}; 'ok'"
        )
        self.append(f"开始批量出售：压价 {undercut} 分，最低到手 {min_received} 分")
        js = (
            "JSON.stringify(window.SteamSeller.sell(window.__items, {"
            f"priceMode:'undercut', undercut:{undercut}, minReceived:{min_received}, "
            "onProgress:function(done,total,rec){"
            "window.__log(done+'/'+total+' '+rec.name+' '+(rec.ok?'✅成功':'❌ '+rec.error));}"
            "}))"
        )
        def done(r):
            try:
                rep = json.loads(r) if isinstance(r, str) else r
            except Exception:
                self.append("出售结果解析失败: " + str(r)); return
            self.append(f"完成：成功 {rep['success']} / 失败 {rep['failed']} / 跳过 {rep['skipped']}"
                        + ("（已中止）" if rep.get("aborted") else ""))
        self._call(js, done)

    def append(self, text):
        self.log.append(text)


def main():
    sys.argv.append("--no-sandbox")
    app = QApplication(sys.argv)
    w = Win()
    w.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
