#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Builds standalone release artifacts for Vitalik Manager:
  1) dist/vitalik-manager.html   (single-file web app, ~160 KB, zero external deps)
  2) dist/VitalikManager.exe     (or VitalikManager on macOS/Linux via PyInstaller --onefile)
"""
from __future__ import annotations

import os
import platform
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
LAUNCHER = ROOT / "launcher"
DIST = ROOT / "dist"


def main() -> None:
    # 1. Build single-file HTML bundle
    sys.path.insert(0, str(SCRIPTS))
    import build_bundle
    html_path = build_bundle.build_single_html()

    # 2. Build tiny standalone executable via PyInstaller (pure Python stdlib only)
    sep = ";" if platform.system() == "Windows" else ":"
    excludes = [
        "numpy", "scipy", "pandas", "matplotlib", "PIL", "Pillow",
        "tkinter", "_tkinter", "unittest", "pydoc", "doctest",
        "sqlite3", "xmlrpc", "ftplib", "imaplib", "poplib", "smtplib",
        "telnetlib", "curses", "lib2to3", "distutils", "setuptools", "pip",
    ]
    cmd = [
        sys.executable, "-m", "PyInstaller",
        "--onefile",
        "--clean",
        "--noconfirm",
        "--name", "VitalikManager",
        "--distpath", str(DIST),
        "--workpath", str(ROOT / "build" / "pyinstaller"),
        "--specpath", str(ROOT / "build"),
        "--add-data", f"{html_path}{sep}.",
        "--paths", str(LAUNCHER),
    ]
    if platform.system() == "Windows":
        # Hide console window on Windows double-click (users quit via UI Quit button)
        cmd.append("--noconsole")
    for mod in excludes:
        cmd.extend(["--exclude-module", mod])
    cmd.append(str(LAUNCHER / "vitalik_manager.py"))

    print("Running:", " ".join(cmd))
    subprocess.run(cmd, check=True)
    exe_name = "VitalikManager.exe" if platform.system() == "Windows" else "VitalikManager"
    exe_path = DIST / exe_name
    if exe_path.is_file():
        print(f"Built {exe_path} ({exe_path.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
