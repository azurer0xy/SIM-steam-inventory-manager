#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""内嵌浏览器批量出售工具 —— 不用插件、独立 exe。

Python 只做极简外壳：开一个内嵌 Chromium 加载 Steam，在 steamcommunity 域
页面就绪后注入 engine.js。全部业务逻辑（库存/定价/上架/重试）都在页面内
JS 里执行，与 SEE / SIH 插件环境等价。没有业务桥接层。

运行 : python steam_reader.py            （左侧登录 Steam 后操作右侧）
打包 : python build_exe.py               （见同目录 build_exe.py，含 Windows/macOS）
"""
import sys
import json
from pathlib import Path

from PySide6.QtWidgets import (
    QApplication, QMainWindow, QWidget, QSplitter, QVBoxLayout, QHBoxLayout,
    QLabel, QPushButton, QTextEdit, QComboBox, QSpinBox, QMessageBox,
)
from PySide6.QtWebEngineWidgets import QWebEngineView
from PySide6.QtWebEngineCore import QWebEngineSettings
from PySide6.QtCore import Qt, QTimer


def resource_path(name):
    """兼容 PyInstaller onefile（解包到 _MEIPASS）与源码运行。"""
    base = getattr(sys, "_MEIPASS", None) or str(Path(__file__).resolve().parent)
    return Path(base) / name


ENGINE_JS = resource_path("engine.js").read_text(encoding="utf-8")

GAMES = {
    "CS2 (730/2)": ("730", "2"),
    "Dota 2 (570/2)": ("570", "2"),
    "TF2 (440/2)": ("440", "2"),
    "Steam 卡牌 (753/6)": ("753", "6"),
}

# 仅在页面内定义日志累加通道（无业务逻辑）
BRIDGE_JS = "window.__logs=window.__logs||[];window.__log=function(m){window.__logs.push(String(m));};"


def fmt(cents, cur):
    """最小单位(分) -> 展示字符串。"""
    try:
        sym = {"18": "₴", "1": "$", "3": "€", "22": "¥", "8": "¥"}.get(str(cur), "")
        return f"{sym}{cents / 100:.2f}"
    except Exception:
        return str(cents)


class Win(QMainWindow):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("Steam 内嵌批量出售（无需插件）")
        self.resize(1320, 860)
        self.engine_ready = False
        self.injecting = False
        self.items = []
        self.currency = "18"
        self.selling = False

        # ---- 左侧：内嵌浏览器 ----
        self.view = QWebEngineView()
        self.view.settings().setAttribute(QWebEngineSettings.WebAttribute.JavascriptEnabled, True)
        self.view.load("https://steamcommunity.com/market/")
        self.view.urlChanged.connect(self.on_url_changed)
        self.view.loadFinished.connect(self.on_page_loaded)

        # ---- 右侧：控制面板 ----
        panel = QWidget()
        lay = QVBoxLayout(panel)

        self.lbl_status = QLabel("状态：页面加载中…")
        lay.addWidget(self.lbl_status)

        row1 = QHBoxLayout()
        self.cmb_game = QComboBox()
        self.cmb_game.addItems(list(GAMES))
        row1.addWidget(QLabel("游戏:"))
        row1.addWidget(self.cmb_game)
        row1.addWidget(self._btn("检查登录", self.check_status))
        row1.addWidget(self._btn("抓取库存", self.load_inventory))
        lay.addLayout(row1)

        row2 = QHBoxLayout()
        row2.addWidget(self._btn("抓取底价", self.fetch_prices))
        row2.addWidget(self._btn("预览定价", self.preview))
        self.spin_undercut = QSpinBox()
        self.spin_undercut.setPrefix("压价 ")
        self.spin_undercut.setMaximum(1000000)
        self.spin_undercut.setValue(1)
        self.spin_min = QSpinBox()
        self.spin_min.setPrefix("最低到手 ")
        self.spin_min.setMaximum(1000000)
        self.spin_min.setValue(0)
        row2.addWidget(self.spin_undercut)
        row2.addWidget(self.spin_min)
        lay.addLayout(row2)

        row3 = QHBoxLayout()
        self.btn_sell = self._btn("▶ 批量出售", self.batch_sell)
        self.btn_stop = self._btn("■ 停止", self.stop_sell)
        self.btn_stop.setEnabled(False)
        row3.addWidget(self.btn_sell)
        row3.addWidget(self.btn_stop)
        lay.addLayout(row3)

        tip = QLabel(
            "单位=钱包最小单位(分)。压价=在到手价基础上减多少分；最低到手=低于此价不卖。"
            "上架提交到手价，Steam 自动加手续费显示给买家。"
            "登录跳转后回到 Steam 页面会自动重新注入引擎。"
        )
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

        # 日志拉取定时器
        self._last_log_count = 0
        self._log_timer = QTimer(self)
        self._log_timer.timeout.connect(self.pull_logs)
        self._log_timer.start(300)

    def _btn(self, text, slot):
        b = QPushButton(text)
        b.clicked.connect(slot)
        return b

    # ---------- 注入（页面切换后自动重新注入） ----------
    def on_url_changed(self, url):
        host = url.host() or ""
        if "steamcommunity.com" not in host:
            if self.engine_ready:
                self.append(f"已离开 Steam 域（{host}），引擎暂时不可用")
            self.engine_ready = False

    def on_page_loaded(self, ok):
        if not ok:
            return
        self.view.page().runJavaScript("location.hostname", self._maybe_inject)

    def _maybe_inject(self, host):
        if not host or "steamcommunity.com" not in host:
            return
        self.view.page().runJavaScript("!!window.SteamSeller", lambda ready: (
            self._on_engine(True) if ready else self._inject_now()
        ))

    def _inject_now(self):
        if self.injecting:
            return
        self.injecting = True
        self.append("正在注入引擎…")
        self.view.page().runJavaScript(BRIDGE_JS)
        self.view.page().runJavaScript(ENGINE_JS)
        self.view.page().runJavaScript("!!window.SteamSeller", self._on_engine)
        self.injecting = False

    def _on_engine(self, ok):
        if not ok:
            self.append("引擎注入失败，刷新页面后重试")
            return
        self.engine_ready = True
        self._last_log_count = 0  # 新页面日志从零开始
        self.lbl_status.setText("状态：引擎就绪 ✅")
        self.append("引擎就绪（Steam 同源环境）")
        self._call("JSON.stringify(window.SteamSeller.meta)", self._on_meta)
        self.check_status()

    def _on_meta(self, r):
        try:
            m = json.loads(r) if isinstance(r, str) else r
            self.currency = str(m.get("currency_code", "18"))
            self.append(f"钱包：{m.get('currency_name')} | "
                        f"{'round' if m.get('use_round') else 'floor'} 手续费规则 | "
                        f"手续费 {m.get('fee_percent', 0) * 100:.0f}% + 发行商 {m.get('publisher_fee', 0) * 100:.0f}%")
        except Exception:
            pass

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
        self.view.page().runJavaScript("JSON.stringify(window.__logs||[])", done)

    def _call(self, js, cb):
        if not self.engine_ready:
            self.append("引擎未就绪：请确认左侧已登录 Steam 且停留在 steamcommunity.com 页面")
            return False
        self.view.page().runJavaScript(js, cb)
        return True

    def _set_items_js(self):
        self.view.page().runJavaScript(
            f"window.__items={json.dumps(self.items, ensure_ascii=False)};'ok'"
        )

    def _sell_opts_js(self):
        return (f"priceMode:'undercut',undercut:{self.spin_undercut.value()},"
                f"minReceived:{self.spin_min.value()}")

    # ---------- 功能 ----------
    def check_status(self):
        def done(r):
            try:
                d = json.loads(r) if isinstance(r, str) else r
            except Exception:
                self.append("状态解析失败: " + str(r)); return
            if d.get("logged_in"):
                self.lbl_status.setText(
                    f"状态：已登录 ✅ | {d.get('currency')} | steamid {d.get('steamid')}")
                self.append(f"已登录，钱包 {d.get('currency')}，session 正常")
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
            self.append(f"抓到 {len(self.items)} 件可售物品（已过滤不可上架物品）")
        self._call(f"JSON.stringify(window.SteamSeller.loadInventory('{appid}','{ctx}'))", done)

    def fetch_prices(self):
        if not self.items:
            self.append("请先抓取库存"); return
        self.append(f"正在抓取 {len(self.items)} 件底价（并发 4）…")
        self._set_items_js()
        def done(r):
            try:
                self.items = json.loads(r) if isinstance(r, str) else r
            except Exception:
                self.append("底价解析失败: " + str(r)); return
            priced = sum(1 for i in self.items if i.get("lowest"))
            self.append(f"底价完成：{priced}/{len(self.items)} 件有市场价")
        self._call("JSON.stringify(window.SteamSeller.fetchPrices(window.__items,4))", done)

    def preview(self):
        if not self.items:
            self.append("请先抓取库存和底价"); return
        self._set_items_js()
        def done(r):
            try:
                plans = json.loads(r) if isinstance(r, str) else r
            except Exception:
                self.append("预览解析失败: " + str(r)); return
            ok = [p for p in plans if p.get("ok")]
            bad = [p for p in plans if not p.get("ok")]
            total_recv = sum(p["received"] * p["amount"] for p in ok)
            total_list = sum(p["listing"] * p["amount"] for p in ok)
            lines = [f"预览：{len(ok)} 件可上架 / {len(bad)} 件跳过",
                     f"预计到手合计 {fmt(total_recv, self.currency)} | "
                     f"买家挂牌合计 {fmt(total_list, self.currency)}"]
            for p in ok[:8]:
                lines.append(f"  · {p['name']} ×{p['amount']}: "
                             f"到手 {fmt(p['received'], self.currency)} / "
                             f"买家 {fmt(p['listing'], self.currency)}")
            if len(ok) > 8:
                lines.append(f"  … 另有 {len(ok) - 8} 件")
            for p in bad[:5]:
                lines.append(f"  ✗ {p['name']}: {p['error']}")
            self.append("\n".join(lines))
        self._call(f"JSON.stringify(window.SteamSeller.plan(window.__items,{{{self._sell_opts_js()}}}))", done)

    def batch_sell(self):
        if not self.items:
            self.append("请先抓取库存和底价"); return
        if self.selling:
            self.append("正在出售中，如需停止请点「停止」"); return
        self._set_items_js()
        self.selling = True
        self.btn_sell.setEnabled(False)
        self.btn_stop.setEnabled(True)
        self.append(f"开始批量出售：压价 {self.spin_undercut.value()} 分，"
                    f"最低到手 {self.spin_min.value()} 分")
        js = (
            "JSON.stringify(window.SteamSeller.sell(window.__items,{"
            + self._sell_opts_js() + ","
            "onProgress:function(d,t,rec){"
            "window.__log(d+'/'+t+' '+(rec.name||'')+' '+(rec.ok?'✅成功':'❌ '+(rec.error||'')));}"
            "}))"
        )
        def done(r):
            self.selling = False
            self.btn_sell.setEnabled(True)
            self.btn_stop.setEnabled(False)
            try:
                rep = json.loads(r) if isinstance(r, str) else r
            except Exception:
                self.append("出售结果解析失败: " + str(r)); return
            self.append(f"完成：成功 {rep['success']} / 失败 {rep['failed']} / "
                        f"跳过 {rep['skipped']}" + ("（已中止）" if rep.get("aborted") else ""))
        self._call(js, done)

    def stop_sell(self):
        self.view.page().runJavaScript("window.SteamSeller&&window.SteamSeller.stop()")
        self.append("已发送停止请求，将在当前物品完成后中止…")

    def append(self, text):
        self.log.append(str(text))

    def closeEvent(self, event):
        if self.selling:
            reply = QMessageBox.question(
                self, "正在出售", "批量出售正在进行，确定退出吗？",
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No)
            if reply != QMessageBox.Yes:
                event.ignore()
                return
            self.view.page().runJavaScript("window.SteamSeller&&window.SteamSeller.stop()")
        event.accept()


def main():
    sys.argv.append("--no-sandbox")
    app = QApplication(sys.argv)
    w = Win()
    w.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
