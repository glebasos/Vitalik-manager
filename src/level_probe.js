// SPDX-License-Identifier: GPL-3.0-or-later
// The compressor's level probe, as Vitalik/tools/vk_level_probe.c runs it for tools/vital_import.py: the patch plays
// a chord in Vitalik's engine (vk_probe_wasm.js: Vitalik's web/probe/vk_probe_wasm.c, the same render as the C tool,
// tools/vk_probe_render.h), and its voice bus runs through a copy of Vital's MultibandCompressor
// (vital/src/synthesis/effects/compressor.cpp, Copyright 2013-2019 Matt Tytel, GPL-3.0-or-later): the
// Linkwitz-Riley split at 120 and 2500 Hz, each band's RMS envelope, upper and lower thresholds and ratios, output
// gain, mix. Keep this file in step with vk_level_probe.c.

import { VK_PROBE_WASM_GZ_B64 } from "./vk_probe_wasm.js";
import { PATCH_SIZE, VK_NUWT, VK_UWT_ENTRY_SIZE, makeupFromMeasure } from "./vital_codec.js";

const SR = 44100.0;
let probePromise = null;

function b64Bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function loadProbe() {
  if (typeof WebAssembly === "undefined" || typeof DecompressionStream === "undefined") {
    throw new Error("this browser has no WebAssembly or DecompressionStream");
  }
  const gz = b64Bytes(VK_PROBE_WASM_GZ_B64);
  const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
  const wasm = new Uint8Array(await new Response(stream).arrayBuffer());
  const { instance } = await WebAssembly.instantiate(wasm, {});
  const x = instance.exports;
  if (x.probe_patch_size() !== PATCH_SIZE) throw new Error(`probe patch size ${x.probe_patch_size()} != ${PATCH_SIZE}`);
  return x;
}

function probe() {
  if (!probePromise) probePromise = loadProbe().catch((e) => { probePromise = null; throw e; });
  return probePromise;
}

// LinkwitzRileyFilter: two 2nd-order Butterworth sections for each of the low and high outputs
function lrCoefs(fc) {
  const w = 1.0 / Math.tan(Math.PI * fc / SR), w2 = w * w, m = 1.0 / (1.0 + Math.sqrt(2.0) * w + w2);
  const a1 = -2.0 * (1.0 - w2) * m, a2 = -(1.0 - Math.sqrt(2.0) * w + w2) * m;
  return { lo: [m, 2.0 * m, m, a1, a2], hi: [w2 * m, -2.0 * w2 * m, w2 * m, a1, a2] };
}
function bqRun(c, inp, out) {
  const [b0, b1, b2, a1, a2] = c;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < inp.length; i++) {
    const y = inp[i] * b0 + x1 * b1 + x2 * b2 + y1 * a1 + y2 * a2;
    x2 = x1; x1 = inp[i]; y2 = y1; y1 = y;
    out[i] = y;
  }
}
function lrSplit(fc, inp) {
  const c = lrCoefs(fc), t = new Float64Array(inp.length);
  const lo = new Float64Array(inp.length), hi = new Float64Array(inp.length);
  bqRun(c.lo, inp, t); bqRun(c.lo, t, lo);
  bqRun(c.hi, inp, t); bqRun(c.hi, t, hi);
  return [lo, hi];
}

const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

// Compressor::processRms + scaleOutput on one channel of one band: adds the mixed output to out
function compress(inp, out, b, atkMs, relMs, attack, release, mix) {
  let as = Math.exp(attack * 8.0 - 4.0) * atkMs * SR / 1000.0;
  let rs = Math.exp(release * 8.0 - 4.0) * relMs * SR / 1000.0;
  let ut = 10 ** (clamp(b[0], -100.0, 12.0) / 20.0), lt = 10 ** (clamp(b[1], -100.0, 12.0) / 20.0);
  const ur = clamp(b[2], 0.0, 1.0) * 0.5, lr = clamp(b[3], -1.0, 1.0) * 0.5;
  const g = 10 ** (clamp(b[4], -30.0, 30.0) / 20.0);
  let hi = 0.0, lo = 0.0;
  if (as < 5.0) as = 5.0;
  if (rs < 5.0) rs = 5.0;
  ut *= ut; lt *= lt;
  for (let i = 0; i < inp.length; i++) {
    const x = inp[i], x2 = x * x;
    let n = x2 > hi ? as : rs;
    hi = (x2 + hi * n) / (n + 1.0);
    if (hi < ut) hi = ut;
    n = x2 > lo ? as : rs;
    lo = (x2 + lo * n) / (n + 1.0);
    if (lo > lt) lo = lt;
    let m = Math.pow(ut / hi, ur) * (lo > 0.0 ? Math.pow(lt / lo, lr) : 32.0);
    if (m > 32.0) m = 32.0;
    out[i] += x + (x * m * g - x) * mix;
  }
}

// comp: compressorSettings() (vital_codec.js). Returns { gain, peak } in dB / dBFS, rounded as the C tool prints
// them, or null when the patch is silent.
function measure(x, raw, comp) {
  new Uint8Array(x.memory.buffer, x.probe_patch(), PATCH_SIZE).set(raw);
  const peakI = x.probe_run();
  const ns = x.probe_frames(), unity = x.probe_unity();
  const bus = new Int32Array(x.memory.buffer, x.probe_bus(), 2 * ns);
  // the settings as tools/vital_import.py hands them over (comp.txt, %.6g)
  const c = comp.map((v) => Number(Number(v).toPrecision(6)));
  const [bands, attack, release, mix] = c;
  const bl = c.slice(4, 9), bb = c.slice(9, 14), bh = c.slice(14, 19);
  let pin = 0.0, pout = 0.0;
  for (let ch = 0; ch < 2; ch++) {
    const xs = new Float64Array(ns);
    for (let k = 0; k < ns; k++) xs[k] = bus[2 * k + ch] / unity;
    const out = new Float64Array(ns);
    if (bands === 0) {                          // kMultiband: low | band | high
      const [lo, rest] = lrSplit(120.0, xs);
      const [bd, hi] = lrSplit(2500.0, rest);
      compress(lo, out, bl, 2.8, 40.0, attack, release, mix);
      compress(bd, out, bb, 1.4, 28.0, attack, release, mix);
      compress(hi, out, bh, 0.7, 15.0, attack, release, mix);
    } else if (bands === 1) {                   // kLowBand: low | the rest with the band's settings
      const [lo, rest] = lrSplit(120.0, xs);
      compress(lo, out, bl, 2.8, 40.0, attack, release, mix);
      compress(rest, out, bb, 1.4, 28.0, attack, release, mix);
    } else if (bands === 2) {                   // kHighBand: the rest with the band's settings | high
      const [bd, hi] = lrSplit(2500.0, xs);
      compress(bd, out, bb, 1.4, 28.0, attack, release, mix);
      compress(hi, out, bh, 0.7, 15.0, attack, release, mix);
    } else {                                    // kSingleBand: the band's settings on all of it
      compress(xs, out, bb, 1.4, 28.0, attack, release, mix);
    }
    for (let k = 0; k < ns; k++) { pin += xs[k] * xs[k]; pout += out[k] * out[k]; }
  }
  if (pin <= 0.0 || peakI < 1) return null;
  return {
    gain: Number((10.0 * Math.log10(pout / pin)).toFixed(2)),
    peak: Number((20.0 * Math.log10(peakI / 32768.0)).toFixed(2)),
  };
}

function loadUwt(x, uwtEntries) {
  const mem = new Uint8Array(x.memory.buffer, x.probe_uwt(), VK_NUWT * VK_UWT_ENTRY_SIZE);
  mem.fill(0);
  for (let i = 0; i < VK_NUWT; i++) if (uwtEntries[i]) mem.set(uwtEntries[i], i * VK_UWT_ENTRY_SIZE);
  x.probe_uwt_scan();
}

// The compressor's level put back into a converted patch.
//   raw: the patch (576 bytes); comp: report.comp; uwtEntries: [16] packed user wavetable entries (packUwtEntry) or
//   null, in their slots U01..U16, as the patch refers to them.
// Returns { raw, note }: the patch (the same when nothing is done) and the report's note.
export async function compressorMakeup(raw, comp, uwtEntries) {
  if (!comp) return { raw, note: null };
  let x;
  try {
    x = await probe();
  } catch (e) {
    return { raw, note: `compressor: no level make-up (${e.message || e})` };
  }
  loadUwt(x, uwtEntries);
  const m = measure(x, raw, comp);
  if (!m) return { raw, note: "compressor: no level make-up (the patch is silent in the probe)" };
  return makeupFromMeasure(raw, m.gain, m.peak);
}
