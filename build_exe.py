"""Build a single-file Windows exe: python build_exe.py."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def main() -> int:
    cmd = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean", "--onefile", "--windowed",
        "--name", "SteamInventoryManager",
        "--icon", str(ROOT / "steam_inv" / "resources" / "steam_app.ico"),
        "--hidden-import", "steam_inv.gui",
        "--hidden-import", "requests",
        "--hidden-import", "websocket",
        "--hidden-import", "winreg",
        "--hidden-import", "steam_inv.browser_bridge",
        "--collect-submodules", "steam_inv",
        "--add-data",
        f"{ROOT / 'steam_inv' / 'resources'}{os.pathsep}steam_inv/resources",
        str(ROOT / "app.py"),
    ]
    print("Building:", " ".join(cmd))
    return subprocess.call(cmd, cwd=str(ROOT))


if __name__ == "__main__":
    raise SystemExit(main())
