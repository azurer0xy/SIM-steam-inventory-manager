"""Steam-inspired dark theme QSS for the desktop GUI."""

DARK_QSS = """
* { font-family: "Segoe UI", "Microsoft YaHei", sans-serif; font-size: 12px; }
QMainWindow, QWidget#centralwidget { background: #1b2838; }
QWidget { background: transparent; color: #c7d5e0; }

QMenuBar { background: #171a21; color: #c7d5e0; border-bottom: 1px solid #2a475e; }
QMenuBar::item { padding: 6px 12px; }
QMenuBar::item:selected { background: #2a475e; color: #ffffff; }
QMenu { background: #171a21; color: #c7d5e0; border: 1px solid #2a475e; }
QMenu::item { padding: 6px 24px; }
QMenu::item:selected { background: #66c0f4; color: #0d1b26; }

QTabWidget::pane { border: 1px solid #2a475e; background: #1b2838; border-radius: 6px; }
QTabBar::tab {
    background: #16202d; color: #8fa8bd; padding: 10px 22px;
    border: 1px solid #2a475e; border-bottom: none;
    border-top-left-radius: 6px; border-top-right-radius: 6px;
    margin-right: 2px;
}
QTabBar::tab:selected { background: #2a475e; color: #ffffff; border-bottom: 2px solid #66c0f4; }
QTabBar::tab:hover:!selected { background: #1f3245; color: #d6e6f2; }

QGroupBox {
    background: #16202d; border: 1px solid #2a475e; border-radius: 8px;
    margin-top: 14px; padding: 14px 12px 10px 12px; font-weight: 600;
}
QGroupBox::title {
    subcontrol-origin: margin; left: 14px; top: 2px; padding: 2px 8px;
    color: #66c0f4; background: #16202d;
}

QLabel { color: #c7d5e0; }
QLabel#chartTitle { color: #66c0f4; font-weight: 700; font-size: 13px; }
QLabel#kpiValue { color: #ffffff; font-size: 26px; font-weight: 700; }
QLabel#kpiTitle { color: #8fa8bd; font-size: 11px; }
QFrame#chartCard, QFrame#kpiCard {
    background: #16202d; border: 1px solid #2a475e; border-radius: 8px;
}

QLineEdit, QSpinBox, QDoubleSpinBox, QComboBox {
    background: #0f1a26; border: 1px solid #2a475e; border-radius: 5px;
    padding: 6px 8px; color: #e5f2fb; selection-background-color: #1a9fff;
}
QLineEdit:focus, QSpinBox:focus, QDoubleSpinBox:focus, QComboBox:focus {
    border: 1px solid #66c0f4;
}
QLineEdit::placeholder { color: #5d7387; }
QComboBox::drop-down { border: none; width: 20px; }
QComboBox QAbstractItemView {
    background: #16202d; color: #c7d5e0; border: 1px solid #2a475e;
    selection-background-color: #2a475e;
}
QCheckBox { spacing: 8px; color: #c7d5e0; }
QCheckBox::indicator {
    width: 16px; height: 16px; border-radius: 3px;
    border: 1px solid #2a475e; background: #0f1a26;
}
QCheckBox::indicator:checked { background: #66c0f4; border: 1px solid #66c0f4; }

QPushButton {
    background: #2a475e; color: #e5f2fb; border: 1px solid #3d6483;
    border-radius: 5px; padding: 7px 16px; min-height: 18px;
}
QPushButton:hover { background: #385f7d; border: 1px solid #66c0f4; }
QPushButton:pressed { background: #1a9fff; color: #0d1b26; }
QPushButton:disabled { background: #1a2734; color: #5d7387; border: 1px solid #24384a; }

QTableView, QTableWidget {
    background: #0f1a26; alternate-background-color: #14202e;
    border: 1px solid #2a475e; border-radius: 6px;
    gridline-color: #1e3042; selection-background-color: #2a475e;
    selection-color: #ffffff;
}
QHeaderView::section {
    background: #2a475e; color: #c7d5e0; padding: 7px 8px;
    border: none; border-right: 1px solid #1b2838; font-weight: 600;
}
QTableCornerButton::section { background: #2a475e; border: none; }

QTextEdit {
    background: #0f1a26; color: #b8cbdb; border: 1px solid #2a475e;
    border-radius: 6px; padding: 8px;
}
QDockWidget { background: #16202d; titlebar-close-icon: none; }
QDockWidget::title {
    background: #2a475e; color: #c7d5e0; padding: 6px 10px; font-weight: 600;
}
QStatusBar { background: #171a21; color: #8fa8bd; border-top: 1px solid #2a475e; }
QSplitter::handle { background: #2a475e; width: 3px; height: 3px; }
QScrollBar:vertical { background: #0f1a26; width: 12px; margin: 0; }
QScrollBar::handle:vertical { background: #2a475e; border-radius: 6px; min-height: 24px; }
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height: 0; }
QScrollBar:horizontal { background: #0f1a26; height: 12px; }
QScrollBar::handle:horizontal { background: #2a475e; border-radius: 6px; min-width: 24px; }
QScrollBar::add-line:horizontal, QScrollBar::sub-line:horizontal { width: 0; }
QToolTip { background: #101d2a; color: #e5f2fb; border: 1px solid #66c0f4; padding: 4px; }
"""
