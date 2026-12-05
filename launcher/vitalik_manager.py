#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Vitalik Manager standalone launcher.
Starts a tiny local HTTP server on 127.0.0.1 serving the embedded single-file
vitalik-manager.html app plus a zero-dependency native WinMM MIDI SysEx bridge
(/api/midi/*), then opens the user's default browser.
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# Support both PyInstaller frozen exe (_MEIPASS) and direct script execution
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from winmm_midi import IS_WINDOWS, WinMMBridge  # noqa: E402


def load_embedded_html() -> bytes:
    candidates: list[Path] = []
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        candidates.append(Path(sys._MEIPASS) / "vitalik-manager.html")
    candidates.append(SCRIPT_DIR.parent / "dist" / "vitalik-manager.html")
    candidates.append(SCRIPT_DIR / "vitalik-manager.html")

    for p in candidates:
        if p.is_file():
            return p.read_bytes()

    # Dev fallback: build bundle on the fly if src/ exists
    build_script = SCRIPT_DIR.parent / "scripts" / "build_bundle.py"
    if build_script.is_file():
        sys.path.insert(0, str(build_script.parent))
        import build_bundle
        out = build_bundle.build_single_html()
        return out.read_bytes()

    raise FileNotFoundError("Could not locate vitalik-manager.html bundle.")


def make_handler(html_bytes: bytes, midi_bridge: WinMMBridge, shutdown_ev: threading.Event):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args) -> None:
            # Keep console clean unless verbose
            pass

        def _send_json(self, obj: dict, code: int = 200) -> None:
            data = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path in ("/", "/index.html", "/vitalik-manager.html"):
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(html_bytes)
                return

            if path == "/api/midi/status":
                self._send_json({
                    "ok": True,
                    "native_midi": midi_bridge.available,
                    "backend": "WinMM Native MIDI" if IS_WINDOWS else "Web MIDI (localhost)",
                    "can_shutdown": True,
                })
                return

            if path == "/api/midi/ports":
                try:
                    ins, outs = midi_bridge.list_ports()
                    self._send_json({"ok": True, "inputs": ins, "outputs": outs})
                except Exception as exc:
                    self._send_json({"ok": False, "error": str(exc)}, 500)
                return

            self.send_error(HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/api/shutdown":
                self._send_json({"ok": True})
                shutdown_ev.set()
                return

            if path == "/api/midi/sysex":
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                    in_port = str(body["in_port"])
                    out_port = str(body["out_port"])
                    data = bytes(int(x) & 0xFF for x in body["data"])
                    expect_cmd = int(body["expect_cmd"])
                    timeout_ms = int(body.get("timeout_ms", 3500))
                    reply = midi_bridge.sysex_xfer(in_port, out_port, data, expect_cmd, timeout_ms)
                    self._send_json({"ok": True, "reply": reply})
                except Exception as exc:
                    self._send_json({"ok": False, "error": str(exc)}, 500)
                return

            self.send_error(HTTPStatus.NOT_FOUND)

    return Handler


def main() -> None:
    ap = argparse.ArgumentParser(description="Vitalik Manager — FM-1 / SMK-37 Preset & Wavetable Librarian")
    ap.add_argument("--port", type=int, default=0, help="Local TCP port (default: auto-pick free port)")
    ap.add_argument("--no-browser", action="store_true", help="Do not automatically open the browser")
    args = ap.parse_args()

    html_bytes = load_embedded_html()
    midi_bridge = WinMMBridge()
    shutdown_ev = threading.Event()

    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(html_bytes, midi_bridge, shutdown_ev))
    port = server.server_address[1]
    url = f"http://127.0.0.1:{port}/"
    print(f"Vitalik Manager running at {url} (Ctrl+C or click Quit in the app to exit)")

    def _watcher() -> None:
        shutdown_ev.wait()
        server.shutdown()

    threading.Thread(target=_watcher, daemon=True).start()

    if not args.no_browser:
        threading.Timer(0.25, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        midi_bridge.close()
        server.server_close()


if __name__ == "__main__":
    main()
