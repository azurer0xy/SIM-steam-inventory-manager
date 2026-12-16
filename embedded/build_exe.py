#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 steam_reader.py + engine.js 打包成独立 exe。

用法：
    pip install PySide6 pyinstaller
    python build_exe.py

产物：dist/SteamBatchSeller.exe (Windows) 或 dist/SteamBatchSeller (macOS/Linux)

关键点：
- PySide6 WebEngine 需要收集 QtWebEngine 资源，否则运行时白屏/缺字
- engine.js 作为数据文件打入，运行时用 sys._MEIPASS 定位
"""
import sys
import shutil
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEP = ";" if sys.platform == "win32" else ":"


def main():
    # 检查依赖
    for mod in ("PySide6", "PyInstaller"):
        try:
            __import__(mod)
        except ImportError:
            print(f"缺少依赖：{mod}，请先 pip install {mod}")
            return

    name = "SteamBatchSeller"
    cmd = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean", "--onefile",
        "--name", name,
        # 隐藏 PySide6 WebEngine 所需的插件/资源
        "--collect-data", "PySide6",
        "--copy-metadata", "PySide6",
        # engine.js 作为数据文件
        "--add-data", f"{HERE / 'engine.js'}{SEP}.",
    ]
    if sys.platform == "win32":
        cmd.append("--windowed")  # 隐藏控制台窗口
    if sys.platform == "darwin":
        cmd += ["--windowed", "--osx-bundle", f"com.example.{name}"]
    cmd.append(str(HERE / "steam_reader.py"))

    print("打包命令：\n", " ".join(cmd))
    subprocess.run(cmd, cwd=str(HERE), check=True)

    exe = HERE / "dist" / (name + (".exe" if sys.platform == "win32" else ""))
    print(f"\n打包完成：{exe}")
    print(f"大小：{exe.stat().st_size / 1024 / 1024:.1f} MB")
    print("提示：把 dist 目录整个分发；首次运行会解压 WebEngine 资源，稍慢属正常。")


if __name__ == "__main__":
    main()
