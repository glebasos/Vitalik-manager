// SPDX-License-Identifier: GPL-3.0-only
// Dual-transport Vitalik SysEx MIDI client (kit_backup.h: F0 7D 'V' 'K' cmd ... F7).
// Supports both:
//   1) Native local bridge (/api/midi/*) provided by VitalikManager.exe (works in any browser)
//   2) Browser Web MIDI API (works on GitHub Pages HTTPS or localhost in Chrome/Edge)

import { SECTOR_SIZE, getBoardAddresses, NBLOB, NSLOT, SLOT_SECT } from "./vital_codec.js";

const HDR = [0x7D, 0x56, 0x4B]; // 7D 'V' 'K'
const FM1_RE = /fm-?1|smk|vitalik|m-?vave|sinco/i;

export function bkPack7(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 7) {
    const k = Math.min(7, bytes.length - i);
    let hi = 0;
    for (let j = 0; j < k; j++) hi |= (bytes[i + j] >> 7) << j;
    out.push(hi);
    for (let j = 0; j < k; j++) out.push(bytes[i + j] & 0x7F);
  }
  return out;
}

export function bkUnpack7(arr, maxLen = 256) {
  const out = [];
  let i = 0;
  while (i < arr.length) {
    const hi = arr[i++];
    const k = Math.min(7, arr.length - i);
    for (let j = 0; j < k; j++) {
      if (out.length >= maxLen) return null;
      out.push((arr[i + j] & 0x7F) | (((hi >> j) & 1) << 7));
    }
    i += k;
  }
  return new Uint8Array(out);
}

export const bkPutAddr = (a) => [a & 0x7F, (a >> 7) & 0x7F, (a >> 14) & 0x7F];
export const bkGetAddr = (p, o = 0) => (p[o] | (p[o + 1] << 7) | (p[o + 2] << 14)) >>> 0;

export class VitalikMidi {
  constructor() {
    this.mode = "none";       // "bridge" | "webmidi" | "none"
    this.bridgeInfo = null;
    this.webAccess = null;
    this.selectedIn = "";
    this.selectedOut = "";
  }

  async detectTransport() {
    // 1. Check native local bridge (served by VitalikManager.exe / vitalik_manager.py)
    if (typeof window !== "undefined" && window.location && window.location.protocol.startsWith("http")) {
      try {
        const res = await fetch("/api/midi/status", { cache: "no-store" });
        if (res.ok) {
          const j = await res.json();
          if (j && j.ok) {
            this.bridgeInfo = j;
            if (j.native_midi) {
              this.mode = "bridge";
              return { mode: "bridge", detail: j.backend || "Native MIDI Bridge", canShutdown: !!j.can_shutdown };
            }
          }
        }
      } catch (_) {
        // Not running behind local launcher
      }
    }
    // 2. Fallback to browser Web MIDI
    if (typeof navigator !== "undefined" && navigator.requestMIDIAccess) {
      this.mode = "webmidi";
      return { mode: "webmidi", detail: "Browser Web MIDI", canShutdown: !!this.bridgeInfo?.can_shutdown };
    }
    this.mode = "none";
    return {
      mode: "none",
      detail: window?.location?.protocol === "file:"
        ? "Offline file:// mode (run VitalikManager.exe or open via HTTPS for USB-MIDI)"
        : "Web MIDI unavailable in this browser (use Chrome/Edge or VitalikManager.exe)",
      canShutdown: false,
    };
  }

  async listPorts() {
    if (this.mode === "none") await this.detectTransport();
    if (this.mode === "bridge") {
      const res = await fetch("/api/midi/ports", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to list native MIDI ports");
      const j = await res.json();
      const inputs = j.inputs || [];
      const outputs = j.outputs || [];
      const recIn = inputs.find((n) => FM1_RE.test(n)) || inputs[0] || "";
      const recOut = outputs.find((n) => FM1_RE.test(n)) || outputs[0] || "";
      if (!this.selectedIn || !inputs.includes(this.selectedIn)) this.selectedIn = recIn;
      if (!this.selectedOut || !outputs.includes(this.selectedOut)) this.selectedOut = recOut;
      return { inputs, outputs, selectedIn: this.selectedIn, selectedOut: this.selectedOut };
    }
    if (this.mode === "webmidi") {
      if (!this.webAccess) {
        try {
          this.webAccess = await navigator.requestMIDIAccess({ sysex: true });
        } catch (err) {
          throw new Error(`Web MIDI SysEx permission denied or blocked (${err.message}). Use HTTPS/localhost or VitalikManager.exe.`);
        }
      }
      const ins = [...this.webAccess.inputs.values()].filter((p) => p.state === "connected");
      const outs = [...this.webAccess.outputs.values()].filter((p) => p.state === "connected");
      const inputs = ins.map((p) => p.name || p.id);
      const outputs = outs.map((p) => p.name || p.id);
      const recIn = inputs.find((n) => FM1_RE.test(n)) || inputs[0] || "";
      const recOut = outputs.find((n) => FM1_RE.test(n)) || outputs[0] || "";
      if (!this.selectedIn || !inputs.includes(this.selectedIn)) this.selectedIn = recIn;
      if (!this.selectedOut || !outputs.includes(this.selectedOut)) this.selectedOut = recOut;
      return { inputs, outputs, selectedIn: this.selectedIn, selectedOut: this.selectedOut };
    }
    return { inputs: [], outputs: [], selectedIn: "", selectedOut: "" };
  }

  async xfer(cmd, body = [], timeoutMs = 3500) {
    if (!this.selectedIn || !this.selectedOut) {
      await this.listPorts();
    }
    if (!this.selectedIn || !this.selectedOut) {
      throw new Error("No MIDI ports found. Connect your FM-1 / SMK-37 over USB and click Refresh.");
    }
    const payload = [0xF0, ...HDR, cmd, ...body, 0xF7];

    if (this.mode === "bridge") {
      const res = await fetch("/api/midi/sysex", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          in_port: this.selectedIn,
          out_port: this.selectedOut,
          data: payload,
          expect_cmd: cmd,
          timeout_ms: timeoutMs,
        }),
      });
      const j = await res.json();
      if (!res.ok || !j.ok) throw new Error(j.error || `Native MIDI SysEx cmd ${cmd} failed`);
      const reply = new Uint8Array(j.reply || []);
      // reply is full SysEx F0 7D V K cmd ... F7
      return reply.subarray(5, reply.length - 1);
    }

    if (this.mode === "webmidi") {
      const midiIn = [...this.webAccess.inputs.values()].find((p) => (p.name || p.id) === this.selectedIn);
      const midiOut = [...this.webAccess.outputs.values()].find((p) => (p.name || p.id) === this.selectedOut);
      if (!midiIn || !midiOut) throw new Error("Selected MIDI port disconnected. Click Refresh.");

      return await new Promise((resolve, reject) => {
        const prev = midiIn.onmidimessage;
        const timer = setTimeout(() => {
          midiIn.onmidimessage = prev;
          reject(new Error(`SysEx cmd ${cmd} timed out — is Vitalik running on ${midiOut.name}?`));
        }, timeoutMs);
        midiIn.onmidimessage = (e) => {
          const d = e.data;
          if (d && d.length >= 6 && d[0] === 0xF0 && d[1] === HDR[0] && d[2] === HDR[1] && d[3] === HDR[2] && d[4] === cmd) {
            clearTimeout(timer);
            midiIn.onmidimessage = prev;
            resolve(d.subarray(5, d.length - 1));
          } else if (prev) {
            prev(e);
          }
        };
        midiOut.send(payload);
      });
    }

    throw new Error("No MIDI transport available.");
  }

  async hello() {
    const body = await this.xfer(0, [], 2500);
    if (body.length < 4) throw new Error("Invalid HELLO response from device");
    const proto = body[0];
    const board = body[1] === 1 ? "smk37" : "fm1";
    const nreg = body[2];
    const regions = [];
    let off = 3;
    for (let i = 0; i < nreg && off + 4 <= body.length; i++) {
      regions.push({ addr: bkGetAddr(body, off), sectors: body[off + 3] });
      off += 4;
    }
    let fwName = "";
    for (let i = off; i < body.length && body[i] !== 0; i++) fwName += String.fromCharCode(body[i]);
    return { proto, board, regions, fwName: fwName || "VITALIK" };
  }

  async readSector(addr) {
    const out = new Uint8Array(SECTOR_SIZE);
    for (let off = 0; off < SECTOR_SIZE; off += 256) {
      const n = 256;
      const rep = await this.xfer(1, [...bkPutAddr(addr + off), n & 0x7F, (n >> 7) & 0x7F], 3000);
      if (rep.length < 4 || rep[3] !== 0) {
        throw new Error(`READ 0x${(addr + off).toString(16)} failed (rc=${rep[3] ?? "?"})`);
      }
      const chunk = bkUnpack7(rep.subarray(4), 256);
      if (!chunk || chunk.length !== 256) {
        throw new Error(`Corrupt pack7 chunk at 0x${(addr + off).toString(16)}`);
      }
      out.set(chunk, off);
    }
    return out;
  }

  /**
   * Read presets (blobs) & wavetables/projects (slots) — or full regions — from the connected FM-1/SMK-37.
   */
  async pullFromDevice({ includeAllRegions = false, onProgress = () => {} } = {}) {
    onProgress("Connecting to Vitalik…", 0);
    const info = await this.hello();
    onProgress(`Connected: ${info.fwName} (${info.board.toUpperCase()})`, 0.03);

    const addrs = [];
    if (includeAllRegions) {
      for (const r of info.regions) {
        for (let s = 0; s < r.sectors; s++) addrs.push(r.addr + s * SECTOR_SIZE);
      }
    } else {
      const { blobsAt, slotsAt } = getBoardAddresses(info.board);
      for (let b = 0; b < NBLOB; b++) addrs.push(blobsAt + b * SECTOR_SIZE);
      for (let s = 0; s < NSLOT * SLOT_SECT; s++) addrs.push(slotsAt + s * SECTOR_SIZE);
    }

    const sectors = {};
    for (let i = 0; i < addrs.length; i++) {
      const addr = addrs[i];
      onProgress(
        `Reading sector ${i + 1}/${addrs.length} (0x${addr.toString(16).toUpperCase()})…`,
        0.03 + (0.97 * i) / addrs.length,
      );
      sectors[addr] = await this.readSector(addr);
    }
    onProgress(`Read ${addrs.length} sectors from ${info.fwName}`, 1);
    return { info, sectors };
  }

  /**
   * Write a map of { addr: Uint8Array(4096) } sectors to the connected FM-1 / SMK-37 and reboot.
   */
  async pushToDevice(sectorsFnOrMap, { onProgress = () => {} } = {}) {
    onProgress("Connecting to Vitalik…", 0);
    const info = await this.hello();
    onProgress(`Connected: ${info.fwName} (${info.board.toUpperCase()})`, 0.04);

    const sectors = typeof sectorsFnOrMap === "function" ? sectorsFnOrMap(info.board) : sectorsFnOrMap;
    const addrs = Object.keys(sectors).map(Number).sort((a, b) => a - b);
    if (!addrs.length) throw new Error("Nothing to write — add presets or wavetables first.");

    for (let i = 0; i < addrs.length; i++) {
      const addr = addrs[i];
      const sec = sectors[addr];
      onProgress(
        `Writing sector ${i + 1}/${addrs.length} (0x${addr.toString(16).toUpperCase()})…`,
        0.04 + (0.92 * i) / addrs.length,
      );
      const eRes = await this.xfer(2, bkPutAddr(addr), 4000);
      if (eRes[3] !== 0) throw new Error(`ERASE 0x${addr.toString(16)} failed (rc=${eRes[3]})`);
      for (let off = 0; off < SECTOR_SIZE; off += 256) {
        const chunk = sec.subarray(off, off + 256);
        let allFF = true;
        for (let k = 0; k < chunk.length; k++) if (chunk[k] !== 0xFF) { allFF = false; break; }
        if (allFF) continue;
        const wRes = await this.xfer(3, [...bkPutAddr(addr + off), ...bkPack7(chunk)], 4000);
        if (wRes[3] !== 0) throw new Error(`WRITE 0x${(addr + off).toString(16)} failed (rc=${wRes[3]})`);
      }
    }
    onProgress("Finishing & rebooting device…", 0.98);
    await this.xfer(4, [], 3000);
    onProgress(`Done! ${info.fwName} is rebooting with your bank.`, 1);
    return { info, count: addrs.length };
  }
}
