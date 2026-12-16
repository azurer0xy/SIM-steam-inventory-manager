"""Modern dark product theme for the Steam inventory desktop GUI."""

DARK_QSS = """
* {
    font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    font-size: 13px;
}

QMainWindow {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:1,
        stop:0 #07101C, stop:0.55 #0B1727, stop:1 #0F2436);
}
QWidget { background: #0B1727; color: #D7E5F1; }
QWidget#centralwidget, QFrame#contentShell, QStackedWidget { background: #0B1727; }

/* Every framed surface is softly rounded: no hard dark squares. */
QFrame {
    border-radius: 18px;
}

QStatusBar {
    background: #0A1422;
    color: #7F98AE;
    border-top: 1px solid #1B344B;
    padding: 2px 10px;
}

QFrame#topBar {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
        stop:0 #0B1929, stop:1 #102A3D);
    border-bottom: 1px solid #1D3A52;
}
QFrame#sidebar {
    background: qlineargradient(x1:0, y1:0, x2:0, y2:1,
        stop:0 #0B1726, stop:1 #081320);
    border-right: 1px solid #1B344B;
}
QFrame#contentShell { background: #0B1727; }
QFrame#pageHeader {
    background: #0B1727;
    border-bottom: 1px solid #1A3147;
}
QFrame#panel, QFrame#kpiCard, QFrame#chartCard, QFrame#heroCard {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:1,
        stop:0 #132437, stop:1 #0F1D2E);
    border: 1px solid #2A4A66;
    border-radius: 18px;
}
QFrame#heroCard {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:1,
        stop:0 #12283C, stop:1 #0B1C2C);
    border: 1px solid #2A5C7D;
}
/* Hint strips are text with a slim accent line, not filled color blocks. */
QFrame#noteCard {
    background: transparent;
    border: none;
    border-left: 3px solid #2A5C7D;
    border-radius: 0;
}

/* Labels inherit QWidget's solid background unless reset — keep them transparent
   so text never renders as a stray filled rectangle on top of a panel. */
QLabel { background: transparent; border: none; }

QLabel#brandTitle { color: #F2F8FD; font-size: 18px; font-weight: 700; }
QLabel#brandSubtitle { color: #6FA8CC; font-size: 11px; letter-spacing: 1px; }
QLabel#pageTitle { color: #F3F9FF; font-size: 22px; font-weight: 700; }
QLabel#pageSubtitle { color: #7F9BB2; font-size: 12px; }
QLabel#sectionTitle { color: #9FC6E0; font-size: 13px; font-weight: 700; }
QLabel#kpiTitle { color: #7F9BB2; font-size: 12px; }
QLabel#chartTitle { color: #9FC6E0; font-size: 13px; font-weight: 700; }
QLabel#kpiValue { color: #FFFFFF; font-size: 28px; font-weight: 700; }
QLabel#kpiAccent { color: #66C0F4; font-size: 28px; font-weight: 700; }
QLabel#price { color: #FFB454; font-size: 18px; font-weight: 700; }
QLabel#muted { color: #7691A7; }
QLabel#statusPill {
    background: transparent;
    color: #8FD6FF;
    border: none;
    padding: 2px 0;
}
QLabel#statusPillOk {
    background: transparent;
    color: #76E2A5;
    border: none;
    padding: 2px 0;
}
QLabel#badge {
    background: transparent;
    color: #9FC6E0;
    border: none;
    padding: 2px 0;
}
QLabel#emptyTitle { color: #E7F3FB; font-size: 17px; font-weight: 700; }
QLabel#emptyHint { color: #7893A9; font-size: 12px; }

QPushButton {
    background: qlineargradient(x1:0, y1:0, x2:0, y2:1,
        stop:0 #1B344A, stop:1 #152A3D);
    color: #DCEBF6;
    border: 1px solid #2A4A65;
    border-radius: 9px;
    padding: 8px 15px;
    min-height: 18px;
    icon-spacing: 8px;
}
QPushButton:hover {
    background: qlineargradient(x1:0, y1:0, x2:0, y2:1,
        stop:0 #244561, stop:1 #1B344A);
    border: 1px solid #4E8CB2;
    color: #FFFFFF;
}
QPushButton:pressed { background: #123249; border: 1px solid #66C0F4; }
QPushButton:disabled { background: #101D2A; color: #566D80; border: 1px solid #1C3144; }

QPushButton#navButton {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 12px;
    padding: 12px 14px;
    text-align: left;
    color: #8FA8BD;
    font-size: 14px;
    font-weight: 600;
}
QPushButton#navButton:hover { background: #12283B; border: 1px solid #244761; color: #DCEBF6; }
QPushButton#navButton:checked {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
        stop:0 #163B57, stop:1 #102A3D);
    border: 1px solid #3B7EA6;
    color: #FFFFFF;
}
QPushButton#navButton:checked::item { left: 8px; }

/* Game category tabs — Steam-style horizontal inventory strip. */
QPushButton#gameTab {
    background: #14283A;
    border: 1px solid #2A4A65;
    border-radius: 10px;
    padding: 8px 12px;
    color: #9FBBD1;
    font-size: 12px;
    text-align: center;
}
QPushButton#gameTab:hover { background: #1B3A52; border: 1px solid #4E8CB2; color: #E4F1FB; }
QPushButton#gameTab:checked {
    background: #1E4A66;
    border: 1px solid #66C0F4;
    color: #FFFFFF;
    font-weight: 700;
}

QPushButton#primaryButton {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
        stop:0 #1A9FFF, stop:1 #66C0F4);
    color: #061523;
    border: 1px solid #7AD0FF;
    border-radius: 10px;
    padding: 9px 18px;
    font-weight: 700;
}
QPushButton#primaryButton:hover { background: #7ED4FF; color: #04111D; }
QPushButton#primaryButton:pressed { background: #1489DC; }

QPushButton#ghostButton {
    background: transparent;
    border: 1px solid #2A4A65;
    color: #A9C5DA;
}
QPushButton#ghostButton:hover { background: #142B3F; color: #FFFFFF; }

QPushButton#segmentButton {
    background: #101F2F;
    border: 1px solid #25425C;
    border-radius: 8px;
    padding: 6px 12px;
    color: #8FA8BD;
}
QPushButton#segmentButton:checked {
    background: #1A9FFF;
    border: 1px solid #66C0F4;
    color: #061523;
    font-weight: 700;
}

QPushButton#dangerButton {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
        stop:0 #F0A23B, stop:1 #FFC46B);
    color: #2A1605;
    border: 1px solid #FFD18A;
    font-weight: 700;
}
QPushButton#dangerButton:hover { background: #FFD08A; }

/* Underline-style inputs: no filled color blocks, just a thin baseline. */
QLineEdit, QSpinBox, QDoubleSpinBox, QComboBox {
    background: transparent;
    border: none;
    border-bottom: 1px solid #2A4A65;
    border-radius: 0;
    padding: 6px 4px;
    color: #E4F1FB;
    selection-background-color: #1A9FFF;
    selection-color: #061523;
}
QLineEdit:hover, QSpinBox:hover, QDoubleSpinBox:hover, QComboBox:hover {
    border-bottom: 1px solid #3B6C90;
}
QLineEdit:focus, QSpinBox:focus, QDoubleSpinBox:focus, QComboBox:focus {
    border-bottom: 1px solid #66C0F4;
    background: transparent;
}
QSpinBox::up-button, QSpinBox::down-button,
QDoubleSpinBox::up-button, QDoubleSpinBox::down-button {
    width: 14px;
    background: transparent;
    border: none;
}
QLineEdit::placeholder { color: #5F7A90; }
QComboBox::drop-down {
    border: none;
    background: transparent;
    width: 16px;
    subcontrol-origin: padding;
    subcontrol-position: right center;
}
QComboBox::down-arrow {
    image: none;
    width: 0;
    height: 0;
    border-left: 5px solid transparent;
    border-right: 5px solid transparent;
    border-top: 6px solid #7FA8C4;
}
QComboBox QAbstractItemView {
    background: #112236;
    color: #DCEBF6;
    border: 1px solid #2A4A65;
    border-radius: 8px;
    selection-background-color: #1A9FFF;
    selection-color: #061523;
    padding: 4px;
}

QCheckBox { spacing: 9px; color: #B8CFE0; padding: 4px; }
QCheckBox::indicator {
    width: 17px; height: 17px;
    border-radius: 5px;
    border: 1px solid #355C7A;
    background: #0B1928;
}
QCheckBox::indicator:hover { border: 1px solid #66C0F4; }
QCheckBox::indicator:checked { background: #1A9FFF; border: 1px solid #66C0F4; }

QTableView, QTableWidget {
    background: #0B1928;
    alternate-background-color: #0E2032;
    border: 1px solid #23405A;
    border-radius: 12px;
    gridline-color: #1A3147;
    selection-background-color: #1B4B6B;
    selection-color: #FFFFFF;
    padding: 1px;
}
QHeaderView::section {
    background: #12283B;
    color: #9FC6E0;
    padding: 9px 10px;
    border: none;
    border-right: 1px solid #1B344B;
    border-bottom: 1px solid #2A4A65;
    font-weight: 700;
}
QTableCornerButton::section { background: #12283B; border: none; }

QListView {
    background: transparent;
    border: none;
    outline: none;
}
QTextEdit {
    background: #0B1928;
    color: #A9C5DA;
    border: 1px solid #23405A;
    border-radius: 12px;
    padding: 10px;
    selection-background-color: #1B4B6B;
}
QTextEdit#reportView { font-family: "Consolas", "Cascadia Mono", monospace; font-size: 12px; }

QSplitter::handle { background: #23405A; width: 4px; height: 4px; }

/* Slim floating scrollbars: subtle track, rounded thumb, soft hover glow. */
QScrollBar:vertical {
    background: transparent;
    width: 10px;
    margin: 6px 2px 6px 0;
}
QScrollBar::groove:vertical { background: transparent; width: 6px; }
QScrollBar::handle:vertical {
    background: #33546F;
    border-radius: 5px;
    min-height: 38px;
    margin: 0 2px;
}
QScrollBar::handle:vertical:hover { background: #4E8CB2; }
QScrollBar::handle:vertical:pressed { background: #66C0F4; }
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height: 0; }
QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical { background: transparent; }

QScrollBar:horizontal {
    background: transparent;
    height: 10px;
    margin: 0 6px 2px 6px;
}
QScrollBar::groove:horizontal { background: transparent; height: 6px; }
QScrollBar::handle:horizontal {
    background: #33546F;
    border-radius: 5px;
    min-width: 38px;
    margin: 2px 0;
}
QScrollBar::handle:horizontal:hover { background: #4E8CB2; }
QScrollBar::handle:horizontal:pressed { background: #66C0F4; }
QScrollBar::add-line:horizontal, QScrollBar::sub-line:horizontal { width: 0; }
QScrollBar::add-page:horizontal, QScrollBar::sub-page:horizontal { background: transparent; }

QToolTip {
    background: #10283A;
    color: #E4F1FB;
    border: 1px solid #3B7EA6;
    border-radius: 6px;
    padding: 6px;
}

QMessageBox { background: #0E1B2B; }
QMessageBox QLabel { color: #DCEBF6; }
QMessageBox QPushButton { min-width: 86px; }
"""
