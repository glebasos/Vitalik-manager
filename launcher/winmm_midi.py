# SPDX-License-Identifier: GPL-3.0-only
"""Zero-dependency native Windows WinMM MIDI SysEx backend (ctypes -> winmm.dll).
Provides reliable bidirectional USB-MIDI SysEx for Vitalik (FM-1 / SMK-37) without
requiring python-rtmidi, mido, or browser Web MIDI permissions.
"""
from __future__ import annotations

import ctypes
import platform
import queue
import threading
import time
from ctypes import wintypes

IS_WINDOWS = platform.system() == "Windows"

if IS_WINDOWS:
    winmm = ctypes.WinDLL("winmm", use_last_error=True)

    DWORD = wintypes.DWORD
    UINT = wintypes.UINT
    WORD = wintypes.WORD
    LPSTR = ctypes.c_char_p
    DWORD_PTR = ctypes.c_size_t
    HMIDIIN = ctypes.c_void_p
    HMIDIOUT = ctypes.c_void_p

    CALLBACK_FUNCTION = 0x00030000
    MIM_LONGDATA = 0x3C4
    MHDR_DONE = 0x00000001
    MAXPNAMELEN = 32

    class MIDIINCAPSW(ctypes.Structure):
        _fields_ = [
            ("wMid", WORD),
            ("wPid", WORD),
            ("vDriverVersion", UINT),
            ("szPname", wintypes.WCHAR * MAXPNAMELEN),
            ("dwSupport", DWORD),
        ]

    class MIDIOUTCAPSW(ctypes.Structure):
        _fields_ = [
            ("wMid", WORD),
            ("wPid", WORD),
            ("vDriverVersion", UINT),
            ("szPname", wintypes.WCHAR * MAXPNAMELEN),
            ("wTechnology", WORD),
            ("wVoices", WORD),
            ("wNotes", WORD),
            ("wChannelMask", WORD),
            ("dwSupport", DWORD),
        ]

    class MIDIHDR(ctypes.Structure):
        _fields_ = [
            ("lpData", ctypes.c_void_p),
            ("dwBufferLength", DWORD),
            ("dwBytesRecorded", DWORD),
            ("dwUser", DWORD_PTR),
            ("dwFlags", DWORD),
            ("lpNext", ctypes.c_void_p),
            ("reserved", DWORD_PTR),
            ("dwOffset", DWORD),
            ("dwReserved", DWORD_PTR * 8),
        ]

    MIDIINPROC = ctypes.WINFUNCTYPE(
        None, HMIDIIN, UINT, DWORD_PTR, DWORD_PTR, DWORD_PTR
    )

    winmm.midiInGetNumDevs.argtypes = []
    winmm.midiInGetNumDevs.restype = UINT
    winmm.midiOutGetNumDevs.argtypes = []
    winmm.midiOutGetNumDevs.restype = UINT

    winmm.midiInGetDevCapsW.argtypes = [DWORD_PTR, ctypes.POINTER(MIDIINCAPSW), UINT]
    winmm.midiInGetDevCapsW.restype = UINT
    winmm.midiOutGetDevCapsW.argtypes = [DWORD_PTR, ctypes.POINTER(MIDIOUTCAPSW), UINT]
    winmm.midiOutGetDevCapsW.restype = UINT

    winmm.midiInOpen.argtypes = [ctypes.POINTER(HMIDIIN), UINT, MIDIINPROC, DWORD_PTR, DWORD]
    winmm.midiInOpen.restype = UINT
    winmm.midiInPrepareHeader.argtypes = [HMIDIIN, ctypes.POINTER(MIDIHDR), UINT]
    winmm.midiInPrepareHeader.restype = UINT
    winmm.midiInUnprepareHeader.argtypes = [HMIDIIN, ctypes.POINTER(MIDIHDR), UINT]
    winmm.midiInUnprepareHeader.restype = UINT
    winmm.midiInAddBuffer.argtypes = [HMIDIIN, ctypes.POINTER(MIDIHDR), UINT]
    winmm.midiInAddBuffer.restype = UINT
    winmm.midiInStart.argtypes = [HMIDIIN]
    winmm.midiInStart.restype = UINT
    winmm.midiInStop.argtypes = [HMIDIIN]
    winmm.midiInStop.restype = UINT
    winmm.midiInReset.argtypes = [HMIDIIN]
    winmm.midiInReset.restype = UINT
    winmm.midiInClose.argtypes = [HMIDIIN]
    winmm.midiInClose.restype = UINT

    winmm.midiOutOpen.argtypes = [ctypes.POINTER(HMIDIOUT), UINT, DWORD_PTR, DWORD_PTR, DWORD]
    winmm.midiOutOpen.restype = UINT
    winmm.midiOutPrepareHeader.argtypes = [HMIDIOUT, ctypes.POINTER(MIDIHDR), UINT]
    winmm.midiOutPrepareHeader.restype = UINT
    winmm.midiOutUnprepareHeader.argtypes = [HMIDIOUT, ctypes.POINTER(MIDIHDR), UINT]
    winmm.midiOutUnprepareHeader.restype = UINT
    winmm.midiOutLongMsg.argtypes = [HMIDIOUT, ctypes.POINTER(MIDIHDR), UINT]
    winmm.midiOutLongMsg.restype = UINT
    winmm.midiOutClose.argtypes = [HMIDIOUT]
    winmm.midiOutClose.restype = UINT


class WinMMBridge:
    """Thread-safe native Windows MIDI SysEx bridge with persistent port caching."""

    NUM_RX_BUFS = 8
    RX_BUF_SIZE = 4096

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._in_name: str = ""
        self._out_name: str = ""
        self._hin = None
        self._hout = None
        self._cb_ref = None
        self._rx_hdrs: list[MIDIHDR] = []
        self._rx_bufs: list[ctypes.Array] = []
        self._rx_queue: queue.Queue[bytes] = queue.Queue()
        self._closing = False

    @property
    def available(self) -> bool:
        return IS_WINDOWS

    def list_ports(self) -> tuple[list[str], list[str]]:
        if not IS_WINDOWS:
            return [], []
        ins: list[str] = []
        outs: list[str] = []
        for i in range(winmm.midiInGetNumDevs()):
            caps = MIDIINCAPSW()
            if winmm.midiInGetDevCapsW(i, ctypes.byref(caps), ctypes.sizeof(caps)) == 0:
                ins.append(caps.szPname)
        for i in range(winmm.midiOutGetNumDevs()):
            caps = MIDIOUTCAPSW()
            if winmm.midiOutGetDevCapsW(i, ctypes.byref(caps), ctypes.sizeof(caps)) == 0:
                outs.append(caps.szPname)
        return ins, outs

    def close(self) -> None:
        with self._lock:
            self._close_unlocked()

    def _close_unlocked(self) -> None:
        self._closing = True
        if self._hin:
            try:
                winmm.midiInStop(self._hin)
                winmm.midiInReset(self._hin)
                for hdr in self._rx_hdrs:
                    winmm.midiInUnprepareHeader(self._hin, ctypes.byref(hdr), ctypes.sizeof(MIDIHDR))
                winmm.midiInClose(self._hin)
            except Exception:
                pass
        if self._hout:
            try:
                winmm.midiOutClose(self._hout)
            except Exception:
                pass
        self._hin = None
        self._hout = None
        self._rx_hdrs = []
        self._rx_bufs = []
        self._cb_ref = None
        self._in_name = ""
        self._out_name = ""
        self._closing = False

    def _open_unlocked(self, in_name: str, out_name: str) -> None:
        if self._hin and self._hout and self._in_name == in_name and self._out_name == out_name:
            return
        self._close_unlocked()
        ins, outs = self.list_ports()
        if in_name not in ins:
            raise RuntimeError(f"MIDI input port not found: {in_name}")
        if out_name not in outs:
            raise RuntimeError(f"MIDI output port not found: {out_name}")
        in_id = ins.index(in_name)
        out_id = outs.index(out_name)

        # Drain stale queue items
        while not self._rx_queue.empty():
            try:
                self._rx_queue.get_nowait()
            except queue.Empty:
                break

        def _midi_in_cb(hmidi, msg, instance, p1, p2):
            if msg == MIM_LONGDATA and p1 and not self._closing:
                hdr_ptr = ctypes.cast(p1, ctypes.POINTER(MIDIHDR))
                hdr = hdr_ptr.contents
                n = hdr.dwBytesRecorded
                if n > 0 and hdr.lpData:
                    data = ctypes.string_at(hdr.lpData, n)
                    self._rx_queue.put(data)
                # Re-queue buffer for subsequent SysEx replies
                hdr.dwBytesRecorded = 0
                try:
                    winmm.midiInAddBuffer(hmidi, hdr_ptr, ctypes.sizeof(MIDIHDR))
                except Exception:
                    pass

        self._cb_ref = MIDIINPROC(_midi_in_cb)
        hin = HMIDIIN()
        rc = winmm.midiInOpen(ctypes.byref(hin), in_id, self._cb_ref, 0, CALLBACK_FUNCTION)
        if rc != 0:
            raise RuntimeError(f"midiInOpen('{in_name}') failed (rc={rc})")

        hout = HMIDIOUT()
        rc = winmm.midiOutOpen(ctypes.byref(hout), out_id, 0, 0, 0)
        if rc != 0:
            winmm.midiInClose(hin)
            raise RuntimeError(f"midiOutOpen('{out_name}') failed (rc={rc})")

        self._hin = hin
        self._hout = hout
        self._in_name = in_name
        self._out_name = out_name
        self._rx_hdrs = []
        self._rx_bufs = []

        for _ in range(self.NUM_RX_BUFS):
            buf = ctypes.create_string_buffer(self.RX_BUF_SIZE)
            hdr = MIDIHDR()
            hdr.lpData = ctypes.addressof(buf)
            hdr.dwBufferLength = self.RX_BUF_SIZE
            rc1 = winmm.midiInPrepareHeader(hin, ctypes.byref(hdr), ctypes.sizeof(MIDIHDR))
            rc2 = winmm.midiInAddBuffer(hin, ctypes.byref(hdr), ctypes.sizeof(MIDIHDR))
            if rc1 != 0 or rc2 != 0:
                self._close_unlocked()
                raise RuntimeError(f"midiIn buffer setup failed (rc={rc1}/{rc2})")
            self._rx_bufs.append(buf)
            self._rx_hdrs.append(hdr)

        rc = winmm.midiInStart(hin)
        if rc != 0:
            self._close_unlocked()
            raise RuntimeError(f"midiInStart failed (rc={rc})")

    def sysex_xfer(
        self,
        in_name: str,
        out_name: str,
        payload: bytes,
        expect_cmd: int,
        timeout_ms: int = 3500,
    ) -> list[int]:
        if not IS_WINDOWS:
            raise RuntimeError("WinMM native MIDI is only available on Windows")

        with self._lock:
            self._open_unlocked(in_name, out_name)

            # Flush any leftover queued replies before transmitting
            while not self._rx_queue.empty():
                try:
                    self._rx_queue.get_nowait()
                except queue.Empty:
                    break

            tx_buf = ctypes.create_string_buffer(payload, len(payload))
            tx_hdr = MIDIHDR()
            tx_hdr.lpData = ctypes.addressof(tx_buf)
            tx_hdr.dwBufferLength = len(payload)
            tx_hdr.dwBytesRecorded = len(payload)

            rc = winmm.midiOutPrepareHeader(self._hout, ctypes.byref(tx_hdr), ctypes.sizeof(MIDIHDR))
            if rc != 0:
                self._close_unlocked()
                raise RuntimeError(f"midiOutPrepareHeader failed (rc={rc})")
            try:
                rc = winmm.midiOutLongMsg(self._hout, ctypes.byref(tx_hdr), ctypes.sizeof(MIDIHDR))
                if rc != 0:
                    raise RuntimeError(f"midiOutLongMsg failed (rc={rc})")
                t_tx = time.monotonic()
                while not (tx_hdr.dwFlags & MHDR_DONE) and (time.monotonic() - t_tx) < 1.5:
                    time.sleep(0.001)
            finally:
                winmm.midiOutUnprepareHeader(self._hout, ctypes.byref(tx_hdr), ctypes.sizeof(MIDIHDR))

            # Wait for matching Vitalik SysEx reply: F0 7D 'V' 'K' expect_cmd ... F7
            deadline = time.monotonic() + (timeout_ms / 1000.0)
            accum = bytearray()
            while True:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError(
                        f"SysEx cmd {expect_cmd} timed out — is Vitalik running on '{out_name}'?"
                    )
                try:
                    chunk = self._rx_queue.get(timeout=min(0.05, rem))
                except queue.Empty:
                    continue
                accum.extend(chunk)
                # Scan for complete F0 ... F7 frame
                while True:
                    s = accum.find(0xF0)
                    if s < 0:
                        accum.clear()
                        break
                    if s > 0:
                        del accum[:s]
                    e = accum.find(0xF7, 1)
                    if e < 0:
                        break
                    frame = bytes(accum[: e + 1])
                    del accum[: e + 1]
                    if (
                        len(frame) >= 6
                        and frame[1] == 0x7D
                        and frame[2] == 0x56
                        and frame[3] == 0x4B
                        and frame[4] == expect_cmd
                    ):
                        # If DONE (cmd 4), device reboots so close cached ports cleanly
                        if expect_cmd == 4:
                            self._close_unlocked()
                        return list(frame)
