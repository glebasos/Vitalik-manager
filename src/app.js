// SPDX-License-Identifier: GPL-3.0-only
// Vitalik Manager — Interactive Preset & Wavetable Librarian for FM-1 / SMK-37.

import {
  BUILTIN_TABLES,
  EFFECT_LABELS,
  EFFECTS,
  PARAMS,
  PINDEX,
  SOURCE_LABELS,
  formatParamValue,
  fromStore,
} from "./param_spec.js";
import {
  NBLOB,
  NSLOT,
  NUSER,
  OFS_P,
  PACK_FORMAT,
  PATCH_SIZE,
  PER_BLOB,
  SECTOR_SIZE,
  VK_NAME_MAX,
  VK_NFRAMES,
  VK_NTABLES,
  VK_NUWT,
  VK_UWT_DEDICATED,
  VK_UWT_ENTRY_SIZE,
  VK_UWT_NAME,
  VK_UWT_NHARM,
  b64ToBytes,
  buildFlashSectors,
  bytesToB64,
  convertVitalPreset,
  exportFlashBin,
  exportPackJson,
  extractZipEntries,
  framesToUwtSpec,
  packUwtEntry,
  parseFlashSectors,
  presetSourceName,
  remapPatchUwtRefs,
  renamePatchBytes,
  renderVitalWavetable,
  sanitizeName,
  specFingerprint,
  unpackPatch,
  unpackUwtEntry,
  uwtSpecToWavBytes,
  uwtSpecToWaveform,
  wavBytesToFrames,
} from "./vital_codec.js";
import { compressorMakeup } from "./level_probe.js";
import { VitalikMidi } from "./sysex_midi.js";
import { AudioPreview } from "./audio_preview.js";

// ---- Application State
const state = {
  tab: "presets",                         // "presets" | "wavetables"
  board: "fm1",                           // "fm1" | "smk37"
  presets: new Array(NUSER).fill(null),   // 56 slots: null | { raw, name, notes, version, author, style, source }
  wavetables: new Array(VK_NUWT).fill(null), // 16 slots: null | { name, spec, source }
  projectSlots: {},                       // flashSlotIdx (4..7) -> { slotIndex, names, rawSectors }
  selected: null,                         // { type: "preset"|"wt", idx: number }
  wtFrame: 0,                             // 0..15 scrubber for wavetable inspector
  filter: "",
  preferBuiltin: true,
  allowSharedWt: false,
  busy: false,
  dragSrc: null,                          // { type: "preset"|"wt", idx: number }
};

const midi = new VitalikMidi();
const audio = new AudioPreview();

// ---- DOM refs
const $ = (id) => document.getElementById(id);
const els = {
  transportBadge: $("transportBadge"),
  boardSel: $("boardSel"),
  midiPortSel: $("midiPortSel"),
  btnRefreshMidi: $("btnRefreshMidi"),
  btnPull: $("btnPull"),
  btnPush: $("btnPush"),
  btnBackup: $("btnBackup"),
  btnQuit: $("btnQuit"),
  btnImportFiles: $("btnImportFiles"),
  btnImportFolder: $("btnImportFolder"),
  fileInput: $("fileInput"),
  folderInput: $("folderInput"),
  chkBuiltin: $("chkBuiltin"),
  chkSharedWt: $("chkSharedWt"),
  btnExportPack: $("btnExportPack"),
  btnExportBin: $("btnExportBin"),
  btnClearAll: $("btnClearAll"),
  tabPresets: $("tabPresets"),
  tabWts: $("tabWts"),
  cntPresets: $("cntPresets"),
  cntWts: $("cntWts"),
  searchBox: $("searchBox"),
  btnCompact: $("btnCompact"),
  btnPruneWt: $("btnPruneWt"),
  slotList: $("slotList"),
  inspector: $("inspector"),
  statusMsg: $("statusMsg"),
  progWrap: $("progWrap"),
  progBar: $("progBar"),
  flashStats: $("flashStats"),
  dropOverlay: $("dropOverlay"),
};

// ---- Helpers
function setStatus(msg, kind = "") {
  els.statusMsg.textContent = msg;
  els.statusMsg.className = "status-msg" + (kind ? " " + kind : "");
}

function setProgress(pct) {
  if (pct === null || pct === undefined) {
    els.progWrap.classList.remove("show");
    els.progBar.style.width = "0%";
  } else {
    els.progWrap.classList.add("show");
    els.progBar.style.width = `${Math.max(0, Math.min(100, pct * 100)).toFixed(1)}%`;
  }
}

function setBusy(v) {
  state.busy = v;
  for (const b of [els.btnPull, els.btnPush, els.btnBackup, els.btnRefreshMidi, els.btnImportFiles, els.btnImportFolder]) {
    b.disabled = v;
  }
}

function downloadBlob(data, filename, mime = "application/octet-stream") {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
}

function getUserWtNames() {
  return state.wavetables.map((w) => (w ? w.name : ""));
}

function getWtUsageCounts() {
  const counts = new Array(VK_NUWT).fill(0);
  const refs = Array.from({ length: VK_NUWT }, () => []);
  for (let i = 0; i < NUSER; i++) {
    const p = state.presets[i];
    if (!p) continue;
    const info = unpackPatch(p.raw);
    if (!info) continue;
    const seen = new Set();
    for (const u of info.usedUwt) {
      if (!seen.has(u.uwtIdx)) {
        seen.add(u.uwtIdx);
        counts[u.uwtIdx]++;
        refs[u.uwtIdx].push({ idx: i, name: p.name });
      }
    }
  }
  return { counts, refs };
}

function maxAllocatableWtSlots() {
  return state.allowSharedWt ? VK_NUWT : VK_UWT_DEDICATED;
}

function isWtSlotLockedByProject(wtIdx) {
  const flashSlot = Math.floor(wtIdx / 2);
  return !!state.projectSlots[flashSlot] && !state.allowSharedWt;
}

function allocUserWavetable(name, spec, source = "import") {
  const fp = specFingerprint(spec);
  // 1. Deduplicate against existing user wavetables
  for (let i = 0; i < VK_NUWT; i++) {
    const w = state.wavetables[i];
    if (w && specFingerprint(w.spec) === fp) return i;
  }
  // 2. Find first free slot within allowed range
  const limit = maxAllocatableWtSlots();
  for (let i = 0; i < limit; i++) {
    if (isWtSlotLockedByProject(i)) continue;
    if (!state.wavetables[i]) {
      state.wavetables[i] = { name: sanitizeName(name, VK_UWT_NAME, "USER WT"), spec, source };
      return i;
    }
  }
  return null;
}

function firstFreePresetSlot() {
  return state.presets.findIndex((p) => p === null);
}

// ---- File Import Pipeline
async function importFileBytes(fileName, u8, targetSlot = null) {
  const low = fileName.toLowerCase();
  const stem = fileName.replace(/^.*[/\\]/, "").replace(/\.[^.]+$/, "");
  const dec = new TextDecoder();

  if (low.endsWith(".vitalbank") || low.endsWith(".zip")) {
    const entries = await extractZipEntries(u8);
    let pCount = 0, wCount = 0;
    // Import standalone wavetables first, then .vital presets
    const wts = entries.filter((e) => !e.name.toLowerCase().endsWith(".vital"));
    const prs = entries.filter((e) => e.name.toLowerCase().endsWith(".vital"));
    for (const e of wts) {
      const r = await importFileBytes(e.name, e.data);
      pCount += r.presets; wCount += r.wavetables;
    }
    for (const e of prs) {
      const r = await importFileBytes(e.name, e.data);
      pCount += r.presets; wCount += r.wavetables;
    }
    return { presets: pCount, wavetables: wCount };
  }

  if (low.endsWith(".vital")) {
    const j = JSON.parse(dec.decode(u8));
    let wtAdded = 0;
    const alloc = (wtName, spec) => {
      const before = state.wavetables.filter(Boolean).length;
      const idx = allocUserWavetable(wtName, spec, "vital");
      if (idx !== null && state.wavetables.filter(Boolean).length > before) wtAdded++;
      return idx;
    };
    const conv = convertVitalPreset(j, stem, alloc, { preferBuiltin: state.preferBuiltin });
    const report = conv.report;
    // Vital's compressor: its level, measured in Vitalik's engine, put back (level_probe.js)
    const uwts = state.wavetables.map((w) => (w ? packUwtEntry(w.name, w.spec) : null));
    const mk = await compressorMakeup(conv.raw, report.comp, uwts);
    const raw = mk.raw;
    if (mk.note) report.notes.push(mk.note);
    const slot = targetSlot !== null && targetSlot >= 0 && targetSlot < NUSER
      ? targetSlot
      : firstFreePresetSlot();
    if (slot < 0) throw new Error(`All ${NUSER} user preset slots are full`);
    state.presets[slot] = {
      raw,
      name: report.name,
      fullName: presetSourceName(j.preset_name, stem), // the Vital name; the device keeps only 11 chars of it
      notes: report.notes,
      version: report.version,
      author: report.author,
      style: report.style,
      wts: report.wts,
      source: "vital",
    };
    state.selected = { type: "preset", idx: slot };
    return { presets: 1, wavetables: wtAdded };
  }

  if (low.endsWith(".vitaltable")) {
    const j = JSON.parse(dec.decode(u8));
    const { name, frames } = renderVitalWavetable(j);
    const spec = framesToUwtSpec(frames);
    let idx;
    if (targetSlot !== null && state.tab === "wavetables" && targetSlot >= 0 && targetSlot < VK_NUWT) {
      state.wavetables[targetSlot] = { name: sanitizeName(name || stem, VK_UWT_NAME, "USER WT"), spec, source: "vitaltable" };
      idx = targetSlot;
    } else {
      idx = allocUserWavetable(name || stem, spec, "vitaltable");
      if (idx === null) throw new Error(`User wavetable slots full (${maxAllocatableWtSlots()} max; enable U9–U16 if needed)`);
    }
    state.selected = { type: "wt", idx };
    return { presets: 0, wavetables: 1 };
  }

  if (low.endsWith(".wav")) {
    const frames = wavBytesToFrames(u8);
    const spec = framesToUwtSpec(frames);
    let idx;
    if (targetSlot !== null && state.tab === "wavetables" && targetSlot >= 0 && targetSlot < VK_NUWT) {
      state.wavetables[targetSlot] = { name: sanitizeName(stem, VK_UWT_NAME, "WAV WT"), spec, source: "wav" };
      idx = targetSlot;
    } else {
      idx = allocUserWavetable(stem, spec, "wav");
      if (idx === null) throw new Error(`User wavetable slots full (${maxAllocatableWtSlots()} max; enable U9–U16 if needed)`);
    }
    state.selected = { type: "wt", idx };
    return { presets: 0, wavetables: 1 };
  }

  if (low.endsWith(".vkp")) {
    if (u8.length !== PATCH_SIZE) throw new Error(`${fileName}: expected ${PATCH_SIZE} bytes`);
    const info = unpackPatch(u8);
    if (!info) throw new Error(`${fileName}: invalid Vitalik v2 patch`);
    const slot = targetSlot !== null && targetSlot >= 0 && targetSlot < NUSER ? targetSlot : firstFreePresetSlot();
    if (slot < 0) throw new Error(`All ${NUSER} user preset slots are full`);
    state.presets[slot] = { raw: u8.slice(), name: info.name, notes: [], source: "vkp" };
    state.selected = { type: "preset", idx: slot };
    return { presets: 1, wavetables: 0 };
  }

  if (low.endsWith(".vkwt")) {
    const entry = unpackUwtEntry(u8, 0);
    if (!entry) throw new Error(`${fileName}: invalid Vitalik wavetable (.vkwt)`);
    let idx;
    if (targetSlot !== null && state.tab === "wavetables" && targetSlot >= 0 && targetSlot < VK_NUWT) {
      state.wavetables[targetSlot] = { ...entry, source: "vkwt" };
      idx = targetSlot;
    } else {
      idx = allocUserWavetable(entry.name, entry.spec, "vkwt");
      if (idx === null) throw new Error("User wavetable slots full");
    }
    state.selected = { type: "wt", idx };
    return { presets: 0, wavetables: 1 };
  }

  if (low.endsWith(".json")) {
    const j = JSON.parse(dec.decode(u8));
    if (j && j.format === "vitalik-flash-v1") {
      throw new Error("Older vitalik-flash-v1 pack detected — re-import from original .vital files.");
    }
    if (j && (j.format === PACK_FORMAT || j.format === "vitalik-backup-v1") && j.sectors) {
      const board = j.board === "smk37" ? "smk37" : "fm1";
      state.board = board;
      els.boardSel.value = board;
      const secs = {};
      for (const [k, b64] of Object.entries(j.sectors)) secs[parseInt(k, 16) || Number(k)] = b64ToBytes(b64);
      const parsed = parseFlashSectors(secs, board);
      state.presets = parsed.presets;
      state.wavetables = parsed.wavetables;
      state.projectSlots = parsed.projectSlots;
      if (state.wavetables.slice(VK_UWT_DEDICATED).some(Boolean)) {
        state.allowSharedWt = true;
        els.chkSharedWt.checked = true;
      }
      const firstP = state.presets.findIndex(Boolean);
      const firstW = state.wavetables.findIndex(Boolean);
      state.selected = firstP >= 0 ? { type: "preset", idx: firstP } : firstW >= 0 ? { type: "wt", idx: firstW } : null;
      return {
        presets: state.presets.filter(Boolean).length,
        wavetables: state.wavetables.filter(Boolean).length,
        replaced: true,
      };
    }
    throw new Error(`${fileName}: unrecognized JSON format`);
  }

  if (low.endsWith(".bin")) {
    if (u8.length < 0x100000) throw new Error(`${fileName}: expected 1 MiB flash image (.bin)`);
    const secs = {};
    for (let addr = 0; addr < 0x100000; addr += SECTOR_SIZE) {
      secs[addr] = u8.subarray(addr, addr + SECTOR_SIZE);
    }
    const parsed = parseFlashSectors(secs, state.board);
    state.presets = parsed.presets;
    state.wavetables = parsed.wavetables;
    state.projectSlots = parsed.projectSlots;
    const firstP = state.presets.findIndex(Boolean);
    state.selected = firstP >= 0 ? { type: "preset", idx: firstP } : null;
    return {
      presets: state.presets.filter(Boolean).length,
      wavetables: state.wavetables.filter(Boolean).length,
      replaced: true,
    };
  }

  return { presets: 0, wavetables: 0 };
}

async function handleFileList(files, targetSlot = null) {
  if (!files || !files.length) return;
  const arr = [...files].sort((a, b) => a.name.localeCompare(b.name));
  let totalP = 0, totalW = 0, errs = [];
  setStatus(`Importing ${arr.length} file(s)…`);
  for (let i = 0; i < arr.length; i++) {
    const f = arr[i];
    try {
      const buf = new Uint8Array(await f.arrayBuffer());
      const res = await importFileBytes(f.name, buf, arr.length === 1 ? targetSlot : null);
      totalP += res.presets;
      totalW += res.wavetables;
    } catch (err) {
      errs.push(`${f.name}: ${err.message}`);
    }
  }
  renderAll();
  if (errs.length) {
    setStatus(`Imported ${totalP} preset(s), ${totalW} WT(s) — ${errs.length} warning(s): ${errs[0]}`, "err");
  } else {
    setStatus(`Imported ${totalP} preset(s) and ${totalW} wavetable(s).`, "ok");
  }
}

// ---- Bank Operations
function swapPresetSlots(a, b) {
  if (a === b || a < 0 || b < 0 || a >= NUSER || b >= NUSER) return;
  const tmp = state.presets[a];
  state.presets[a] = state.presets[b];
  state.presets[b] = tmp;
  if (state.selected?.type === "preset") {
    if (state.selected.idx === a) state.selected.idx = b;
    else if (state.selected.idx === b) state.selected.idx = a;
  }
  renderAll();
  setStatus(`Swapped preset slots U${String(a + 1).padStart(2, "0")} ↔ U${String(b + 1).padStart(2, "0")}.`);
}

function swapWtSlots(a, b) {
  if (a === b || a < 0 || b < 0 || a >= VK_NUWT || b >= VK_NUWT) return;
  if (isWtSlotLockedByProject(a) || isWtSlotLockedByProject(b)) {
    setStatus("Cannot move into a Groovebox Project slot (enable 'Allow U9–U16' first).", "err");
    return;
  }
  const tmp = state.wavetables[a];
  state.wavetables[a] = state.wavetables[b];
  state.wavetables[b] = tmp;
  // Automatically retarget all presets referencing a or b!
  const map = { [a]: b, [b]: a };
  for (let i = 0; i < NUSER; i++) {
    if (state.presets[i]) state.presets[i].raw = remapPatchUwtRefs(state.presets[i].raw, map);
  }
  if (state.selected?.type === "wt") {
    if (state.selected.idx === a) state.selected.idx = b;
    else if (state.selected.idx === b) state.selected.idx = a;
  }
  renderAll();
  setStatus(`Swapped WT U${a + 1} ↔ U${b + 1} and updated all preset references.`, "ok");
}

function deletePreset(idx) {
  state.presets[idx] = null;
  if (state.selected?.type === "preset" && state.selected.idx === idx) state.selected = null;
  renderAll();
  setStatus(`Cleared preset slot U${String(idx + 1).padStart(2, "0")}.`);
}

function deleteWt(idx) {
  const { counts } = getWtUsageCounts();
  if (counts[idx] > 0) {
    if (!confirm(`Wavetable U${idx + 1} is used by ${counts[idx]} preset(s). Deleting it will reset those oscillators to BASIC SHAPES. Continue?`)) {
      return;
    }
    const map = { [idx]: null };
    for (let i = 0; i < NUSER; i++) {
      if (state.presets[i]) state.presets[i].raw = remapPatchUwtRefs(state.presets[i].raw, map);
    }
  }
  state.wavetables[idx] = null;
  if (state.selected?.type === "wt" && state.selected.idx === idx) state.selected = null;
  renderAll();
  setStatus(`Cleared wavetable U${idx + 1}.`);
}

function compactBank() {
  if (state.tab === "presets") {
    const packed = state.presets.filter(Boolean);
    state.presets = packed.concat(new Array(NUSER - packed.length).fill(null));
    if (state.selected?.type === "preset") state.selected = packed.length ? { type: "preset", idx: 0 } : null;
    renderAll();
    setStatus(`Compacted ${packed.length} presets into U01–U${String(packed.length).padStart(2, "0")}.`, "ok");
  } else {
    const map = {};
    const next = new Array(VK_NUWT).fill(null);
    let w = 0;
    for (let i = 0; i < VK_NUWT; i++) {
      if (!state.wavetables[i]) continue;
      while (w < VK_NUWT && isWtSlotLockedByProject(w)) w++;
      if (w < VK_NUWT) {
        next[w] = state.wavetables[i];
        map[i] = w;
        w++;
      }
    }
    state.wavetables = next;
    for (let i = 0; i < NUSER; i++) {
      if (state.presets[i]) state.presets[i].raw = remapPatchUwtRefs(state.presets[i].raw, map);
    }
    if (state.selected?.type === "wt") state.selected = null;
    renderAll();
    setStatus("Compacted wavetables and updated all preset links.", "ok");
  }
}

function pruneUnusedWavetables() {
  const { counts } = getWtUsageCounts();
  let removed = 0;
  for (let i = 0; i < VK_NUWT; i++) {
    if (state.wavetables[i] && counts[i] === 0) {
      state.wavetables[i] = null;
      removed++;
    }
  }
  if (removed > 0 && state.selected?.type === "wt" && !state.wavetables[state.selected.idx]) {
    state.selected = null;
  }
  renderAll();
  setStatus(removed ? `Pruned ${removed} unused wavetable(s).` : "All user wavetables are currently referenced by presets.");
}

// ---- Canvas Visualizers
function drawMiniWave(canvas, spec, frameIdx = 0) {
  const ctx = canvas.getContext("2d");
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
  const wf = uwtSpecToWaveform(spec, frameIdx, 128);
  ctx.strokeStyle = "#4de0c8";
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  for (let i = 0; i < wf.length; i++) {
    const x = (i / (wf.length - 1)) * w;
    const y = h * 0.5 - wf[i] * (h * 0.42);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function drawWaterfall3D(canvas, spec, activeFrame) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#0b0a12";
  ctx.fillRect(0, 0, W, H);

  const padL = 22, padR = 22, topY = 26, botY = H - 22;
  const skewX = 46;
  const baseW = W - padL - padR - skewX;

  for (let f = VK_NFRAMES - 1; f >= 0; f--) {
    const depth = f / (VK_NFRAMES - 1); // 0 front, 1 back
    const y0 = botY - depth * (botY - topY);
    const x0 = padL + depth * skewX;
    const amp = (1 - depth * 0.25) * 18;
    const wf = uwtSpecToWaveform(spec, f, 256);
    const isAct = f === activeFrame;

    // Occlusion fill so front frames hide back frames cleanly
    ctx.beginPath();
    for (let i = 0; i < wf.length; i++) {
      const x = x0 + (i / (wf.length - 1)) * baseW;
      const y = y0 - wf[i] * amp;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.lineTo(x0 + baseW, y0 + 22);
    ctx.lineTo(x0, y0 + 22);
    ctx.closePath();
    ctx.fillStyle = isAct ? "rgba(77, 224, 200, 0.16)" : "rgba(11, 10, 18, 0.86)";
    ctx.fill();

    // Waveform stroke
    ctx.beginPath();
    for (let i = 0; i < wf.length; i++) {
      const x = x0 + (i / (wf.length - 1)) * baseW;
      const y = y0 - wf[i] * amp;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    if (isAct) {
      ctx.strokeStyle = "#4de0c8";
      ctx.lineWidth = 2.2;
    } else {
      const r = Math.round(115 + (1 - depth) * 60);
      const g = Math.round(90 + (1 - depth) * 55);
      const b = Math.round(200 + (1 - depth) * 55);
      ctx.strokeStyle = `rgba(${r},${g},${b},${0.32 + (1 - depth) * 0.45})`;
      ctx.lineWidth = 1.1;
    }
    ctx.stroke();
  }
}

function drawSpectrum(canvas, spec, frameIdx) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#0b0a12";
  ctx.fillRect(0, 0, W, H);
  const base = frameIdx * VK_UWT_NHARM * 2;
  const mags = new Float32Array(VK_UWT_NHARM);
  let maxM = 1;
  for (let k = 0; k < VK_UWT_NHARM; k++) {
    const m = Math.hypot(spec[base + 2 * k], spec[base + 2 * k + 1]);
    mags[k] = m;
    if (m > maxM) maxM = m;
  }
  const barW = Math.max(1.5, (W - 8) / VK_UWT_NHARM);
  for (let k = 0; k < VK_UWT_NHARM; k++) {
    const norm = Math.sqrt(mags[k] / maxM); // sqrt boost so upper harmonics stay visible
    const bh = norm * (H - 8);
    ctx.fillStyle = k < 16 ? "#aa80ff" : "#4de0c8";
    ctx.fillRect(4 + k * barW, H - 4 - bh, Math.max(1, barW - 0.8), bh);
  }
}

function drawLfoCurve(canvas, lfo) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(255,255,255,0.06)";
  ctx.beginPath(); ctx.moveTo(0, H / 2); ctx.lineTo(W, H / 2); ctx.stroke();

  if (!lfo || lfo.numPoints < 2) return;
  const N = 128;
  const evalY = (u) => {
    let seg = 0;
    while (seg < lfo.numPoints - 2 && lfo.x[seg + 1] <= u) seg++;
    const x0 = lfo.x[seg], x1 = lfo.x[seg + 1];
    const y0 = lfo.y[seg], y1 = lfo.y[seg + 1];
    const t = x1 > x0 ? (u - x0) / (x1 - x0) : 1;
    const p = lfo.power[seg] || 0;
    const c = Math.abs(p) < 1e-4 ? t : Math.expm1(p * t) / Math.expm1(p);
    return y0 + (y1 - y0) * c; // Vital stores y=0 at top, y=1 at bottom
  };

  ctx.beginPath();
  for (let i = 0; i <= N; i++) {
    const u = i / N;
    const x = 4 + u * (W - 8);
    const y = 4 + evalY(u) * (H - 8);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = "#aa80ff";
  ctx.lineWidth = 1.8;
  ctx.stroke();

  ctx.lineTo(W - 4, H - 4);
  ctx.lineTo(4, H - 4);
  ctx.closePath();
  ctx.fillStyle = "rgba(170,128,255,0.14)";
  ctx.fill();
}

// ---- Render UI
function renderAll() {
  const pCount = state.presets.filter(Boolean).length;
  const wCount = state.wavetables.filter(Boolean).length;
  els.cntPresets.textContent = `${pCount}/${NUSER}`;
  els.cntWts.textContent = `${wCount}/${VK_NUWT}`;
  els.tabPresets.classList.toggle("active", state.tab === "presets");
  els.tabWts.classList.toggle("active", state.tab === "wavetables");

  const secs = buildFlashSectors(state.presets, state.wavetables, state.board, {
    projectSlots: state.projectSlots,
    allowSharedProjectSlots: state.allowSharedWt,
  });
  const projCount = Object.keys(state.projectSlots).length;
  const totalKB = Object.keys(secs).length * 4;
  els.flashStats.textContent =
    `${pCount} presets · ${wCount} WTs${projCount ? ` · ${projCount} proj slot(s) safe` : ""} · ${totalKB} KiB`;

  renderSlotList();
  renderInspector();
}

function renderSlotList() {
  const container = els.slotList;
  container.innerHTML = "";
  const q = state.filter.trim().toLowerCase();

  if (state.tab === "presets") {
    for (let b = 0; b < NBLOB; b++) {
      let blobHasMatch = false;
      const rows = [];
      for (let i = 0; i < PER_BLOB; i++) {
        const idx = b * PER_BLOB + i;
        const item = state.presets[idx];
        const tag = `U${String(idx + 1).padStart(2, "0")}`;
        if (q) {
          const hay = `${tag} ${item ? `${item.name} ${item.fullName || ""}` : "empty"}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        blobHasMatch = true;
        const row = document.createElement("div");
        const isSel = state.selected?.type === "preset" && state.selected.idx === idx;
        row.className = `slot-row${item ? "" : " empty"}${isSel ? " selected" : ""}`;
        row.draggable = !!item;

        if (item) {
          const info = unpackPatch(item.raw);
          const oscOn = info ? [1, 2, 3].filter((o) => info.p[PINDEX[`osc_${o}_on`]]).length : 0;
          const wtChips = info ? info.usedUwt.map((u) => `<span class="chip uwt">WT U${u.uwtIdx + 1}</span>`).join("") : "";
          const warnChip = item.notes && item.notes.length
            ? `<span class="chip warn" title="${escHtml(item.notes.join("\n"))}">${item.notes.length} note${item.notes.length > 1 ? "s" : ""}</span>`
            : "";
          const fullName = item.fullName ? item.fullName.replace(/\s+/g, " ").trim() : "";
          const fullChip = fullName && fullName.toUpperCase() !== item.name
            ? `<span class="slot-full" title="Full Vital preset name (the device shows ${VK_NAME_MAX - 1} characters)">${escHtml(fullName)}</span>`
            : "";
          row.innerHTML = `
            <span class="slot-id">${tag}</span>
            <div class="slot-main">
              <div class="slot-name">${escHtml(item.name)}${fullChip}</div>
              <div class="slot-meta">
                <span>${oscOn} osc · ${info ? info.mods.length : 0} mod</span>
                ${wtChips}${warnChip}
              </div>
            </div>
            <div class="slot-acts">
              <button class="btn icon sm" data-act="play" title="Audition preset (C4)">▶</button>
              <button class="btn icon sm danger" data-act="del" title="Clear slot">×</button>
            </div>
          `;
        } else {
          row.innerHTML = `
            <span class="slot-id">${tag}</span>
            <div class="slot-main"><div class="slot-name">Empty slot — drop .vital here</div></div>
          `;
        }

        row.addEventListener("click", (e) => {
          const act = e.target.closest("[data-act]")?.dataset.act;
          if (act === "play" && item) {
            e.stopPropagation();
            audio.playPreset(item.raw, state.wavetables, { midiNote: 60 });
            return;
          }
          if (act === "del" && item) {
            e.stopPropagation();
            deletePreset(idx);
            return;
          }
          state.selected = item ? { type: "preset", idx } : null;
          renderAll();
        });

        wireSlotDrag(row, "preset", idx);
        rows.push(row);
      }

      if (blobHasMatch) {
        const hdr = document.createElement("div");
        hdr.className = "section-hdr";
        hdr.innerHTML = `<span>Flash Blob ${b + 1} (U${String(b * PER_BLOB + 1).padStart(2, "0")}–U${String((b + 1) * PER_BLOB).padStart(2, "0")})</span><span>4 KiB</span>`;
        container.appendChild(hdr);
        rows.forEach((r) => container.appendChild(r));
      }
    }
  } else {
    const { counts } = getWtUsageCounts();
    for (let group = 0; group < 2; group++) {
      const start = group === 0 ? 0 : VK_UWT_DEDICATED;
      const end = group === 0 ? VK_UWT_DEDICATED : VK_NUWT;
      const hdr = document.createElement("div");
      hdr.className = "section-hdr";
      hdr.innerHTML = group === 0
        ? `<span>Dedicated User Wavetables (Slots 0–3 · U1–U8)</span><span>Always Safe</span>`
        : `<span>Extended / Project-Shared (Slots 4–7 · U9–U16)</span><span>${state.allowSharedWt ? "Unlocked" : "Protected"}</span>`;
      container.appendChild(hdr);

      for (let idx = start; idx < end; idx++) {
        const wt = state.wavetables[idx];
        const flashSlot = Math.floor(idx / 2);
        const proj = state.projectSlots[flashSlot];
        const locked = isWtSlotLockedByProject(idx);
        const tag = `U${String(idx + 1).padStart(2, "0")}`;

        if (q) {
          const hay = `${tag} ${wt ? wt.name : proj ? "project" : "empty"}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }

        const row = document.createElement("div");
        const isSel = state.selected?.type === "wt" && state.selected.idx === idx;
        row.className = `slot-row wt-row${wt ? "" : " empty"}${isSel ? " selected" : ""}${locked ? " project-locked" : ""}`;
        row.draggable = !!wt;

        if (wt) {
          row.innerHTML = `
            <span class="slot-id">${tag}</span>
            <canvas class="wt-thumb" width="66" height="24"></canvas>
            <div class="slot-main">
              <div class="slot-name">${escHtml(wt.name)}</div>
              <div class="slot-meta">
                <span>16 frames · 120 harm</span>
                <span class="chip${counts[idx] ? " uwt" : ""}">${counts[idx]} preset${counts[idx] === 1 ? "" : "s"}</span>
                ${proj ? `<span class="chip proj">Overwrites Proj Slot ${flashSlot}</span>` : ""}
              </div>
            </div>
            <div class="slot-acts">
              <button class="btn icon sm" data-act="play" title="Sweep wavetable">▶</button>
              <button class="btn icon sm danger" data-act="del" title="Delete wavetable">×</button>
            </div>
          `;
          drawMiniWave(row.querySelector("canvas"), wt.spec, 0);
        } else if (proj) {
          const pnames = proj.names.filter(Boolean).join(", ") || `Slot ${flashSlot}`;
          row.innerHTML = `
            <span class="slot-id">${tag}</span>
            <div class="slot-main">
              <div class="slot-name">Groovebox Project (${escHtml(pnames)})</div>
              <div class="slot-meta"><span class="chip proj">VKPJ Protected</span><span>Flash Slot ${flashSlot}</span></div>
            </div>
          `;
        } else {
          row.innerHTML = `
            <span class="slot-id">${tag}</span>
            <div class="slot-main"><div class="slot-name">${locked ? "Reserved for Projects (enable U9–U16 to use)" : "Empty — drop .vitaltable or .wav here"}</div></div>
          `;
        }

        row.addEventListener("click", (e) => {
          const act = e.target.closest("[data-act]")?.dataset.act;
          if (act === "play" && wt) {
            e.stopPropagation();
            audio.playWavetable(wt.spec, { midiNote: 48, sweep: true, duration: 1.8 });
            return;
          }
          if (act === "del" && wt) {
            e.stopPropagation();
            deleteWt(idx);
            return;
          }
          if (wt) {
            state.selected = { type: "wt", idx };
            state.wtFrame = 0;
            renderAll();
          }
        });

        wireSlotDrag(row, "wt", idx);
        container.appendChild(row);
      }
    }
  }
}

function wireSlotDrag(row, type, idx) {
  row.addEventListener("dragstart", (e) => {
    state.dragSrc = { type, idx };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", `${type}:${idx}`);
  });
  row.addEventListener("dragend", () => {
    state.dragSrc = null;
    row.classList.remove("drag-over");
  });
  row.addEventListener("dragover", (e) => {
    e.preventDefault();
    row.classList.add("drag-over");
  });
  row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
  row.addEventListener("drop", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    row.classList.remove("drag-over");
    els.dropOverlay.classList.remove("show");
    if (e.dataTransfer.files && e.dataTransfer.files.length) {
      await handleFileList(e.dataTransfer.files, idx);
      return;
    }
    if (state.dragSrc && state.dragSrc.type === type) {
      if (type === "preset") swapPresetSlots(state.dragSrc.idx, idx);
      else swapWtSlots(state.dragSrc.idx, idx);
    }
  });
}

function renderInspector() {
  const pane = els.inspector;
  if (!state.selected) {
    pane.innerHTML = `
      <div class="empty-inspector">
        <div id="dropHero" class="drop-hero">
          <h2>Vitalik Preset &amp; Wavetable Librarian</h2>
          <p>Drop Vital presets or wavetables anywhere, or pull the live flash bank from your FM-1 / SMK-37.</p>
          <div class="fmt-pills">
            <span class="badge acc">.vital</span>
            <span class="badge mint">.vitaltable</span>
            <span class="badge mint">.wav</span>
            <span class="badge">.vitalbank / .zip</span>
            <span class="badge">pack.json</span>
            <span class="badge">.bin</span>
          </div>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
            <button id="heroImport" class="btn primary">+ Choose Files</button>
            <button id="heroPull" class="btn mint">⬇ Pull from Device</button>
          </div>
        </div>
        <p style="font-size:11.5px;max-width:440px;">
          Supports Vitalik Patch v2 (309 Vital parameters, 16 mod slots, 4 LFO shapes, 6 FX order),
          automatic 120-harmonic Q15 FFT wavetable conversion, automatic preset↔wavetable link retargeting,
          and VKPJ 4-track project slot protection.
        </p>
      </div>
    `;
    $("heroImport")?.addEventListener("click", () => els.fileInput.click());
    $("heroPull")?.addEventListener("click", () => pullDevice());
    return;
  }

  if (state.selected.type === "preset") {
    renderPresetInspector(pane, state.selected.idx);
  } else {
    renderWtInspector(pane, state.selected.idx);
  }
}

function renderPresetInspector(pane, idx) {
  const item = state.presets[idx];
  if (!item) { state.selected = null; renderInspector(); return; }
  const info = unpackPatch(item.raw);
  if (!info) return;
  const userWtNames = getUserWtNames();
  const fmt = (id) => formatParamValue(PARAMS[PINDEX[id]].spec, info.p[PINDEX[id]], userWtNames);
  const tag = `U${String(idx + 1).padStart(2, "0")}`;

  // Build oscillator cards
  let oscHtml = "";
  for (let o = 1; o <= 3; o++) {
    const on = !!info.p[PINDEX[`osc_${o}_on`]];
    const wtIdx = info.p[PINDEX[`osc_${o}_wavetable`]] & 0x7F;
    let wtOpts = `<optgroup label="Built-in Tables (20)">`;
    BUILTIN_TABLES.forEach((nm, ti) => {
      wtOpts += `<option value="${ti}"${wtIdx === ti ? " selected" : ""}>${ti + 1}. ${escHtml(nm)}</option>`;
    });
    wtOpts += `</optgroup><optgroup label="User Wavetables (16)">`;
    for (let u = 0; u < VK_NUWT; u++) {
      const ti = VK_NTABLES + u;
      const lbl = state.wavetables[u] ? `U${u + 1}: ${state.wavetables[u].name}` : `U${u + 1} (empty)`;
      wtOpts += `<option value="${ti}"${wtIdx === ti ? " selected" : ""}>${escHtml(lbl)}</option>`;
    }
    wtOpts += `</optgroup>`;

    oscHtml += `
      <div class="osc-box${on ? "" : " off"}">
        <div class="osc-top">
          <div>
            <span class="badge ${on ? "mint" : ""}">OSC ${o} ${on ? "ON" : "OFF"}</span>
            <select class="osc-wt-sel" data-osc="${o}" style="margin-left:6px;max-width:210px;">${wtOpts}</select>
          </div>
          ${wtIdx >= VK_NTABLES && state.wavetables[wtIdx - VK_NTABLES]
            ? `<button class="btn sm" data-jump-wt="${wtIdx - VK_NTABLES}">Inspect WT →</button>`
            : ""}
        </div>
        <div class="osc-kv">
          <span>Frame: <strong>${fmt(`osc_${o}_wave_frame`)}</strong></span>
          <span>Level: <strong>${fmt(`osc_${o}_level`)}</strong></span>
          <span>Pitch: <strong>${fmt(`osc_${o}_transpose`)} / ${fmt(`osc_${o}_tune`)}</strong></span>
          <span>Unison: <strong>${fmt(`osc_${o}_unison_voices`)}v</strong></span>
          <span>Morph: <strong>${fmt(`osc_${o}_spectral_morph_type`)}</strong></span>
          <span>Dest: <strong>${fmt(`osc_${o}_destination`)}</strong></span>
        </div>
      </div>
    `;
  }

  // Filters & Envelopes
  let fltHtml = "";
  for (let f = 1; f <= 2; f++) {
    const on = !!info.p[PINDEX[`filter_${f}_on`]];
    fltHtml += `
      <div style="margin-bottom:6px;opacity:${on ? 1 : 0.45}">
        <span class="badge ${on ? "acc" : ""}">FLT ${f}</span>
        <span style="margin-left:6px;font-size:12px;">
          <strong>${fmt(`filter_${f}_model`)}</strong> (${fmt(`filter_${f}_style`)}) ·
          Cut <strong>${fmt(`filter_${f}_cutoff`)}</strong> · Res <strong>${fmt(`filter_${f}_resonance`)}</strong>
        </span>
      </div>
    `;
  }

  let envHtml = "";
  for (let e = 1; e <= 3; e++) {
    envHtml += `
      <div style="font-size:11.5px;margin-bottom:4px;color:var(--muted);">
        <strong style="color:var(--fg);font-family:var(--mono);">ENV ${e}</strong>
        A ${fmt(`env_${e}_attack`)} · D ${fmt(`env_${e}_decay`)} · S ${fmt(`env_${e}_sustain`)} · R ${fmt(`env_${e}_release`)}
      </div>
    `;
  }

  // Modulations
  const modHtml = info.mods.length
    ? info.mods.map((m) => {
        const src = SOURCE_LABELS[m.src] || `SRC ${m.src}`;
        const dst = PARAMS[m.dst]?.id || `#${m.dst}`;
        const pct = Math.round((m.amount / 127) * 100);
        return `<div class="mod-item">
          <span class="src">${escHtml(src)}</span>
          <span>→</span>
          <span class="dst">${escHtml(dst)}</span>
          <span class="amt">${pct >= 0 ? "+" : ""}${pct}%${m.bipolar ? " ±" : ""}</span>
        </div>`;
      }).join("")
    : `<div style="color:var(--dim);font-size:12px;">No active modulations</div>`;

  // FX chain
  const fxHtml = info.fxOrder.map((eIdx) => {
    const fxKey = EFFECTS[eIdx];
    const on = fxKey ? !!info.p[PINDEX[`${fxKey}_on`]] : false;
    return `<span class="fx-pill${on ? " on" : ""}">${EFFECT_LABELS[eIdx] || fxKey}</span>`;
  }).join("");

  // Import report notes
  const notesHtml = (item.notes && item.notes.length)
    ? `<div class="card">
        <div class="card-hdr"><h3 style="color:var(--amber);">Vital Conversion Notes (${item.notes.length})</h3>
        ${item.version ? `<span class="badge">Vital ${escHtml(item.version)}</span>` : ""}</div>
        <ul class="notes-list">${item.notes.map((n) => `<li>${escHtml(n)}</li>`).join("")}</ul>
      </div>`
    : (item.version ? `<div class="card" style="padding:8px 12px;"><span class="badge mint">Clean Vital ${escHtml(item.version)} import — 0 warnings</span>${item.author ? ` <span style="color:var(--muted);margin-left:8px;">by ${escHtml(item.author)}</span>` : ""}</div>` : "");

  pane.innerHTML = `
    <div class="insp-head">
      <div class="insp-title">
        <span class="badge acc">${tag}</span>
        <input id="presetNameEdit" class="name-edit" type="text" maxlength="${VK_NAME_MAX - 1}" value="${escHtml(item.name)}" title="Preset name (11 ASCII chars max)">
      </div>
      <div class="audition-bar">
        <span style="font-size:11px;color:var(--dim);margin-right:2px;">Preview:</span>
        <button class="note-btn" data-note="48">C3</button>
        <button class="note-btn" data-note="60">C4</button>
        <button class="note-btn" data-note="64">E4</button>
        <button class="note-btn" data-note="67">G4</button>
        <button id="btnStopAudio" class="btn sm">■</button>
        <button id="btnExportVkp" class="btn sm">Export .vkp</button>
      </div>
    </div>

    ${notesHtml}

    <div class="card">
      <div class="card-hdr"><h3>Oscillators</h3><span class="badge">Poly ${fmt("polyphony")} · Glide ${fmt("portamento_time")}</span></div>
      <div class="osc-grid">${oscHtml}</div>
    </div>

    <div class="two-col">
      <div class="card">
        <div class="card-hdr"><h3>Filters &amp; Envelopes</h3></div>
        ${fltHtml}
        <hr style="border:0;border-top:1px solid var(--border);margin:8px 0;">
        ${envHtml}
      </div>
      <div class="card">
        <div class="card-hdr"><h3>FX Rack Order</h3></div>
        <div class="fx-chain">${fxHtml}</div>
        <div style="margin-top:10px;font-size:11.5px;color:var(--muted);">
          Macros: <strong>M1 ${fmt("macro_control_1")}</strong> · <strong>M2 ${fmt("macro_control_2")}</strong> ·
          <strong>M3 ${fmt("macro_control_3")}</strong> · <strong>M4 ${fmt("macro_control_4")}</strong>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-hdr"><h3>LFO Shapes (16 pts, or up to 48 steps)</h3></div>
      <div class="lfo-grid">
        ${info.lfos.map((l, i) => `
          <div class="lfo-box">
            <div class="lfo-lbl"><span>LFO ${i + 1}</span><span>${l.steps ? `${l.steps} steps` : `${l.numPoints} pts`}${l.smooth ? " · smooth" : ""}</span></div>
            <canvas id="lfoCv${i}" width="180" height="52"></canvas>
          </div>
        `).join("")}
      </div>
    </div>

    <div class="card">
      <div class="card-hdr"><h3>Modulation Matrix</h3><span class="badge">${info.mods.length} / 16</span></div>
      <div class="mod-list">${modHtml}</div>
    </div>
  `;

  // Draw LFO curves
  info.lfos.forEach((l, i) => {
    const cv = $(`lfoCv${i}`);
    if (cv) drawLfoCurve(cv, l);
  });

  // Wire events
  const nameInput = $("presetNameEdit");
  nameInput.addEventListener("change", () => {
    const clean = sanitizeName(nameInput.value, VK_NAME_MAX, "PATCH");
    item.name = clean;
    item.raw = renamePatchBytes(item.raw, clean);
    nameInput.value = clean;
    renderSlotList();
    setStatus(`Renamed ${tag} to "${clean}".`);
  });

  pane.querySelectorAll(".note-btn").forEach((b) => {
    b.addEventListener("click", () => {
      audio.playPreset(item.raw, state.wavetables, { midiNote: Number(b.dataset.note) });
    });
  });
  $("btnStopAudio")?.addEventListener("click", () => audio.stopAll());
  $("btnExportVkp")?.addEventListener("click", () => {
    downloadBlob(item.raw, `${item.name.replace(/\s+/g, "_")}.vkp`);
    setStatus(`Exported ${item.name}.vkp (576 bytes).`, "ok");
  });

  pane.querySelectorAll(".osc-wt-sel").forEach((sel) => {
    sel.addEventListener("change", () => {
      const osc = Number(sel.dataset.osc);
      const val = Number(sel.value) & 0x7F;
      item.raw[OFS_P + PINDEX[`osc_${osc}_wavetable`]] = val;
      renderAll();
      setStatus(`Assigned OSC ${osc} wavetable on ${item.name}.`);
    });
  });

  pane.querySelectorAll("[data-jump-wt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tab = "wavetables";
      state.selected = { type: "wt", idx: Number(btn.dataset.jumpWt) };
      state.wtFrame = 0;
      renderAll();
    });
  });
}

function renderWtInspector(pane, idx) {
  const wt = state.wavetables[idx];
  if (!wt) { state.selected = null; renderInspector(); return; }
  const { refs } = getWtUsageCounts();
  const usedBy = refs[idx];
  const tag = `U${String(idx + 1).padStart(2, "0")}`;

  pane.innerHTML = `
    <div class="insp-head">
      <div class="insp-title">
        <span class="badge mint">WT ${tag}</span>
        <input id="wtNameEdit" class="name-edit" type="text" maxlength="${VK_UWT_NAME - 1}" value="${escHtml(wt.name)}" title="Wavetable name (15 ASCII chars max)">
      </div>
      <div class="audition-bar">
        <button id="btnPlayWtFrame" class="btn mint sm">▶ Frame</button>
        <button id="btnSweepWt" class="btn primary sm">▶ Sweep 1→16</button>
        <button id="btnStopWt" class="btn sm">■</button>
        <button id="btnExportWav" class="btn sm" title="Export 16×2048 32-bit float WAV (Vital/Serum compatible)">Export .wav</button>
        <button id="btnExportVkwt" class="btn sm" title="Export 7,700 B Vitalik raw wavetable entry">Export .vkwt</button>
      </div>
    </div>

    <div class="card">
      <div class="card-hdr">
        <h3>3D Wavetable Waterfall (16 Frames)</h3>
        <span class="badge">Flash Slot ${Math.floor(idx / 2)} · Entry ${(idx % 2) + 1} · 7,700 B</span>
      </div>
      <div class="wt-canvas-wrap">
        <canvas id="wt3d" width="520" height="220"></canvas>
        <div class="scrubber">
          <span>Frame <strong id="frameLbl">${state.wtFrame + 1}</strong> / 16</span>
          <input id="frameRange" type="range" min="0" max="15" value="${state.wtFrame}">
        </div>
      </div>
      <div class="two-col">
        <div>
          <div class="card-hdr"><h3>Selected Frame Waveform</h3></div>
          <div class="wt-canvas-wrap" style="margin:0;">
            <canvas id="wt2d" width="260" height="86"></canvas>
          </div>
        </div>
        <div>
          <div class="card-hdr"><h3>120-Harmonic Q15 Spectrum</h3></div>
          <div class="wt-canvas-wrap" style="margin:0;">
            <canvas id="wtSpec" width="260" height="86"></canvas>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-hdr"><h3>Used By Presets</h3><span class="badge">${usedBy.length}</span></div>
      ${usedBy.length
        ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${usedBy.map((u) => `<button class="btn sm" data-jump-preset="${u.idx}">U${String(u.idx + 1).padStart(2, "0")} ${escHtml(u.name)}</button>`).join("")}
          </div>`
        : `<div style="color:var(--dim);font-size:12px;">Not referenced by any preset in the current bank.</div>`}
    </div>
  `;

  const redraw = () => {
    drawWaterfall3D($("wt3d"), wt.spec, state.wtFrame);
    drawMiniWave($("wt2d"), wt.spec, state.wtFrame);
    drawSpectrum($("wtSpec"), wt.spec, state.wtFrame);
  };
  redraw();

  $("frameRange").addEventListener("input", (e) => {
    state.wtFrame = Number(e.target.value);
    $("frameLbl").textContent = String(state.wtFrame + 1);
    redraw();
  });

  const nameEdit = $("wtNameEdit");
  nameEdit.addEventListener("change", () => {
    const clean = sanitizeName(nameEdit.value, VK_UWT_NAME, "USER WT");
    wt.name = clean;
    nameEdit.value = clean;
    renderSlotList();
    setStatus(`Renamed WT ${tag} to "${clean}".`);
  });

  $("btnPlayWtFrame").addEventListener("click", () => {
    audio.playWavetable(wt.spec, { midiNote: 48, frameIdx: state.wtFrame, sweep: false, duration: 1.2 });
  });
  $("btnSweepWt").addEventListener("click", () => {
    audio.playWavetable(wt.spec, { midiNote: 48, sweep: true, duration: 2.0 });
  });
  $("btnStopWt").addEventListener("click", () => audio.stopAll());

  $("btnExportWav").addEventListener("click", () => {
    const wav = uwtSpecToWavBytes(wt.spec);
    downloadBlob(wav, `${wt.name.replace(/\s+/g, "_")}.wav`, "audio/wav");
    setStatus(`Exported ${wt.name}.wav (16 × 2048 float32 WAV).`, "ok");
  });
  $("btnExportVkwt").addEventListener("click", () => {
    const raw = packUwtEntry(wt.name, wt.spec);
    downloadBlob(raw, `${wt.name.replace(/\s+/g, "_")}.vkwt`);
    setStatus(`Exported ${wt.name}.vkwt (${VK_UWT_ENTRY_SIZE} bytes).`, "ok");
  });

  pane.querySelectorAll("[data-jump-preset]").forEach((b) => {
    b.addEventListener("click", () => {
      state.tab = "presets";
      state.selected = { type: "preset", idx: Number(b.dataset.jumpPreset) };
      renderAll();
    });
  });
}

// ---- Device MIDI Actions
async function refreshMidi() {
  try {
    const info = await midi.detectTransport();
    if (info.canShutdown) els.btnQuit.style.display = "";
    if (info.mode === "bridge") {
      els.transportBadge.className = "badge mint";
      els.transportBadge.textContent = info.detail;
    } else if (info.mode === "webmidi") {
      els.transportBadge.className = "badge acc";
      els.transportBadge.textContent = "Web MIDI";
    } else {
      els.transportBadge.className = "badge amber";
      els.transportBadge.textContent = "Offline Mode";
    }

    const { inputs, outputs, selectedOut } = await midi.listPorts();
    els.midiPortSel.innerHTML = "";
    if (!outputs.length) {
      els.midiPortSel.innerHTML = `<option value="">No MIDI port</option>`;
      return;
    }
    for (const name of outputs) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      if (name === selectedOut) opt.selected = true;
      els.midiPortSel.appendChild(opt);
    }
    // Match input by same name if present
    if (inputs.includes(selectedOut)) midi.selectedIn = selectedOut;
  } catch (err) {
    setStatus(err.message, "err");
  }
}

async function pullDevice() {
  if (state.busy) return;
  setBusy(true);
  try {
    const { info, sectors } = await midi.pullFromDevice({
      includeAllRegions: false,
      onProgress: (m, p) => { setStatus(m); setProgress(p); },
    });
    state.board = info.board;
    els.boardSel.value = info.board;
    const parsed = parseFlashSectors(sectors, info.board);
    state.presets = parsed.presets;
    state.wavetables = parsed.wavetables;
    state.projectSlots = parsed.projectSlots;
    const firstP = state.presets.findIndex(Boolean);
    const firstW = state.wavetables.findIndex(Boolean);
    state.selected = firstP >= 0 ? { type: "preset", idx: firstP } : firstW >= 0 ? { type: "wt", idx: firstW } : null;
    renderAll();
    const pCnt = state.presets.filter(Boolean).length;
    const wCnt = state.wavetables.filter(Boolean).length;
    const prCnt = Object.keys(state.projectSlots).length;
    setStatus(`Pulled ${pCnt} preset(s), ${wCnt} wavetable(s)${prCnt ? `, ${prCnt} protected project slot(s)` : ""} from ${info.fwName} (${info.board.toUpperCase()}).`, "ok");
  } catch (err) {
    setStatus(err.message, "err");
  } finally {
    setBusy(false);
    setTimeout(() => setProgress(null), 900);
  }
}

async function pushDevice() {
  if (state.busy) return;
  const pCnt = state.presets.filter(Boolean).length;
  const wCnt = state.wavetables.filter(Boolean).length;
  if (!confirm(`Write ${pCnt} preset(s) and ${wCnt} wavetable(s) to connected Vitalik hardware?\n\nSettings and protected Groovebox project slots are preserved. The device will reboot when finished.`)) {
    return;
  }
  setBusy(true);
  try {
    const res = await midi.pushToDevice(
      (board) => buildFlashSectors(state.presets, state.wavetables, board, {
        includeEmptyBlobs: true,
        includeEmptyUwtSlots: true,
        projectSlots: state.projectSlots,
        allowSharedProjectSlots: state.allowSharedWt,
      }),
      { onProgress: (m, p) => { setStatus(m); setProgress(p); } },
    );
    state.board = res.info.board;
    els.boardSel.value = res.info.board;
    setStatus(`Pushed ${res.count} sectors to ${res.info.fwName} (${res.info.board.toUpperCase()}). Device is rebooting!`, "ok");
  } catch (err) {
    setStatus(err.message, "err");
  } finally {
    setBusy(false);
    setTimeout(() => setProgress(null), 1200);
  }
}

async function backupDevice() {
  if (state.busy) return;
  setBusy(true);
  try {
    const { info, sectors } = await midi.pullFromDevice({
      includeAllRegions: true,
      onProgress: (m, p) => { setStatus(m); setProgress(p); },
    });
    const out = {};
    for (const addr of Object.keys(sectors).map(Number).sort((a, b) => a - b)) {
      out[`0x${addr.toString(16).toUpperCase().padStart(6, "0")}`] = bytesToB64(sectors[addr]);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const json = JSON.stringify({
      format: "vitalik-backup-v1",
      firmware: info.fwName,
      board: info.board,
      created: new Date().toISOString(),
      sectors: out,
    }, null, 2);
    downloadBlob(json, `vitalik-${info.board}-backup-${stamp}.json`, "application/json");
    setStatus(`Saved full flash backup (${Object.keys(sectors).length} sectors) from ${info.fwName}.`, "ok");
  } catch (err) {
    setStatus(err.message, "err");
  } finally {
    setBusy(false);
    setTimeout(() => setProgress(null), 900);
  }
}

// ---- Wire Controls & Global Drag/Drop
els.boardSel.addEventListener("change", () => { state.board = els.boardSel.value; renderAll(); });
els.midiPortSel.addEventListener("change", () => {
  midi.selectedOut = els.midiPortSel.value;
  midi.selectedIn = els.midiPortSel.value;
});
els.btnRefreshMidi.addEventListener("click", () => refreshMidi());
els.btnPull.addEventListener("click", () => pullDevice());
els.btnPush.addEventListener("click", () => pushDevice());
els.btnBackup.addEventListener("click", () => backupDevice());
els.btnQuit.addEventListener("click", async () => {
  try { await fetch("/api/shutdown", { method: "POST" }); } catch (_) {}
  setStatus("Local server stopped. You may close this browser tab.", "ok");
  window.close();
});

els.btnImportFiles.addEventListener("click", () => els.fileInput.click());
els.btnImportFolder.addEventListener("click", () => els.folderInput.click());
els.fileInput.addEventListener("change", async (e) => {
  await handleFileList(e.target.files);
  e.target.value = "";
});
els.folderInput.addEventListener("change", async (e) => {
  await handleFileList(e.target.files);
  e.target.value = "";
});

els.chkBuiltin.addEventListener("change", () => { state.preferBuiltin = els.chkBuiltin.checked; });
els.chkSharedWt.addEventListener("change", () => { state.allowSharedWt = els.chkSharedWt.checked; renderAll(); });

els.btnExportPack.addEventListener("click", () => {
  const json = exportPackJson(state.presets, state.wavetables, state.board, {
    projectSlots: state.projectSlots,
    allowSharedProjectSlots: state.allowSharedWt,
  });
  downloadBlob(json, `vitalik-${state.board}-pack.json`, "application/json");
  setStatus(`Exported vitalik-${state.board}-pack.json (${PACK_FORMAT}).`, "ok");
});

els.btnExportBin.addEventListener("click", () => {
  const bin = exportFlashBin(state.presets, state.wavetables, state.board, {
    projectSlots: state.projectSlots,
    allowSharedProjectSlots: state.allowSharedWt,
  });
  downloadBlob(bin, `vitalik-${state.board}-flash.bin`);
  setStatus(`Exported 1 MiB NOR flash image for ${state.board.toUpperCase()}.`, "ok");
});

els.btnClearAll.addEventListener("click", () => {
  if (!confirm("Clear all presets and user wavetables from the workspace?")) return;
  state.presets.fill(null);
  state.wavetables.fill(null);
  state.projectSlots = {};
  state.selected = null;
  renderAll();
  setStatus("Workspace cleared.");
});

els.tabPresets.addEventListener("click", () => { state.tab = "presets"; renderAll(); });
els.tabWts.addEventListener("click", () => { state.tab = "wavetables"; renderAll(); });
els.searchBox.addEventListener("input", (e) => { state.filter = e.target.value; renderSlotList(); });
els.btnCompact.addEventListener("click", () => compactBank());
els.btnPruneWt.addEventListener("click", () => pruneUnusedWavetables());

// Window-level drag & drop for files
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (e.dataTransfer?.types?.includes("Files")) {
    dragDepth++;
    els.dropOverlay.classList.add("show");
  }
});
window.addEventListener("dragover", (e) => {
  if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.dropOverlay.classList.remove("show");
});
window.addEventListener("drop", async (e) => {
  if (e.dataTransfer?.files?.length) {
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.classList.remove("show");
    await handleFileList(e.dataTransfer.files);
  }
});

// Init
renderAll();
refreshMidi();
