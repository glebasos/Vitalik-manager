// SPDX-License-Identifier: GPL-3.0-only
// Vitalik v2 complete Vital preset (.vital), wavetable (.vitaltable, .wav), archive (.vitalbank, .zip),
// and FM-1 / SMK-37 flash sector codec. Pure ES module with zero external dependencies.

import {
  BUILTIN_TABLES,
  EFFECTS,
  FLAG_MOD,
  LFO_MAX_POINTS,
  MODULATION_FIELDS,
  NUM_ENV,
  NUM_LFO,
  NUM_MOD,
  NUM_OSC,
  PARAMS,
  PINDEX,
  P_COUNT,
  SOURCES,
  VITAL_EFFECTS,
  fromStore,
  pyRound,
  toStore,
} from "./param_spec.js";

// ---- Vitalik binary & flash constants (exact match with firmware/src/store.h, synth_parameters.h, wavetable.h, vk_proj.h)
export const STORE_MAGIC = 0x4B4C5456;       // "VTLK"
export const SLOT_MAGIC = 0x544F4C53;        // "SLOT"
export const SLOT_AREA_MAGIC = (SLOT_MAGIC ^ STORE_MAGIC) >>> 0; // 0x1F031805
export const UWT_MAGIC = 0x54575556;         // "VUWT"
export const PROJ_MAGIC = 0x4A504B56;        // "VKPJ"

export const NBLOB = 8;
export const NSLOT = 8;
export const SLOT_SECT = 4;
export const SECTOR_SIZE = 4096;
export const SECTOR_MAX = SECTOR_SIZE - 12;
export const SLOT_MAX = SLOT_SECT * SECTOR_SIZE - 12;

export const FM1_SETTINGS_AT = 0x000FC000;
export const FM1_BLOBS_AT = 0x000F4000;
export const FM1_SLOTS_AT = 0x00097000;

export const SMK_SETTINGS_AT = 0x0009D000;
export const SMK_BLOBS_AT = 0x0009E000;
export const SMK_OWNER_AT = 0x000AF000;
export const SMK_SLOTS_AT = 0x000C2000;

export const VK_NFACT = 48;
export const VK_NTABLES = 20;
export const VK_NFRAMES = 16;
export const VK_UWT_PER_SLOT = 2;
export const VK_NUWT = NSLOT * VK_UWT_PER_SLOT;        // 16 (U1..U8 dedicated, U9..U16 shared w/ Projects)
export const VK_UWT_DEDICATED = 8;                     // slots 0..3 -> U1..U8
export const VK_TOTAL_TABLES = VK_NTABLES + VK_NUWT;   // 36
export const VK_UWT_NHARM = 120;
export const VK_UWT_NAME = 16;
export const VK_UWT_ENTRY_SIZE = 4 + VK_UWT_NAME + VK_NFRAMES * VK_UWT_NHARM * 4; // 7700
export const VK_UWT_SLOT_SIZE = VK_UWT_ENTRY_SIZE * VK_UWT_PER_SLOT;              // 15400

export const VK_NAME_MAX = 12;
export const VK_PATCH_VERSION = 2;
export const FX_N = EFFECTS.length; // 6

const align = (n, a) => Math.ceil(n / a) * a;
export const OFS_VERSION = 0;
export const OFS_NAME = 1;
export const OFS_P = OFS_NAME + VK_NAME_MAX;                            // 13
export const OFS_MOD_SRC = OFS_P + P_COUNT;                             // 322
export const OFS_MOD_DST = align(OFS_MOD_SRC + NUM_MOD, 2);             // 338
export const LINE_SIZE = 2 + 3 * LFO_MAX_POINTS;                        // 50
export const OFS_LFO = OFS_MOD_DST + 2 * NUM_MOD;                       // 370
export const OFS_FX = OFS_LFO + NUM_LFO * LINE_SIZE;                    // 570
export const PATCH_SIZE = align(OFS_FX + FX_N, 2);                      // 576
export const PER_BLOB = Math.floor(SECTOR_MAX / PATCH_SIZE);            // 7
export const BLOB_PAYLOAD_SIZE = PER_BLOB * PATCH_SIZE;                 // 4032
export const NUSER = PER_BLOB * NBLOB;                                  // 56
export const PACK_FORMAT = "vitalik-flash-v2";

// ---- CRC32 (IEEE 802.3, matches platform.c)
const CRC_TBL = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? ((c >>> 1) ^ 0xEDB88320) : (c >>> 1);
  CRC_TBL[i] = c >>> 0;
}

export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TBL[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (~c) >>> 0;
}

// ---- Encoding / String helpers
export function sanitizeName(name, maxLen, fallback = "IMPORTED") {
  const s = String(name || "")
    .toUpperCase()
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
  return (s || fallback).slice(0, maxLen - 1);
}

// Words that say what kind of sound a preset is, not which one it is: dropped first when a name is too long.
const NAME_CATEGORY = new Set(["VITAL", "PRESET", "MIDI", "LEAD", "LD", "BASS", "BS", "PAD", "PD", "PLUCK", "PL",
  "SYNTH", "SY", "KEY", "KEYS", "KY"]);
const NAME_STOP = new Set(["THE", "A", "AN", "OF", "AND", "TO", "AKA", "FT", "FEAT"]);

/** The .vital preset_name, or the file name when the preset name has no letters in it ("534455534354"). */
export function presetSourceName(presetName, fallbackName) {
  const n = String(presetName || "");
  return /[A-Za-z]/.test(n) ? n : (fallbackName || n);
}

const trimCut = (s) => s.replace(/[ \-_.]+$/, "");

/** A preset name shortened to maxLen - 1 chars so it still says which preset it is ("COOL - LEGEND LEAD - PARTY
 *  ROCK" -> "PARTY ROCK"). A name that fits comes back as sanitizeName gives it. Must match fit_name in Vitalik's
 *  tools/vital_import.py character for character (tests/verify_codec.mjs). */
export function fitName(name, maxLen) {
  const lim = maxLen - 1;
  const s = sanitizeName(name, 1 << 20);
  if (s.length <= lim) return s;
  const segs = [];
  for (const raw of s.split(/ +- +|\|/)) {
    const seg = raw.replace(/[()[\]{}_]/g, " ").split(" ").filter(Boolean);
    if (seg.length) segs.push(seg);
  }
  if (!segs.length) return trimCut(s.slice(0, lim)) || "IMPORTED";
  let keep = segs.filter((w) => !w.every((t) => NAME_CATEGORY.has(t)));
  if (!keep.length) keep = segs;
  keep = keep.map((w) => {
    const r = w.filter((t) => !NAME_CATEGORY.has(t));
    return r.length ? r : w;
  });
  while (keep.length > 1 && keep.flat().join(" ").length > lim) keep.shift();
  let words = keep.flat();
  const size = () => words.join(" ").length;
  if (size() > lim) {
    const r = words.filter((t) => !NAME_STOP.has(t));
    if (r.length) words = r;
  }
  // take the vowels out of the longest word of minLen chars or more
  const squeeze = (minLen) => {
    while (size() > lim) {
      let best = -1;
      words.forEach((t, i) => {
        if (t.length >= minLen && /[AEIOU]/.test(t.slice(1)) && (best < 0 || t.length > words[best].length)) best = i;
      });
      if (best < 0) return;
      words[best] = words[best][0] + words[best].slice(1).replace(/[AEIOU]/g, "");
    }
  };
  // drop words from the end while what is left is still long enough
  const drop = (keepAtLeast) => {
    while (size() > lim && words.length > 1 && words.slice(0, -1).join(" ").length >= keepAtLeast) words.pop();
  };
  squeeze(6);
  if (size() > lim && words.length > 1 && /^[0-9]+$/.test(words[words.length - 1])) {
    words.splice(-2, 2, words[words.length - 2] + words[words.length - 1]); // CYBRPNK 2077 -> CYBRPNK2077
  }
  drop(8);
  squeeze(4);
  drop(5);
  return trimCut(words.join(" ").slice(0, lim)) || "IMPORTED";
}

export function b64ToBytes(b64) {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(u8) {
  if (typeof Buffer !== "undefined") return Buffer.from(u8).toString("base64");
  let s = "";
  const chunk = 8192;
  for (let i = 0; i < u8.length; i += chunk) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(s);
}

const clampInt = (v, lo, hi) => {
  const iv = pyRound(v);
  return iv < lo ? lo : iv > hi ? hi : iv;
};

// ---- Radix-2 in-place FFT (N = 2048)
export const WT_N = 2048;

export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wRe = Math.cos(ang), wIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let curRe = 1, curIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j], uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nRe;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

// Precomputed 512-point cosine/sine basis for peak normalization (exact match with gen_vitalik.py & vital_import.py)
const NORM_N = 512;
const COS_NORM = new Float64Array(NORM_N * VK_UWT_NHARM);
const SIN_NORM = new Float64Array(NORM_N * VK_UWT_NHARM);
for (let i = 0; i < NORM_N; i++) {
  const base = (2 * Math.PI * i) / NORM_N;
  const off = i * VK_UWT_NHARM;
  for (let k = 0; k < VK_UWT_NHARM; k++) {
    const a = base * (k + 1);
    COS_NORM[off + k] = Math.cos(a);
    SIN_NORM[off + k] = Math.sin(a);
  }
}

// ==============================================================================
// Wavetable rendering (.vitaltable, embedded .vital wavetables, .wav)
// ==============================================================================
function powerScale(t, p) {
  if (Math.abs(p) < 0.01) return t; // futils::powerScale kMinPower
  return Math.expm1(p * t) / Math.expm1(p);
}

function interpKeyframes(kfs, pos) {
  const sorted = [...kfs].sort((a, b) => (a.position || 0) - (b.position || 0));
  if (sorted.length === 1 || pos <= (sorted[0].position || 0)) return [sorted[0], sorted[0], 0];
  const last = sorted[sorted.length - 1];
  if (pos >= (last.position || 0)) return [last, last, 0];
  for (let i = 0; i < sorted.length - 1; i++) {
    const p0 = sorted[i].position || 0, p1 = sorted[i + 1].position || 0;
    if (pos >= p0 && pos <= p1) {
      return [sorted[i], sorted[i + 1], p1 > p0 ? (pos - p0) / (p1 - p0) : 0];
    }
  }
  return [last, last, 0];
}

function sampleLinear(arr, pos, wrap = false) {
  const n = arr.length;
  if (!n) return 0;
  if (wrap) {
    let p = pos % n;
    if (p < 0) p += n;
    const i0 = Math.floor(p), i1 = (i0 + 1) % n, f = p - i0;
    return arr[i0] * (1 - f) + arr[i1] * f;
  }
  if (pos <= 0) return arr[0];
  if (pos >= n - 1) return arr[n - 1];
  const i0 = Math.floor(pos), f = pos - i0;
  return arr[i0] * (1 - f) + arr[i0 + 1] * f;
}

function decodeWaveData(b64) {
  const raw = b64ToBytes(b64);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Float64Array(WT_N);
  if (raw.byteLength === WT_N * 4) {
    for (let i = 0; i < WT_N; i++) out[i] = dv.getFloat32(i * 4, true);
  } else if (raw.byteLength === WT_N * 2) {
    for (let i = 0; i < WT_N; i++) out[i] = dv.getInt16(i * 2, true) / 32768;
  } else if (raw.byteLength >= 4) {
    const cnt = raw.byteLength >> 2;
    const tmp = new Float64Array(cnt);
    for (let i = 0; i < cnt; i++) tmp[i] = dv.getFloat32(i * 4, true);
    for (let i = 0; i < WT_N; i++) out[i] = sampleLinear(tmp, (i * (cnt - 1)) / (WT_N - 1));
  }
  return out;
}

// ---- Vital wavetable sources, ported from vital/src/common/wavetable (wave_source.cpp, wave_line_source.cpp,
// file_source.cpp, wavetable_component.cpp, wavetable_creator.cpp) and common/line_generator.cpp.

// WavetableComponent::interpolate: which keyframes a frame position reads, by interpolation_style
// (0 none: hold the keyframe at or before the position, 1 linear, 2 cubic).
function keyframeSpan(kfs, pos, style) {
  const s = [...kfs].sort((a, b) => (a.position || 0) - (b.position || 0));
  const n = s.length;
  let index = 0;
  for (const k of s) { if (pos < (k.position || 0)) break; index++; }
  index -= 1;
  const from = s[Math.min(Math.max(index, 0), n - 1)];
  if (index < 0 || index >= n - 1 || style === 0) return { mode: "copy", from };
  const to = s[index + 1];
  const pf = from.position || 0, pt = to.position || 0;
  const t = (pos - pf) / (pt - pf);
  if (style === 2) {
    const prev = s[index - 1 < 0 ? index + 1 : index - 1];
    const next = s[index + 2 >= n ? index : index + 2];
    return { mode: "cubic", prev, from, to, next, t,
             rp: pf - (prev.position || 0), r: pt - pf, rn: (next.position || 0) - pt };
  }
  return { mode: "linear", from, to, t };
}

function cubicTween(p0, p1, p2, p3, rp, r, rn, t) {
  const sFrom = rp > 0 ? (p2 - p0) / (1 + rp / r) : 0;
  const sTo = rn > 0 ? (p3 - p1) / (1 + rn / r) : 0;
  const d = p2 - p1;
  return p1 + (p2 - p1) * t + t * (1 - t) * ((1 - t) * (sFrom - d) + t * (d - sTo));
}

const NRC = WT_N / 2 + 1; // WaveFrame::kNumRealComplex

function toSpectrum(w) {
  const re = Float64Array.from(w), im = new Float64Array(WT_N);
  fft(re, im, false);
  return { re, im };
}

function fromHalfSpectrum(re, im) { // bins 0..N/2 -> real time-domain frame
  const R = new Float64Array(WT_N), I = new Float64Array(WT_N);
  for (let k = 0; k < NRC; k++) {
    R[k] = re[k]; I[k] = im[k];
    if (k > 0 && k < WT_N / 2) { R[WT_N - k] = re[k]; I[WT_N - k] = -im[k]; }
  }
  I[0] = 0; I[WT_N / 2] = 0;
  fft(R, I, true);
  return R;
}

// arg(conj(X) Y): a half-turn is +pi (a delta at the branch cut would otherwise flip on rounding noise)
function phaseDelta(X, Y, k) {
  const d = Math.atan2(X.re[k] * Y.im[k] - X.im[k] * Y.re[k], X.re[k] * Y.re[k] + X.im[k] * Y.im[k]);
  return Math.abs(d) > Math.PI - 1e-6 ? Math.PI : d;
}

// WaveSourceKeyframe::linearFrequencyInterpolate
function linearFrequencyInterpolate(A, B, t) {
  const re = new Float64Array(NRC), im = new Float64Array(NRC);
  for (let k = 0; k < NRC; k++) {
    const af = Math.sqrt(Math.hypot(A.re[k], A.im[k])), at = Math.sqrt(Math.hypot(B.re[k], B.im[k]));
    let amp = af + (at - af) * t;
    amp *= amp;
    const pf = Math.atan2(A.im[k], A.re[k]);
    const delta = phaseDelta(A, B, k);
    const ph = af === 0 ? Math.atan2(B.im[k], B.re[k]) : pf + t * delta;
    re[k] = amp * Math.cos(ph); im[k] = amp * Math.sin(ph);
  }
  re[0] = A.re[0] + (B.re[0] - A.re[0]) * t; im[0] = 0;
  re[NRC - 1] = A.re[NRC - 1] + (B.re[NRC - 1] - A.re[NRC - 1]) * t; im[NRC - 1] = 0;
  return fromHalfSpectrum(re, im);
}

// WaveSourceKeyframe::cubicFrequencyInterpolate
function cubicFrequencyInterpolate(P, A, B, N, rp, r, rn, t) {
  const re = new Float64Array(NRC), im = new Float64Array(NRC);
  const mag = (X, k) => Math.hypot(X.re[k], X.im[k]);
  const arg = (X, k) => Math.atan2(X.im[k], X.re[k]);
  const dArg = phaseDelta;
  for (let k = 0; k < NRC; k++) {
    const ap = Math.sqrt(mag(P, k)), af = Math.sqrt(mag(A, k)), at = Math.sqrt(mag(B, k)), an = Math.sqrt(mag(N, k));
    let amp = cubicTween(ap, af, at, an, rp, r, rn, t);
    amp *= amp;
    const phPrev = arg(P, k);
    let phFrom = phPrev; if (af) phFrom += dArg(P, A, k);
    let phTo = phFrom; if (at) phTo += dArg(A, B, k);
    let phNext = phTo; if (an) phNext += dArg(B, N, k);
    const ph = cubicTween(phPrev, phFrom, phTo, phNext, rp, r, rn, t);
    re[k] = amp * Math.cos(ph); im[k] = amp * Math.sin(ph);
  }
  for (const k of [0, NRC - 1]) {
    re[k] = cubicTween(P.re[k], A.re[k], B.re[k], N.re[k], rp, r, rn, t); im[k] = 0;
  }
  return fromHalfSpectrum(re, im);
}

// WaveSource (and Shepard Tone Source): interpolation 0 = time, 1 = frequency (Vital's default)
function renderWaveSource(comp, waves, spectra, pos) {
  const kfs = comp.keyframes || [];
  const sp = keyframeSpan(kfs, pos, Math.round(comp.interpolation_style ?? 1));
  const freq = Math.round(comp.interpolation ?? 1) === 1;
  const w = (k) => waves.get(k) || new Float64Array(WT_N);
  const S = (k) => { if (!spectra.has(k)) spectra.set(k, toSpectrum(w(k))); return spectra.get(k); };
  if (sp.mode === "copy") return Float64Array.from(w(sp.from));
  if (sp.mode === "linear") {
    if (freq) return linearFrequencyInterpolate(S(sp.from), S(sp.to), sp.t);
    const a = w(sp.from), b = w(sp.to), out = new Float64Array(WT_N);
    for (let i = 0; i < WT_N; i++) out[i] = a[i] + (b[i] - a[i]) * sp.t;
    return out;
  }
  if (freq) return cubicFrequencyInterpolate(S(sp.prev), S(sp.from), S(sp.to), S(sp.next), sp.rp, sp.r, sp.rn, sp.t);
  const p = w(sp.prev), a = w(sp.from), b = w(sp.to), q = w(sp.next), out = new Float64Array(WT_N);
  for (let i = 0; i < WT_N; i++) out[i] = cubicTween(p[i], a[i], b[i], q[i], sp.rp, sp.r, sp.rn, sp.t);
  return out;
}

// LineGenerator state from a Line Source keyframe ({ line: { num_points, points, powers, smooth }, pull_power })
function lineState(kf) {
  const ln = kf.line || kf; // older/hand-made files may put the line fields on the keyframe itself
  const pts = ln.points || [0, 1, 1, 0];
  const pw = ln.powers || [];
  const n = Math.max(0, Math.min(Math.round(ln.num_points ?? (pts.length >> 1)), pts.length >> 1));
  const xs = [], ys = [], ps = [];
  for (let i = 0; i < n; i++) { xs.push(+pts[2 * i]); ys.push(+pts[2 * i + 1]); ps.push(+(pw[i] || 0)); }
  return { xs, ys, ps, smooth: !!ln.smooth, pull: +(kf.pull_power || 0) };
}

// LineGenerator::render (loop off) at WaveFrame resolution, then WaveLineSourceKeyframe::render: 1 - 2y
function renderLine(st) {
  const out = new Float64Array(WT_N);
  const n = st.xs.length;
  if (!n) return out;
  const pt = (i) => [st.xs[i % n] + (i >= n ? 1 : 0), st.ys[i % n]];
  let idx = 0, last = pt(0), cur = pt(0), power = 0;
  for (let i = 0; i < WT_N; i++) {
    const x = i / (WT_N - 1);
    let t = 1;
    if (cur[0] > last[0]) t = (x - last[0]) / (cur[0] - last[0]);
    if (st.smooth) t = 0.5 * Math.sin((t - 0.5) * Math.PI) + 0.5;
    t = Math.max(0, Math.min(1, powerScale(t, power)));
    const y = last[1] + t * (cur[1] - last[1]);
    out[i] = 1 - 2 * y;
    while (x > cur[0] && idx < n) {
      power = st.ps[idx % n];
      idx++;
      last = cur;
      cur = pt(idx);
      if (idx >= n) break;
    }
  }
  return out;
}

// WaveLineSourceKeyframe::interpolate: points and powers move between keyframes, t warped by the pull power
function renderLineSource(comp, pos) {
  const sp = keyframeSpan(comp.keyframes || [], pos, Math.round(comp.interpolation_style ?? 1));
  const a = lineState(sp.from);
  if (sp.mode === "copy") return renderLine(a);
  const b = lineState(sp.to); // Vital has no cubic line interpolation; cubic falls back to linear
  if (b.xs.length !== a.xs.length) return renderLine(a);
  const t = powerScale(sp.t, a.pull - b.pull);
  const mix = (u, v) => u.map((x, i) => x + (v[i] - x) * t);
  return renderLine({ xs: mix(a.xs, b.xs), ys: mix(a.ys, b.ys), ps: mix(a.ps, b.ps), smooth: a.smooth });
}

// FileSource: int16 PCM padded like FileSource::loadBuffer for Catmull-Rom reads
function decodeFileSourcePcm(b64) {
  const raw = b64ToBytes(b64 || "");
  const size = raw.byteLength >> 1;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const buf = new Float64Array(size + 6);
  for (let i = 0; i < size; i++) buf[i + 1] = dv.getInt16(i * 2, true) / 32768;
  buf[0] = buf[1];
  for (let i = 1; i < 6; i++) buf[size + i] = buf[size];
  return { buf, size };
}

function fileSample(pcm, position) { // FileSourceKeyframe::getScaledInterpolatedSample
  const p = Math.max(0, Math.min(pcm.size - 1, position));
  const s = Math.floor(p), t = p - s, b = pcm.buf;
  const ht = t * 0.5, ht2 = t * ht, ht3 = ht2 * t, h3t3 = ht3 * 3;
  return (2 * ht2 - ht3 - ht) * b[s] + (h3t3 - 5 * ht2 + 1) * b[s + 1] +
         (ht + 4 * ht2 - h3t3) * b[s + 2] + (ht3 - ht2) * b[s + 3];
}

function fileCycle(pcm, startIndex, ws) {
  const out = new Float64Array(WT_N);
  for (let i = 0; i < WT_N; i++) out[i] = fileSample(pcm, startIndex + (i / WT_N) * ws);
  return out;
}

// FileSourceKeyframe::render for fade_style 0 wave blend, 1 none, 2 time, 3 frequency
function renderFileSource(comp, pcm, pos) {
  const out = new Float64Array(WT_N);
  if (!pcm || pcm.size <= 0) return out;
  const ws = +(comp.window_size || WT_N);
  const kfs = comp.keyframes || [];
  let sp = 0, wf = 1;
  if (kfs.length) {
    const s = keyframeSpan(kfs, pos, Math.round(comp.interpolation_style ?? 1));
    const k0 = s.from, k1 = s.mode === "copy" ? s.from : s.to, t = s.mode === "copy" ? 0 : s.t;
    sp = (+k0.start_position || 0) + ((+k1.start_position || 0) - (+k0.start_position || 0)) * t;
    wf = (+(k0.window_fade ?? 1)) + ((+(k1.window_fade ?? 1)) - (+(k0.window_fade ?? 1))) * t;
  }
  const fade = Math.round(comp.fade_style ?? 0);
  let frame;
  if (fade === 0) {
    const ratio = ws / WT_N;
    const start = Math.floor(sp / ratio + ws / 2 + WT_N / 2) % WT_N;
    frame = out;
    for (let i = 0; i < WT_N; i++) frame[(start + i) % WT_N] = fileSample(pcm, sp + (i / WT_N) * ws);
    const fadeSamples = Math.floor(wf * WT_N);
    const fadeSize = fadeSamples * ratio;
    for (let i = 0; i < fadeSamples; i++) {
      const t = fadeSamples > 1 ? i / (fadeSamples - 1) : 0;
      const f = 0.5 + 0.5 * Math.cos(Math.PI * t);
      const wi = (start + i) % WT_N;
      frame[wi] += (fileSample(pcm, sp + ws + t * fadeSize) - frame[wi]) * f;
    }
  } else {
    const cycles = sp / ws, c0 = Math.floor(cycles), tr = cycles - c0;
    const a = fileCycle(pcm, c0 * ws, ws);
    if (fade === 1) frame = a;
    else {
      const b = fileCycle(pcm, (c0 + 1) * ws, ws);
      if (fade === 2) { frame = a; for (let i = 0; i < WT_N; i++) frame[i] += (b[i] - a[i]) * tr; }
      else frame = linearFrequencyInterpolate(toSpectrum(a), toSpectrum(b), tr);
    }
  }
  if (comp.normalize_mult ?? true) { // WaveFrame::normalize(normalize_gain)
    let mx = 0;
    for (let i = 0; i < WT_N; i++) mx = Math.max(mx, Math.abs(frame[i]));
    const g = 1 / Math.max(comp.normalize_gain ? 1e-7 : 1, mx);
    for (let i = 0; i < WT_N; i++) frame[i] *= g;
  }
  return frame;
}

function applyModifier(frame, comp, pos) {
  const kfs = comp.keyframes || [];
  if (!kfs.length) return frame;
  const [k0, k1, t] = interpKeyframes(kfs, pos);
  const kv = (name, def = 0) => (k0[name] ?? def) * (1 - t) + (k1[name] ?? def) * t;
  const type = comp.type || "";

  if (type === "Wave Folder") {
    const boost = Math.max(1, kv("fold_boost", 1));
    const out = new Float64Array(WT_N);
    for (let i = 0; i < WT_N; i++) {
      const m = ((frame[i] * boost + 1) % 4 + 4) % 4;
      out[i] = Math.abs(m - 2) - 1;
    }
    return out;
  }
  if (type === "Wave Warp") {
    const hp = kv("horizontal_power", 0), vp = kv("vertical_power", 0);
    const hAsym = !!comp.horizontal_asymmetric, vAsym = !!comp.vertical_asymmetric;
    const out = new Float64Array(WT_N);
    for (let i = 0; i < WT_N; i++) {
      const u = i / WT_N;
      const uw = hAsym
        ? powerScale(u, hp)
        : (u < 0.5 ? 0.5 * powerScale(2 * u, hp) : 1 - 0.5 * powerScale(2 * (1 - u), hp));
      let y = sampleLinear(frame, uw * WT_N, true);
      if (Math.abs(vp) > 1e-4) {
        if (vAsym) y = 2 * powerScale(Math.max(0, Math.min(1, 0.5 * (y + 1))), vp) - 1;
        else y = Math.sign(y) * powerScale(Math.max(0, Math.min(1, Math.abs(y))), vp);
      }
      out[i] = y;
    }
    return out;
  }
  if (type === "Wave Window") {
    const left = Math.max(0, Math.min(0.5, kv("left_position", 0)));
    const right = Math.max(0.5, Math.min(1, kv("right_position", 1)));
    const out = new Float64Array(WT_N);
    for (let i = 0; i < WT_N; i++) {
      const u = i / WT_N;
      let w = 1;
      if (left > 1e-5 && u < left) w = 0.5 - 0.5 * Math.cos(Math.PI * u / left);
      else if (right < 1 - 1e-5 && u > right) w = 0.5 - 0.5 * Math.cos(Math.PI * (1 - u) / (1 - right));
      out[i] = frame[i] * w;
    }
    return out;
  }
  if (type === "Phase Shift" || type === "Frequency Filter") {
    const re = Float64Array.from(frame);
    const im = new Float64Array(WT_N);
    fft(re, im, false);
    if (type === "Phase Shift") {
      const ph = kv("phase", 0), mix = kv("mix", 1), style = Math.round(comp.style || 0);
      for (let k = 1; k <= WT_N / 2; k++) {
        const mag = Math.hypot(re[k], im[k]), ang = Math.atan2(im[k], re[k]);
        let nr = re[k], ni = im[k];
        if (style === 0) {
          const c = Math.cos(ph * k), s = Math.sin(ph * k);
          nr = re[k] * ((1 - mix) + mix * c) - im[k] * (mix * s);
          ni = re[k] * (mix * s) + im[k] * ((1 - mix) + mix * c);
        } else if (style === 1) {
          const a = (k & 1) ? -ph : ph, c = Math.cos(a), s = Math.sin(a);
          nr = re[k] * ((1 - mix) + mix * c) - im[k] * (mix * s);
          ni = re[k] * (mix * s) + im[k] * ((1 - mix) + mix * c);
        } else if (style === 2) {
          nr = mag * ((1 - mix) * Math.cos(ang) + mix * Math.cos(ph * k));
          ni = mag * ((1 - mix) * Math.sin(ang) + mix * Math.sin(ph * k));
        } else {
          nr = mag * Math.cos(ph);
          ni = mag * Math.sin(ph);
        }
        re[k] = nr; im[k] = ni;
        if (k < WT_N / 2) { re[WT_N - k] = nr; im[WT_N - k] = -ni; }
      }
    } else {
      const cutoff = kv("cutoff", 4), shape = kv("shape", 0.5), style = Math.round(comp.style || 0);
      const c = Math.pow(2, cutoff), slope = 1 + shape * 16;
      re[0] = 0; im[0] = 0;
      for (let k = 1; k <= WT_N / 2; k++) {
        let g = 1;
        if (style === 0) g = Math.max(0, Math.min(1, 1 - (k - c) / Math.max(1, c / slope)));
        else if (style === 1) g = Math.max(0, Math.min(1, (k - c) / Math.max(1, c / slope)));
        else if (style === 2) {
          const z = (k - c) / Math.max(1, c * (1.1 - shape));
          g = Math.exp(-0.5 * z * z);
        } else g = 0.5 + 0.5 * Math.cos(Math.PI * k / Math.max(1, c));
        re[k] *= g; im[k] *= g;
        if (k < WT_N / 2) { re[WT_N - k] *= g; im[WT_N - k] *= g; }
      }
    }
    fft(re, im, true);
    return re;
  }
  if (type === "Slew Limiter") {
    const up = kv("up_run_rise", 0), dn = kv("down_run_rise", 0);
    const maxUp = up > 1e-4 ? 2 / (up * WT_N) : 10, maxDn = dn > 1e-4 ? 2 / (dn * WT_N) : 10;
    const out = Float64Array.from(frame);
    for (let pass = 0; pass < 2; pass++) {
      let cur = out[WT_N - 1];
      for (let i = 0; i < WT_N; i++) {
        const d = out[i] - cur;
        cur = d > maxUp ? cur + maxUp : d < -maxDn ? cur - maxDn : out[i];
        out[i] = cur;
      }
    }
    return out;
  }
  return frame;
}

export function renderVitalWavetable(wtJson) {
  const name = sanitizeName(wtJson.name || "VITAL WT", VK_UWT_NAME);
  const groups = (wtJson.groups || []).filter((g) => (g.components || []).length);
  const frames = Array.from({ length: VK_NFRAMES }, () => new Float64Array(WT_N));

  for (const grp of groups) {
    const comps = grp.components;
    const cache = comps.map((c) => {
      if (c.type === "Audio File Source") return decodeFileSourcePcm(c.audio_file);
      if (c.type === "Wave Source" || c.type === "Shepard Tone Source") {
        const waves = new Map();
        for (const kf of c.keyframes || []) if (kf.wave_data) waves.set(kf, decodeWaveData(kf.wave_data));
        return { waves, spectra: new Map() };
      }
      return null;
    });

    for (let fi = 0; fi < VK_NFRAMES; fi++) {
      const pos = Math.round((fi * 255) / (VK_NFRAMES - 1)); // Vitalik frame fi <- Vital wave frame 17 * fi
      let gframe = new Float64Array(WT_N);
      for (let ci = 0; ci < comps.length; ci++) { // a source replaces the group's frame, a modifier reshapes it
        const comp = comps[ci], type = comp.type || "", kfs = comp.keyframes || [];
        if (type === "Wave Source" || type === "Shepard Tone Source") {
          if (kfs.length) gframe = renderWaveSource(comp, cache[ci].waves, cache[ci].spectra, pos);
        } else if (type === "Audio File Source") {
          gframe = renderFileSource(comp, cache[ci], pos);
        } else if (type === "Line Source") {
          if (kfs.length) gframe = renderLineSource(comp, pos);
        } else {
          gframe = applyModifier(gframe, comp, pos);
        }
      }
      for (let i = 0; i < WT_N; i++) frames[fi][i] += gframe[i] / Math.max(1, groups.length); // groups average
    }
  }
  if (wtJson.remove_all_dc ?? true) {
    for (let fi = 0; fi < VK_NFRAMES; fi++) {
      let mean = 0;
      for (let i = 0; i < WT_N; i++) mean += frames[fi][i];
      mean /= WT_N;
      for (let i = 0; i < WT_N; i++) frames[fi][i] -= mean;
    }
  }
  return { name, frames };
}

export function wavBytesToFrames(u8, frameSize = 2048) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength < 44 || String.fromCharCode(...u8.subarray(0, 4)) !== "RIFF" ||
      String.fromCharCode(...u8.subarray(8, 12)) !== "WAVE") {
    throw new Error("Not a valid RIFF/WAVE file");
  }
  let pos = 12, fmt = 1, nch = 1, bits = 16, dataOff = 0, dataLen = 0;
  while (pos + 8 <= u8.byteLength) {
    const id = String.fromCharCode(u8[pos], u8[pos + 1], u8[pos + 2], u8[pos + 3]);
    const sz = dv.getUint32(pos + 4, true);
    if (id === "fmt " && sz >= 16) {
      fmt = dv.getUint16(pos + 8, true);
      nch = dv.getUint16(pos + 10, true);
      bits = dv.getUint16(pos + 22, true);
      if (fmt === 0xFFFE && sz >= 26) fmt = dv.getUint16(pos + 32, true);
    } else if (id === "data") {
      dataOff = pos + 8;
      dataLen = Math.min(sz, u8.byteLength - dataOff);
      break;
    }
    pos += 8 + sz + (sz & 1);
  }
  if (!dataLen) throw new Error("WAV has no data chunk");
  const bps = bits >> 3;
  const nTotal = Math.floor(dataLen / (bps * nch));
  const mono = new Float64Array(nTotal);
  for (let i = 0; i < nTotal; i++) {
    let acc = 0;
    for (let ch = 0; ch < nch; ch++) {
      const o = dataOff + (i * nch + ch) * bps;
      if (fmt === 3 && bits === 32) acc += dv.getFloat32(o, true);
      else if (fmt === 1 && bits === 16) acc += dv.getInt16(o, true) / 32768;
      else if (fmt === 1 && bits === 8) acc += (u8[o] - 128) / 128;
      else if (fmt === 1 && bits === 24) {
        let v = u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16);
        if (v >= 0x800000) v -= 0x1000000;
        acc += v / 8388608;
      } else if (fmt === 1 && bits === 32) acc += dv.getInt32(o, true) / 2147483648;
      else throw new Error(`Unsupported WAV format (tag=${fmt}, bits=${bits})`);
    }
    mono[i] = acc / nch;
  }
  let fs = frameSize;
  if (nTotal < fs) fs = [1024, 512, 256, 128].find((c) => nTotal >= c) || Math.max(1, nTotal);
  const nIn = Math.max(1, Math.floor(nTotal / fs));
  const frames = [];
  for (let f = 0; f < VK_NFRAMES; f++) {
    const idx = nIn > 1 ? (f * (nIn - 1)) / (VK_NFRAMES - 1) : 0;
    const i0 = Math.floor(idx), i1 = Math.min(nIn - 1, i0 + 1), fr = idx - i0;
    const cy = new Float64Array(WT_N);
    for (let i = 0; i < WT_N; i++) {
      const s = (i * (fs - 1)) / (WT_N - 1);
      const a = sampleLinear(mono.subarray(i0 * fs, (i0 + 1) * fs), s);
      const b = sampleLinear(mono.subarray(i1 * fs, (i1 + 1) * fs), s);
      cy[i] = a * (1 - fr) + b * fr;
    }
    let mean = 0;
    for (let i = 0; i < WT_N; i++) mean += cy[i];
    mean /= WT_N;
    for (let i = 0; i < WT_N; i++) cy[i] -= mean;
    frames.push(cy);
  }
  return frames;
}

export function framesToUwtSpec(frames) {
  // One gain for the whole table (its loudest frame peaks at 0.9 FS): the frames keep their relative levels,
  // as Vital plays them, instead of each frame being normalized on its own.
  const spec = new Int16Array(VK_NFRAMES * VK_UWT_NHARM * 2);
  const re = new Float64Array(WT_N), im = new Float64Array(WT_N);
  const hRe = new Float64Array(VK_NFRAMES * VK_UWT_NHARM), hIm = new Float64Array(VK_NFRAMES * VK_UWT_NHARM);
  let pk = 0;
  for (let fi = 0; fi < VK_NFRAMES; fi++) {
    const x = frames[fi], h = fi * VK_UWT_NHARM;
    let mean = 0;
    for (let i = 0; i < WT_N; i++) mean += x[i];
    mean /= WT_N;
    for (let i = 0; i < WT_N; i++) { re[i] = x[i] - mean; im[i] = 0; }
    fft(re, im, false);
    const scale = 2 / WT_N;
    for (let k = 0; k < VK_UWT_NHARM; k++) {
      hRe[h + k] = re[k + 1] * scale;
      hIm[h + k] = -im[k + 1] * scale;
    }
    for (let i = 0; i < NORM_N; i++) {
      let y = 0;
      const off = i * VK_UWT_NHARM;
      for (let k = 0; k < VK_UWT_NHARM; k++) y += COS_NORM[off + k] * hRe[h + k] + SIN_NORM[off + k] * hIm[h + k];
      const ay = Math.abs(y);
      if (ay > pk) pk = ay;
    }
  }
  if (pk > 1e-7) {
    const g = (0.9 * 32767) / pk;
    for (let j = 0; j < VK_NFRAMES * VK_UWT_NHARM; j++) {
      spec[2 * j] = clampInt(hRe[j] * g, -32767, 32767);
      spec[2 * j + 1] = clampInt(hIm[j] * g, -32767, 32767);
    }
  }
  return spec;
}

export function specFingerprint(spec) {
  const u8 = new Uint8Array(spec.buffer, spec.byteOffset, spec.byteLength);
  let h1 = crc32(u8), h2 = 2166136261;
  for (let i = 0; i < u8.length; i += 3) h2 = Math.imul(h2 ^ u8[i], 16777619) >>> 0;
  return `${h1.toString(16).padStart(8, "0")}_${h2.toString(16).padStart(8, "0")}`;
}

// Reconstruct time-domain waveform from Vitalik's 120-harmonic Q15 spectrum for visualization / WAV export
export function uwtSpecToWaveform(spec, frameIdx, numSamples = 256) {
  const out = new Float32Array(numSamples);
  const f = Math.max(0, Math.min(VK_NFRAMES - 1, frameIdx));
  const base = f * VK_UWT_NHARM * 2;
  const inv = 1 / 32767;
  // Use inverse FFT when numSamples is a power of 2 >= 256 for speed
  if (numSamples >= 256 && (numSamples & (numSamples - 1)) === 0) {
    const re = new Float64Array(numSamples);
    const im = new Float64Array(numSamples);
    const maxH = Math.min(VK_UWT_NHARM, (numSamples >> 1) - 1);
    for (let k = 1; k <= maxH; k++) {
      const a = spec[base + 2 * (k - 1)] * inv;
      const b = spec[base + 2 * (k - 1) + 1] * inv;
      // x[n] = sum a cos(w) + b sin(w) = IFFT of N/2 * (a - i b) at +k and N/2 * (a + i b) at N-k
      re[k] = 0.5 * a * numSamples;
      im[k] = -0.5 * b * numSamples;
      re[numSamples - k] = 0.5 * a * numSamples;
      im[numSamples - k] = 0.5 * b * numSamples;
    }
    fft(re, im, true);
    for (let i = 0; i < numSamples; i++) out[i] = re[i];
    return out;
  }
  for (let i = 0; i < numSamples; i++) {
    const baseAng = (2 * Math.PI * i) / numSamples;
    let s = 0;
    for (let k = 0; k < VK_UWT_NHARM; k++) {
      const a = baseAng * (k + 1);
      s += spec[base + 2 * k] * Math.cos(a) + spec[base + 2 * k + 1] * Math.sin(a);
    }
    out[i] = s * inv;
  }
  return out;
}

// Export a Vitalik UWT spectrum back out as a 16-frame x 2048-sample 32-bit float WAV (Serum/Vital compatible)
export function uwtSpecToWavBytes(spec, sampleRate = 44100) {
  const totalSamples = VK_NFRAMES * WT_N;
  const dataBytes = totalSamples * 4;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 3, true);          // IEEE float
  dv.setUint16(22, 1, true);          // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 4, true);
  dv.setUint16(32, 4, true);
  dv.setUint16(34, 32, true);
  writeStr(36, "data");
  dv.setUint32(40, dataBytes, true);
  let off = 44;
  for (let f = 0; f < VK_NFRAMES; f++) {
    const wf = uwtSpecToWaveform(spec, f, WT_N);
    for (let i = 0; i < WT_N; i++) {
      dv.setFloat32(off, wf[i], true);
      off += 4;
    }
  }
  return new Uint8Array(buf);
}

// ==============================================================================
// Vital preset (.vital) -> Vitalik vk_patch_t (576 bytes, v2)
// Exact parity with Vitalik/tools/vital_import.py
// ==============================================================================
const VITAL_NUM_EFFECTS = VITAL_EFFECTS.length;

export function decodeFloatToOrder(code, size) {
  let c = Math.trunc(code);
  const order = Array.from({ length: size }, (_, i) => i);
  for (let i = 0; i < size; i++) {
    const remaining = size - i;
    const index = remaining - 1;
    const inversions = ((c % remaining) + remaining) % remaining;
    c = Math.trunc(c / remaining);
    const placement = order[index - inversions];
    for (let j = index - inversions; j < index; j++) order[j] = order[j + 1];
    order[index] = placement;
  }
  return order;
}

const BUILTIN_SHAPES = {
  sine: 0,
  sin: 0,
  triangle: 51,
  tri: 51,
  init: 102,
  saw: 102,
  "init saw": 102,
  square: 153,
};

export function matchBuiltinTable(wtJson) {
  const nm = String(wtJson?.name || "").trim().toLowerCase();
  if (nm in BUILTIN_SHAPES) return [0, BUILTIN_SHAPES[nm]];
  if (nm === "basic shapes") return [0, null];
  return null;
}

function evalLineOnGrid(xs, ys, pw, grid) {
  const n = xs.length;
  const out = new Float64Array(grid.length);
  let seg = 0;
  for (let gi = 0; gi < grid.length; gi++) {
    const g = grid[gi];
    while (seg < n - 2 && xs[seg + 1] <= g) seg++;
    const x0 = xs[seg], x1 = xs[seg + 1];
    const y0 = ys[seg], y1 = ys[seg + 1];
    const t = x1 > x0 ? (g - x0) / (x1 - x0) : 1.0;
    const p = pw[seg];
    const curved = Math.abs(p) < 1e-4 ? t : Math.expm1(p * t) / Math.expm1(p);
    out[gi] = y0 + (y1 - y0) * curved;
  }
  return out;
}

function reduceLine(xsIn, ysIn, pwIn, maxPts) {
  const G = 1024;
  const grid = new Float64Array(G);
  const weight = new Float64Array(G);
  for (let i = 0; i < G; i++) {
    grid[i] = (i + 0.5) / G;
    weight[i] = 1.5 - grid[i];
  }
  const ref = evalLineOnGrid(xsIn, ysIn, pwIn, grid);
  const xs = [...xsIn], ys = [...ysIn], pw = [...pwIn];
  while (xs.length > maxPts) {
    let best = 1, bestErr = Infinity;
    for (let i = 1; i < xs.length - 1; i++) {
      const tx = xs.slice(0, i).concat(xs.slice(i + 1));
      const ty = ys.slice(0, i).concat(ys.slice(i + 1));
      const tp = pw.slice(0, i).concat(pw.slice(i + 1));
      const cur = evalLineOnGrid(tx, ty, tp, grid);
      let err = 0;
      for (let g = 0; g < G; g++) err += Math.abs(cur[g] - ref[g]) * weight[g];
      err /= G;
      if (err < bestErr) { best = i; bestErr = err; }
    }
    xs.splice(best, 1);
    ys.splice(best, 1);
    pw.splice(best, 1);
  }
  return [xs, ys, pw];
}

// LFO line flags (byte 1 of a line): Vital's smooth, and a line of flat steps and jumps only (a gate, a step
// sequence), kept as up to LINE_MAX_STEPS (x, y) byte pairs in the 48 point bytes, num_points = the step count
export const LINE_SMOOTH = 1, LINE_STEPS = 2;
export const LINE_MAX_STEPS = (3 * LFO_MAX_POINTS) >> 1;   // 24

// a line made only of flat segments and vertical jumps -> its steps [x, y], each held to the next; else null
export function lineSteps(xs, ys) {
  const steps = [];
  for (let i = 0; i + 1 < xs.length; i++) {
    const dx = xs[i + 1] - xs[i], dy = ys[i + 1] - ys[i];
    if (Math.abs(dx) < 1e-6) continue;          // a jump
    if (Math.abs(dy) > 1e-6) return null;       // a slope: not a step line
    if (!steps.length || Math.abs(steps[steps.length - 1][1] - ys[i]) > 1e-6) steps.push([xs[i], ys[i]]);
  }
  return steps.length ? steps : null;
}

// a line of equal steps (step k from k / n to (k + 1) / n): only their y, 12 bits each for up to 32 steps (two steps in
// three bytes: low byte of the first, high nibbles, then the second's high byte), else a byte each for up to 48
export const LINE_GRID = 4;
export const LINE_MAX_GRID = 3 * LFO_MAX_POINTS;      // 48
export const LINE_MAX_GRID12 = 2 * LFO_MAX_POINTS;    // 32

// a step line whose steps all start on a k / n (n <= LINE_MAX_GRID, the smallest such) -> the y of its n equal steps;
// else null
export function lineGrid(xs, ys) {
  const steps = lineSteps(xs, ys);
  if (!steps || Math.abs(steps[0][0]) > 1e-6) return null;
  for (let n = 1; n <= LINE_MAX_GRID; n++) {
    if (steps.every(([x]) => Math.abs(x * n - pyRound(x * n)) < 1e-4)) {
      const cells = [];
      let j = 0;
      for (let k = 0; k < n; k++) {
        while (j + 1 < steps.length && pyRound(steps[j + 1][0] * n) <= k) j++;
        cells.push(steps[j][1]);
      }
      return cells;
    }
  }
  return null;
}

// n equal steps -> a LINE_GRID line; each step's output (Vital plays 1 - y) times scale, about 0.5 when bipolar
export function packGrid(cells, scale = 1.0, bipolar = false) {
  const n = cells.length;
  const c = bipolar ? 0.5 : 0.0;
  const ys = cells.map((y) => 1.0 - (c + (1.0 - y - c) * scale));
  const out = new Uint8Array(LINE_SIZE);
  out[0] = n;
  out[1] = LINE_GRID;
  if (n <= LINE_MAX_GRID12) {
    const q = ys.map((y) => clampInt(y * 4095, 0, 4095));
    if (n & 1) q.push(0);
    for (let j = 0; 2 * j < q.length; j++) {
      const a = q[2 * j], b = q[2 * j + 1];
      out[2 + 3 * j] = a & 255;
      out[3 + 3 * j] = (a >> 8) | ((b & 15) << 4);
      out[4 + 3 * j] = b >> 4;
    }
  } else {
    ys.forEach((y, k) => { out[2 + k] = clampInt(y * 255, 0, 255); });
  }
  return out;
}

// step k's y in a LINE_GRID line (raw = the line's 50 bytes), 0..4095
export function lineGridY(raw, off, k) {
  const n = raw[off];
  if (n > LINE_MAX_GRID12) return Math.trunc(raw[off + 2 + k] * 4095 / 255);
  const b = off + 2 + 3 * (k >> 1);
  return (k & 1) ? (raw[b + 1] >> 4) | (raw[b + 2] << 4) : raw[b] | ((raw[b + 1] & 15) << 8);
}

// a LineGenerator's JSON -> [xs, ys, powers, smooth] (none: LineGenerator::initTriangle)
export function linePoints(lfo) {
  if (!lfo || typeof lfo !== "object" || !Array.isArray(lfo.points)) {
    return [[0.0, 0.5, 1.0], [1.0, 0.0, 1.0], [0.0, 0.0, 0.0], false];
  }
  const npts = Math.trunc(lfo.num_points ?? (lfo.points.length >> 1));
  const xs = [], ys = [];
  for (let i = 0; i < npts; i++) {
    xs.push(Number(lfo.points[2 * i] ?? 0));
    ys.push(Number(lfo.points[2 * i + 1] ?? 0));
  }
  const pw = (lfo.powers || []).slice(0, npts).map(Number);
  while (pw.length < xs.length) pw.push(0.0);
  return [xs, ys, pw, !!lfo.smooth];
}

const PITCH_DST = /^(osc_\d_|sample_|voice_)(transpose|tune)$/;

// a stored modulation amount step -> the amount the engine applies, Q15 (vk_param_raw, then >> 1)
export function engineAmount(v) {
  const spec = PARAMS[PINDEX["modulation_1_amount"]].spec;
  const [vmin, vmax] = spec.store;
  const step = pyRound((spec.max - spec.min) / (vmax - vmin) * 65536.0);
  const raw = pyRound(spec.min * 65536.0) + step * (v - vmin);
  return Math.max(-65536, Math.min(65536, raw)) >> 1;
}

// LFO n as a step sequence of notes: its line has equal steps (cells) and modulates a transpose or tune. Then it is
// kept as a 12-bit grid, and if every modulation from it has the same amount, polarity and no power, each amount is
// stored one step further from zero and the line made smaller by as much, so the steps play Vital's exact pitches.
// -> [the line's scale, bipolar], or null for any other LFO
export function pitchLine(n, p, modSrc, modDst, modAmt, cells) {
  if (cells === null || cells.length > LINE_MAX_GRID12) return null;
  const src = SOURCES.indexOf(`lfo_${n + 1}`);
  const slots = [];
  for (let k = 0; k < NUM_MOD; k++) if (modSrc[k] === src && modDst[k]) slots.push(k);
  if (!slots.some((k) => PITCH_DST.test(PARAMS[modDst[k] - 1].id))) return null;
  const amts = new Set(slots.map((k) => modAmt[k]));
  const bip = new Set(slots.map((k) => p[PINDEX[`modulation_${k + 1}_bipolar`]]));
  const pwSpec = PARAMS[PINDEX["modulation_1_power"]].spec;
  if (amts.size !== 1 || amts.has(null) || bip.size !== 1 ||
      slots.some((k) => p[PINDEX[`modulation_${k + 1}_power`]] !== toStore(pwSpec, 0.0))) return [1.0, false];
  const a = [...amts][0];
  const spec = PARAMS[PINDEX["modulation_1_amount"]].spec;
  let v = toStore(spec, a);
  const want = Math.abs(a) * 32768.0;
  const nv = v + (a > 0 ? 1 : -1);
  if (Math.abs(engineAmount(v)) < want && spec.store[0] <= nv && nv <= spec.store[1]) v = nv;
  const got = Math.abs(engineAmount(v));
  if (!got) return [1.0, false];
  for (const k of slots) p[PINDEX[`modulation_${k + 1}_amount`]] = v;
  return [Math.min(1.0, want / got), [...bip][0] !== 0];
}

// a LineGenerator's JSON -> a line (50 bytes); pitch: the line plays notes (pitchLine), kept as a grid of 12-bit steps
export function packLine(lfo, notes, which, pitch = null) {
  let [xs, ys, pw, smooth] = linePoints(lfo);
  if (pitch !== null) return packGrid(lineGrid(xs, ys), ...pitch);
  if (xs.length > LFO_MAX_POINTS) {
    const steps = lineSteps(xs, ys);
    if (steps && steps.length <= LINE_MAX_STEPS &&
        new Set(steps.map(([x]) => clampInt(x * 255, 0, 255))).size === steps.length) {
      const out = new Uint8Array(LINE_SIZE);
      out[0] = steps.length;
      out[1] = LINE_STEPS;
      steps.forEach(([x, y], k) => { out[2 + 2 * k] = clampInt(x * 255, 0, 255); out[3 + 2 * k] = clampInt(y * 255, 0, 255); });
      return out;
    }
    const cells = lineGrid(xs, ys);
    if (cells !== null) return packGrid(cells);
    notes.push(`${which}: ${xs.length} points reduced to ${LFO_MAX_POINTS}`);
    [xs, ys, pw] = reduceLine(xs, ys, pw, LFO_MAX_POINTS);
  }
  const n = xs.length;
  const out = new Uint8Array(LINE_SIZE);
  out[0] = n;
  out[1] = smooth ? 1 : 0;
  let clampedPow = false;
  for (let i = 0; i < n; i++) {
    out[2 + i] = clampInt(xs[i] * 255, 0, 255);
    out[2 + LFO_MAX_POINTS + i] = clampInt(ys[i] * 255, 0, 255);
    if (Math.abs(pw[i]) * 8 > 127) clampedPow = true;
    const pb = clampInt(pw[i] * 8, -127, 127);
    out[2 + 2 * LFO_MAX_POINTS + i] = pb & 0xFF;
  }
  if (clampedPow) notes.push(`${which}: a curve power beyond +-15.9 clamped`);
  return out;
}

function parseVersion(v) {
  const parts = String(v || "1.0.0").split(".").slice(0, 3).map((x) => parseInt(x, 10));
  if (parts.some((n) => Number.isNaN(n))) return [1, 0, 0];
  while (parts.length < 3) parts.push(0);
  return parts;
}

function versionLt(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

function updateFromOlderVersion(s, versionStr) {
  const v = parseVersion(versionStr);
  if (versionLt(v, [0, 8, 1])) {
    for (let i = 0; i < 4; i++) s[`lfo_${i}_smooth_mode`] = 0.0;
  }
  if (versionLt(v, [0, 9, 0])) {
    const mods = Array.isArray(s.modulations) ? s.modulations : [];
    for (const f of [1, 2]) {
      if (s[`filter_${f}_model`] === 4) {
        s[`filter_${f}_blend`] = 0.0;
        s[`filter_${f}_style`] = 0.0;
        for (let idx = 0; idx < mods.length; idx++) {
          const m = mods[idx];
          if (m && typeof m === "object" && m.destination === `filter_${f}_blend`) {
            s[`modulation_${idx + 1}_amount`] = 0.0;
          }
        }
      }
    }
  }
}

// The same as Vitalik/tools/vital_import.py VELOCITY_BAKED, bake_mod_amount_mods, bake_saved_mod_wheel, _target_off
// and _brings_in_level (byte-for-byte parity in tests/verify_codec.mjs).
export const VELOCITY_BAKED = 0.8;              // the velocity a velocity -> modulation amount is baked at (~MIDI 100)
const MOD_AMOUNT_DST = /^modulation_(\d+)_amount$/;
const savedFloat = (s, key) => (typeof s[key] === "number" && Number.isFinite(s[key]) ? s[key] : null);

// What Vital's modulation idx (0-based) adds to its destination with its source at x, in units of the destination's
// range (ModulationConnectionProcessor: (source - bipolar / 2) x amount, or the power-morphed form). null when the
// modulation is off (zero amount or bypassed).
function modOffset(s, idx, x) {
  const g = (f, d = 0) => { const v = s[`modulation_${idx + 1}_${f}`]; return typeof v === "number" ? v : d; };
  const amt = Math.max(-1, Math.min(1, g("amount")));
  if (Math.abs(amt) < 1e-6 || g("bypass") >= 0.5) return null;
  const bip = g("bipolar") >= 0.5 ? 1 : 0, power = -g("power");
  let v;
  if (Math.abs(power) >= 0.01) {
    const shift = x * (bip + 1) - bip;
    v = Math.sign(shift) * powerScale(Math.abs(shift), power) * (1 - bip * 0.5);
  } else v = x - bip * 0.5;
  return v * amt;
}

// Vital lets a modulation set another modulation's amount (destination modulation_N_amount); Vitalik's amounts are
// not modulatable. Many presets keep a modulation at amount 0 and let the macro or the velocity open it, so without
// this the modulation is dropped as off and the sound it brings in (often an oscillator's level) is gone. A source
// with a saved value (a macro, the mod wheel) adds its output at that value to the amount, which is exact; velocity,
// which is played, is baked at VELOCITY_BAKED. The amount's range is -1..1 (destination scale 2), and the sum is
// clamped to -1..1 as Vital clamps it. Other sources (envelopes, LFOs) cannot be baked and stay skipped.
export function bakeModAmountMods(s, notes) {
  const mods = Array.isArray(s.modulations) ? s.modulations : [];
  for (let idx = 0; idx < mods.length; idx++) {
    const m = mods[idx];
    if (!m || typeof m !== "object") continue;
    const hit = MOD_AMOUNT_DST.exec(String(m.destination || ""));
    const src = String(m.source || "");
    if (!hit) continue;
    let x, how;
    if (src === "velocity") { x = VELOCITY_BAKED; how = `velocity baked at ${VELOCITY_BAKED}`; }
    else if (src.startsWith("macro_control_") || src === "mod_wheel") {
      x = savedFloat(s, src);
      if (x === null) continue;
      how = `${src} saved at ${x.toFixed(2)}`;
    } else continue;
    const off = modOffset(s, idx, x);
    if (off === null) continue;
    const dst = m.destination;
    const base = savedFloat(s, dst) || 0;
    s[dst] = Math.max(-1, Math.min(1, base + off * 2));
    s[`modulation_${idx + 1}_amount`] = 0;          // done: no longer a modulation of its own
    const k = Number(hit[1]);
    const target = k <= mods.length ? mods[k - 1] : {};
    const what = target && typeof target === "object" ? `${target.source ?? "?"} -> ${target.destination ?? "?"}` : dst;
    notes.push(`modulation ${what}: amount ${+base.toPrecision(3)} -> ${+s[dst].toPrecision(3)} (${how}; Vitalik cannot modulate it)`);
  }
}

// Vital restores the mod wheel saved in a preset; Vitalik's wheel is live MIDI and starts at 0. Each modulation
// from the wheel adds its output at the saved position to its destination's value (ModulationConnectionProcessor:
// (source - bipolar / 2) x amount x range, or the power-morphed form), so the preset sounds as saved.
// (Modulations of a modulation's amount are bakeModAmountMods'.)
export function bakeSavedModWheel(s, notes) {
  const w = s.mod_wheel;
  if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) return;
  const mods = Array.isArray(s.modulations) ? s.modulations : [];
  for (let idx = 0; idx < mods.length; idx++) {
    const m = mods[idx];
    if (!m || typeof m !== "object" || m.source !== "mod_wheel" || !(m.destination in PINDEX)
        || MOD_AMOUNT_DST.test(m.destination)) continue;
    const off = modOffset(s, idx, w);
    if (off === null) continue;
    const dst = m.destination, spec = PARAMS[PINDEX[dst]].spec;
    const base = typeof s[dst] === "number" && Number.isFinite(s[dst]) ? s[dst] : spec.default;
    s[dst] = Math.max(spec.min, Math.min(spec.max, base + off * (spec.max - spec.min)));
    notes.push(`mod wheel saved at ${w.toFixed(2)}: ${dst} set to ${+s[dst].toPrecision(3)} (the wheel adds on top)`);
  }
}

// A destination whose block is off in the preset (osc_2_level with osc_2_on 0, reverb_dry_wet with reverb_on 0,
// sample_level with sample_on 0): a modulation there is not heard.
function targetOff(s, dst) {
  const parts = dst.split("_");
  for (const key of [parts.length > 2 ? `${parts[0]}_${parts[1]}_on` : null, `${parts[0]}_on`]) {
    if (key && key !== dst && key in s) {
      const v = savedFloat(s, key);
      return v !== null && v < 0.5;
    }
  }
  return false;
}

// A modulation of a sound source's level that is 0 in the preset: the source is heard only through it.
function bringsInLevel(s, dst) {
  if (!(dst === "sample_level" || /^osc_\d_level$/.test(dst))) return false;
  const lv = savedFloat(s, dst);
  return lv !== null && lv < 1e-3 && !targetOff(s, dst);
}

// ==============================================================================
// Vital's SAMPLE source -> a wavetable an envelope scans (Vitalik has no room for recorded samples).
// The same as Vitalik/tools/vital_import.py convert_sample (byte-for-byte parity in tests/verify_codec.mjs).
// ==============================================================================
const SAMPLE_ROOT_HZ = 440 * 2 ** ((60 - 69) / 12);   // Vital plays a keytracked sample as recorded at MIDI 60
const SAMPLE_SCAN_POWER = -5.0;                        // the scan envelope's decay power: frames packed into the attack
const SAMPLE_MIN_CLARITY = 0.6;                        // below this the sample is noise-like: it stays white noise

const pyMedian = (a) => {
  const s = [...a].sort((x, y) => x - y), n = s.length;
  return n & 1 ? s[n >> 1] : 0.5 * (s[n / 2 - 1] + s[n / 2]);
};

// Sample::jsonToState: 'samples' (and 'samples_stereo') are base64 int16 PCM -> mono float, its rate
export function decodeVitalSample(sm) {
  if (!sm || typeof sm !== "object" || typeof sm.samples !== "string") return null;
  const pcm = (b64) => {
    const u8 = b64ToBytes(b64);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const out = new Float64Array(u8.byteLength >> 1);
    for (let i = 0; i < out.length; i++) out[i] = dv.getInt16(2 * i, true) / 32768;
    return out;
  };
  let x;
  try {
    x = pcm(sm.samples);
    if (typeof sm.samples_stereo === "string") {
      const r = pcm(sm.samples_stereo), n = Math.min(x.length, r.length);
      const m = new Float64Array(n);
      for (let i = 0; i < n; i++) m[i] = 0.5 * (x[i] + r[i]);
      x = m;
    }
  } catch {
    return null;
  }
  const n = Math.trunc(Number(sm.length)) || x.length;
  x = x.subarray(0, Math.max(0, Math.min(n, x.length)));
  const sr = Math.trunc(Number(sm.sample_rate)) || 44100;
  return x.length >= 256 && sr > 0 ? { x, sr } : null;
}

function rmsEnv(x, sr, hopS = 0.01) {
  const hop = Math.max(1, Math.min(x.length, Math.trunc(sr * hopS)));
  const nb = Math.max(1, Math.floor(x.length / hop));
  const env = new Float64Array(nb);
  for (let b = 0; b < nb; b++) {
    let acc = 0;
    for (let i = b * hop; i < (b + 1) * hop && i < x.length; i++) acc += x[i] * x[i];
    env[b] = Math.sqrt(acc / hop + 1e-20);
  }
  return { env, hop };
}

const argMax = (a) => { let k = 0; for (let i = 1; i < a.length; i++) if (a[i] > a[k]) k = i; return k; };

// (fundamental Hz, clarity 0..1): YIN's cumulative mean normalized difference over a few windows after the attack
export function detectSamplePitch(x, sr) {
  const { env, hop } = rmsEnv(x, sr);
  const peak = argMax(env) * hop;
  const win = Math.min(Math.floor(x.length / 2), Math.trunc(sr * 0.1));
  const tmax = Math.min(win - 2, Math.trunc(sr / 30));
  const tmin = Math.max(2, Math.trunc(sr / 4000));
  if (win < 64 || tmax <= tmin + 2) return [0, 0];
  const found = [];
  const measure = (st) => {
    if (st + win + tmax >= x.length) return;
    const seg = x.subarray(st, st + win + tmax);
    let e = 0;
    for (let i = 0; i < seg.length; i++) e += seg[i] * seg[i];
    if (Math.sqrt(e / seg.length) < 1e-4) return;
    const nfft = 1 << Math.ceil(Math.log2(seg.length + win));
    const aRe = new Float64Array(nfft), aIm = new Float64Array(nfft), bRe = new Float64Array(nfft), bIm = new Float64Array(nfft);
    aRe.set(seg); bRe.set(seg.subarray(0, win));
    fft(aRe, aIm, false); fft(bRe, bIm, false);
    for (let k = 0; k < nfft; k++) {           // A conj(B)
      const r = aRe[k] * bRe[k] + aIm[k] * bIm[k], i = aIm[k] * bRe[k] - aRe[k] * bIm[k];
      aRe[k] = r; aIm[k] = i;
    }
    fft(aRe, aIm, true);
    const cs = new Float64Array(seg.length + 1);
    for (let i = 0; i < seg.length; i++) cs[i + 1] = cs[i] + seg[i] * seg[i];
    const cmnd = new Float64Array(tmax + 1).fill(1);
    let acc = 0;
    for (let t = 1; t <= tmax; t++) {
      const d = cs[win] + (cs[t + win] - cs[t]) - 2 * aRe[t];
      acc += d;
      cmnd[t] = (d * t) / Math.max(acc, 1e-20);
    }
    let tau = -1;
    for (let t = tmin; t < tmax; t++) {
      if (cmnd[t] < 0.15) {                     // the first dip below the threshold, then its bottom
        while (t + 1 < tmax && cmnd[t + 1] < cmnd[t]) t++;
        tau = t;
        break;
      }
    }
    if (tau < 0) { tau = tmin; for (let t = tmin; t < tmax; t++) if (cmnd[t] < cmnd[tau]) tau = t; }
    let frac = 0;
    if (tau >= 1 && tau < tmax) {               // parabolic interpolation
      const a = cmnd[tau - 1], b = cmnd[tau], c = cmnd[tau + 1], den = a - 2 * b + c;
      frac = Math.abs(den) > 1e-12 ? (0.5 * (a - c)) / den : 0;
    }
    found.push([sr / (tau + Math.max(-0.5, Math.min(0.5, frac))), Math.max(0, 1 - cmnd[tau])]);
  };
  for (const dly of [0.03, 0.08, 0.15, 0.25, 0.4]) measure(peak + Math.trunc(sr * dly));
  if (!found.length) {
    // no window fits after the loudest point: a sustained loop whose loudest 10 ms falls near its end (WAKE ME
    // UP's 1 s supersaw peaks at 0.98 s). Measure 5 windows spread from its start to the last that fits instead.
    const last = x.length - win - tmax - 1;
    if (last >= 0) for (let k = 0; k < 5; k++) measure(Math.floor((k * last) / 4));
  }
  if (!found.length) return [0, 0];
  const good = found.filter(([, c]) => c >= SAMPLE_MIN_CLARITY).map(([f]) => f);
  const clarity = pyMedian(found.map(([, c]) => c));
  return [good.length ? pyMedian(good) : pyMedian(found.map(([f]) => f)), clarity];
}

// seconds from the start until the sample falls 50 dB below its peak (or ends)
export function sampleScanLength(x, sr) {
  const { env, hop } = rmsEnv(x, sr);
  const pk = argMax(env), floor = env[pk] * 10 ** (-50 / 20);
  let end = env.length;
  for (let b = pk; b < env.length; b++) if (env[b] < floor) { end = b; break; }
  return Math.max(hop, end * hop) / sr;
}

// One cycle of the sample at each time (seconds): the harmonics' magnitudes over a few periods (Hann window, bin
// P k for harmonic k), each harmonic's phase from one reference frame so the frames morph without partials cancelling
export function sampleToFrames(x, sr, f0, times) {
  const period = sr / f0;
  let nper = 4;                                 // at least 4 periods and 40 ms, a power of 2
  while (nper < 0.04 * f0) nper *= 2;
  const nh = Math.min(VK_UWT_NHARM, WT_N / 2 - 1);
  const span = nper * period, N = nper * WT_N;
  const mags = [], phs = [];
  const re = new Float64Array(N), im = new Float64Array(N);
  for (const t of times) {
    const st = Math.min(Math.max(0, t * sr), Math.max(0, x.length - 1 - span));
    for (let i = 0; i < N; i++) {
      const pos = st + i * (span / N);
      const i0 = Math.floor(pos);
      const v = i0 + 1 < x.length ? x[i0] + (x[i0 + 1] - x[i0]) * (pos - i0) : i0 === x.length - 1 && pos === i0 ? x[i0] : 0;
      re[i] = v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
      im[i] = 0;
    }
    fft(re, im, false);
    const m = new Float64Array(nh), ph = new Float64Array(nh), g = 4 / N;
    for (let k = 1; k <= nh; k++) {
      const a = re[nper * k] * g, b = im[nper * k] * g;
      m[k - 1] = Math.hypot(a, b);
      ph[k - 1] = Math.atan2(b, a);
    }
    mags.push(m); phs.push(ph);
  }
  let ref = 0, best = -1;
  mags.forEach((m, i) => { const sum = m.reduce((u, v) => u + v, 0); if (sum > best) { best = sum; ref = i; } });
  const ph = phs[ref].map((v, k) => v - (k + 1) * phs[ref][0]);   // the fundamental at phase 0
  return mags.map((m) => {
    const fr = new Float64Array(WT_N), fi = new Float64Array(WT_N);
    for (let k = 1; k <= nh; k++) {
      const a = m[k - 1] * (WT_N / 2) * Math.cos(ph[k - 1]), b = m[k - 1] * (WT_N / 2) * Math.sin(ph[k - 1]);
      fr[k] = a; fi[k] = b; fr[WT_N - k] = a; fi[WT_N - k] = -b;
    }
    fft(fr, fi, true);
    return fr;
  });
}

// Vital's SAMPLE source plays a recording; Vitalik's plays white noise and has no room for recordings (1 MiB of
// flash). A pitched sample becomes 16 cycles of it, from the attack to where it has died away, as a user wavetable on
// an oscillator that is off, at the sample's pitch, level, pan and destination; a free envelope scans the frames at
// the times they were taken (decay with SAMPLE_SCAN_POWER, sustain 0). Returns the modulation slots used.
function convertSample(s, p, modSrc, modDst, slot, allocUwt, notes, usedWtNames) {
  const sm = s.sample && typeof s.sample === "object" ? s.sample : {};
  const sname = String(sm.name || "");
  const label = sname || "?";
  if (sname.toLowerCase().includes("noise")) return slot;
  const st = (full, v) => toStore(PARAMS[PINDEX[full]].spec, v);
  const back = (full) => fromStore(PARAMS[PINDEX[full]].spec, p[PINDEX[full]]);
  const num = (k, d) => (typeof s[k] === "number" && Number.isFinite(s[k]) ? s[k] : d);
  const dec = decodeVitalSample(sm);
  if (!dec) { notes.push(`sample '${label}' has no audio: plays as white noise`); return slot; }
  const { x, sr } = dec;
  const [f0, clarity] = detectSamplePitch(x, sr);
  if (clarity < SAMPLE_MIN_CLARITY || !(f0 >= 20 && f0 <= 5000)) {
    notes.push(`sample '${label}' has no clear pitch: plays as white noise`);
    return slot;
  }
  const targetsOsc = (k, o) => PARAMS[modDst[k] - 1].id.startsWith(`osc_${o + 1}_`);
  const oscOff = (o) => !p[PINDEX[`osc_${o + 1}_on`]];
  const dropSlot = (k, n) => {
    for (let j = k; j < n - 1; j++) {
      modSrc[j] = modSrc[j + 1]; modDst[j] = modDst[j + 1];
      for (const f of MODULATION_FIELDS) p[PINDEX[`modulation_${j + 1}_${f.id}`]] = p[PINDEX[`modulation_${j + 2}_${f.id}`]];
    }
    modSrc[n - 1] = 0; modDst[n - 1] = 0;
    for (const f of MODULATION_FIELDS) p[PINDEX[`modulation_${n}_${f.id}`]] = toStore(PARAMS[PINDEX[`modulation_${n}_${f.id}`]].spec, PARAMS[PINDEX[`modulation_${n}_${f.id}`]].spec.default);
    return n - 1;
  };

  // an oscillator that is off, preferably one no modulation reaches
  const free = [];
  for (let o = 0; o < NUM_OSC; o++) if (oscOff(o)) free.push(o);
  if (!free.length) {
    notes.push(`sample '${label}': all 3 oscillators are in use, the sample is dropped`);
    p[PINDEX.sample_on] = st("sample_on", 0);
    return slot;
  }
  const reach = (o) => { let c = 0; for (let k = 0; k < slot; k++) if (targetsOsc(k, o)) c++; return c; };
  let o = free[0];
  for (const q of free) if (reach(q) < reach(o)) o = q;
  const pre = `osc_${o + 1}_`;
  for (let k = slot - 1; k >= 0; k--) if (targetsOsc(k, o)) slot = dropSlot(k, slot);

  // an envelope no live modulation uses (ENV 1 is the amp's): those only reaching other off oscillators are dropped
  const envUses = (e) => {
    const src = SOURCES.indexOf(`env_${e}`);
    let live = 0, all = 0;
    for (let k = 0; k < slot; k++) {
      if (modSrc[k] !== src) continue;
      all++;
      let dead = false;
      for (let q = 0; q < NUM_OSC; q++) if (targetsOsc(k, q) && oscOff(q) && q !== o) dead = true;
      if (!dead) live++;
    }
    return [live, all];
  };
  let env = null;
  for (let e = 2; e <= NUM_ENV; e++) if (envUses(e)[0] === 0 && (env === null || envUses(e)[1] < envUses(env)[1])) env = e;
  if (env !== null) {
    const src = SOURCES.indexOf(`env_${env}`);
    for (let k = slot - 1; k >= 0; k--) if (modSrc[k] === src) slot = dropSlot(k, slot);
  }
  const scan = env !== null && slot < NUM_MOD;

  let times, d = 0;
  if (scan) {
    const ep = `env_${env}_`;
    const length = Math.min(Math.max(sampleScanLength(x, sr), 0.05), PARAMS[PINDEX[ep + "decay"]].spec.max ** 4);
    for (const [f, v] of [["delay", 0], ["attack", 0], ["hold", 0], ["sustain", 0], ["attack_power", 0],
      ["decay", length ** 0.25], ["decay_power", SAMPLE_SCAN_POWER]]) p[PINDEX[ep + f]] = st(ep + f, v);
    for (const f of ["release", "release_power"]) p[PINDEX[ep + f]] = p[PINDEX["env_1_" + f]];   // ends with the amp's release
    d = back(ep + "decay") ** 4;
    const pw = back(ep + "decay_power");
    times = [];
    for (let k = 0; k < VK_NFRAMES; k++) {
      const y = k / (VK_NFRAMES - 1);
      times.push(Math.abs(pw) < 0.01 ? d * y : (d * Math.log1p(y * Math.expm1(pw))) / pw);
    }
  } else {
    times = new Array(VK_NFRAMES).fill(0.05);
  }
  const frames = sampleToFrames(x, sr, f0, times);
  const allocated = allocUwt ? allocUwt(sname || "SAMPLE", framesToUwtSpec(frames)) : null;
  if (allocated === null || allocated === undefined) {
    notes.push(`sample '${label}': the 16 user tables are full, the sample is dropped`);
    p[PINDEX.sample_on] = st("sample_on", 0);
    return slot;
  }

  // the oscillator: Vital's defaults, then the sample's settings
  for (let i = 0; i < P_COUNT; i++) if (PARAMS[i].id.startsWith(pre)) p[i] = toStore(PARAMS[i].spec, PARAMS[i].spec.default);
  let fpk = 0;
  for (const fr of frames) for (let i = 0; i < fr.length; i++) fpk = Math.max(fpk, Math.abs(fr[i]));
  const level = num("sample_level", PARAMS[PINDEX.sample_level].spec.default);
  const semis = 12 * Math.log2(f0 / SAMPLE_ROOT_HZ) + (num("sample_transpose", 0) || 0) + (num("sample_tune", 0) || 0);
  const tr = Math.max(-48, Math.min(48, pyRound(semis)));
  for (const [f, v] of [["on", 1], ["level", level * Math.sqrt(fpk / 0.9)], ["unison_voices", 1], ["random_phase", 0],
    ["transpose", tr], ["tune", semis - tr], ["pan", num("sample_pan", 0) || 0],
    ["destination", "sample_destination" in s ? (num("sample_destination", 0) || 0) : 3],
    ["wave_frame", scan ? PARAMS[PINDEX[pre + "wave_frame"]].spec.max : 0]]) p[PINDEX[pre + f]] = st(pre + f, v);
  p[PINDEX[pre + "wavetable"]] = VK_NTABLES + allocated;
  p[PINDEX.sample_on] = st("sample_on", 0);
  usedWtNames.push(`O${o + 1}:U${allocated + 1}(${sname || "SAMPLE"})`);
  // the sample's modulations now reach its oscillator (velocity -> sample_level is often the only way it is heard);
  // a level amount is scaled as the level is
  for (let k = 0; k < slot; k++) {
    const old = modDst[k] ? PARAMS[modDst[k] - 1].id : "";
    if (!old.startsWith("sample_")) continue;
    const tail = old.slice("sample_".length), neu = pre + tail;
    if (!(neu in PINDEX) || !(PARAMS[PINDEX[neu]].spec.flags & FLAG_MOD)) continue;
    modDst[k] = 1 + PINDEX[neu];
    if (neu === pre + "level") {
      const i = PINDEX[`modulation_${k + 1}_amount`], sp = PARAMS[i].spec;
      p[i] = toStore(sp, Math.max(-1, Math.min(1, fromStore(sp, p[i]) * Math.sqrt(fpk / 0.9))));
    }
    notes.push(`modulation ${SOURCES[modSrc[k]]} -> ${old}: now reaches osc ${o + 1}'s ${tail}`);
  }
  let how;
  if (scan) {
    modSrc[slot] = SOURCES.indexOf(`env_${env}`);
    modDst[slot] = 1 + PINDEX[pre + "wave_frame"];
    for (const f of MODULATION_FIELDS) {
      const sp = PARAMS[PINDEX[`modulation_${slot + 1}_${f.id}`]].spec;
      p[PINDEX[`modulation_${slot + 1}_${f.id}`]] = toStore(sp, f.id === "amount" ? -1 : 0);
    }
    slot++;
    how = `ENV ${env} scans it over ${d.toFixed(1)} s`;
  } else {
    how = "one cycle (no free envelope or modulation slot to scan it)";
  }
  notes.push(`sample '${label}' (${f0.toFixed(1)} Hz) became a wavetable on osc ${o + 1}: ${how}`);
  if (num("sample_keytrack", 1) < 0.5) notes.push(`sample '${label}': not keytracked in Vital; the oscillator follows the keys`);
  return slot;
}

export function convertVitalPreset(vitalJson, fallbackName, allocUwt, opts = {}) {
  const preferBuiltin = !!opts.preferBuiltin;
  const s = { ...(vitalJson.settings || {}) };
  const name = fitName(presetSourceName(vitalJson.preset_name, fallbackName), VK_NAME_MAX);
  const versionStr = String(vitalJson.synth_version || "1.0.0");
  updateFromOlderVersion(s, versionStr);

  const notes = [];
  const usedWtNames = [];
  bakeModAmountMods(s, notes);                     // first: it can give a wheel modulation its amount
  bakeSavedModWheel(s, notes);
  const p = new Int8Array(P_COUNT);

  const num = (key) => {
    const v = s[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };

  // 1. All 309 parameters
  for (let i = 0; i < P_COUNT; i++) {
    const { id: full, spec } = PARAMS[i];
    let v = spec.vital ? num(full) : null;
    if (v === null) {
      v = spec.default;
    } else if (v < spec.min - 1e-6 || v > spec.max + 1e-6) {
      if (full.endsWith("unison_voices") || full === "polyphony") {
        notes.push(`${full} ${v} clamped to ${spec.max}`);
      } else if (!full.endsWith("_tempo") && num(full.split("_")[0] + "_on") !== 0.0) {
        notes.push(`${full} ${v} outside ${spec.min}..${spec.max}, clamped`);
      }
    }
    p[i] = toStore(spec, v);
  }

  // 2. Oscillators: wavetables & pre-0.9 filter routing
  const wts = Array.isArray(vitalJson.settings?.wavetables) ? vitalJson.settings.wavetables : [];
  for (let o = 0; o < NUM_OSC; o++) {
    const pre = `osc_${o + 1}_`;
    let tbl = 0, frame = BUILTIN_SHAPES.init;
    if (p[PINDEX[pre + "on"]] && o < wts.length && wts[o] && typeof wts[o] === "object") {
      const bi = matchBuiltinTable(wts[o]);
      if (bi !== null && (preferBuiltin || bi[1] !== null)) {
        [tbl, frame] = bi;
      } else {
        const { name: wtName, frames } = renderVitalWavetable(wts[o]);
        const allocated = allocUwt ? allocUwt(wtName, framesToUwtSpec(frames)) : null;
        if (allocated !== null && allocated !== undefined) {
          tbl = VK_NTABLES + allocated;
          frame = null;
          usedWtNames.push(`O${o + 1}:U${allocated + 1}(${wtName})`);
        } else {
          [tbl, frame] = bi !== null ? bi : [0, BUILTIN_SHAPES.init];
          notes.push(`osc ${o + 1} wavetable '${wtName}': user table slots full, BASIC SHAPES used`);
        }
      }
    }
    if (frame !== null) {
      p[PINDEX[pre + "wave_frame"]] = toStore(PARAMS[PINDEX[pre + "wave_frame"]].spec, frame);
    }
    p[PINDEX[pre + "wavetable"]] = tbl;

    if (num(pre + "destination") === null) {
      const i1 = num(`filter_1_osc${o + 1}_input`), i2 = num(`filter_2_osc${o + 1}_input`);
      if (i1 !== null || i2 !== null) {
        const a = (i1 || 0) >= 0.5, b = (i2 || 0) >= 0.5;
        p[PINDEX[pre + "destination"]] = a && b ? 2 : a ? 0 : b ? 1 : 3;
      }
    }
  }

  // 3. Modulations compacted into 16 slots
  const modSrc = new Uint8Array(NUM_MOD);
  const modDst = new Uint16Array(NUM_MOD);
  const modAmt = new Array(NUM_MOD).fill(null);   // each slot's amount as Vital has it
  const mods = Array.isArray(s.modulations) ? s.modulations : [];
  let slot = 0;
  const skipped = Object.create(null);
  const mf = MODULATION_FIELDS.map((f) => f.id);
  let cands = [];                                  // [Vital index, source, destination, keep rank]
  const wheelBaked = (num("mod_wheel") || 0) > 0;

  for (let idx = 0; idx < mods.length; idx++) {
    const m = mods[idx];
    if (!m || typeof m !== "object") continue;
    const srcName = m.source || "", dstName = m.destination || "";
    if (!srcName || !dstName) continue;
    const amt = num(`modulation_${idx + 1}_amount`) || 0.0;
    if (Math.abs(amt) < 1e-6 || (num(`modulation_${idx + 1}_bypass`) || 0) >= 0.5) continue;

    let why = null;
    const srcIdx = SOURCES.indexOf(srcName);
    if (srcIdx < 0) why = `source ${srcName}`;
    else if (!(dstName in PINDEX)) why = `destination ${dstName}`;
    else if (!(PARAMS[PINDEX[dstName]].spec.flags & FLAG_MOD)) why = `destination ${dstName} (not modulatable here)`;

    if (why) {
      skipped[why] = (skipped[why] || 0) + 1;
      continue;
    }
    // what goes first when there are more than 16: a target that is off (3), a wheel modulation whose saved position
    // is baked into its destination (2), then the last in Vital's list (1); the one modulation that brings in a
    // silent source's level goes last of all (0)
    const rank = targetOff(s, dstName) ? 3
      : srcName === "mod_wheel" && wheelBaked && !MOD_AMOUNT_DST.test(dstName) ? 2
        : bringsInLevel(s, dstName) ? 0 : 1;
    cands.push([idx, srcName, dstName, rank]);
  }
  const room = NUM_MOD - ((num("sample_on") || 0) >= 0.5 ? 1 : 0);   // a sample keeps a slot to scan its frames
  if (cands.length > room) {
    const order = cands.map((_, c) => c).sort((a, b) => (cands[b][3] - cands[a][3]) || (b - a));
    const drop = new Set(order.slice(0, cands.length - room));
    for (const c of [...drop].sort((a, b) => a - b)) {
      const why = cands[c][3] === 3 ? "more than 16, its target is off"
        : cands[c][3] === 2 ? "more than 16, a mod wheel one (the saved position is baked in)" : "more than 16";
      skipped[why] = (skipped[why] || 0) + 1;
    }
    cands = cands.filter((_, c) => !drop.has(c));
  }
  for (const [idx, srcName, dstName] of cands) {
    const m = mods[idx];
    const srcIdx = SOURCES.indexOf(srcName);
    modAmt[slot] = num(`modulation_${idx + 1}_amount`);
    modSrc[slot] = srcIdx;
    modDst[slot] = 1 + PINDEX[dstName];
    for (const f of mf) {
      const dstPIdx = PINDEX[`modulation_${slot + 1}_${f}`];
      const spec = PARAMS[dstPIdx].spec;
      const v = num(`modulation_${idx + 1}_${f}`);
      p[dstPIdx] = toStore(spec, v === null ? spec.default : v);
    }
    const lm = m.line_mapping;
    if (lm && typeof lm === "object" && Array.isArray(lm.points)) {
      const pts = lm.points.map((x) => Math.round(Number(x) * 10000) / 10000);
      if (pts.length !== 4 || pts[0] !== 0 || pts[1] !== 1 || pts[2] !== 1 || pts[3] !== 0) {
        notes.push(`modulation ${srcName} -> ${dstName}: its remap curve is dropped (linear)`);
      }
    }
    if ((num(`modulation_${idx + 1}_stereo`) || 0) >= 0.5) {
      notes.push(`modulation ${srcName} -> ${dstName}: stereo dropped`);
    }
    slot++;
  }

  for (const f of mf) {
    for (let k = slot; k < NUM_MOD; k++) {
      const dstPIdx = PINDEX[`modulation_${k + 1}_${f}`];
      const spec = PARAMS[dstPIdx].spec;
      p[dstPIdx] = toStore(spec, spec.default);
    }
  }
  for (const why of Object.keys(skipped).sort()) {
    notes.push(`${skipped[why]} modulation(s) skipped: ${why}`);
  }

  // 3b. The SAMPLE source: a recorded sample becomes a wavetable on a free oscillator, scanned by a free envelope
  if ((num("sample_on") || 0) >= 0.5) {
    slot = convertSample(s, p, modSrc, modDst, slot, allocUwt, notes, usedWtNames);
  }

  // 4. LFO shapes
  const lfos = Array.isArray(s.lfos) ? s.lfos : [];
  const lineBytes = new Uint8Array(NUM_LFO * LINE_SIZE);
  for (let n = 0; n < NUM_LFO; n++) {
    const lfo = n < lfos.length ? lfos[n] : null;
    const [xs, ys] = linePoints(lfo);
    lineBytes.set(packLine(lfo, notes, `lfo ${n + 1}`, pitchLine(n, p, modSrc, modDst, modAmt, lineGrid(xs, ys))),
                  n * LINE_SIZE);
  }
  const bpm = (num("beats_per_minute") || 2.0) * 60.0;
  const synced = [];
  for (let n = 0; n < NUM_LFO; n++) {
    const sy = num(`lfo_${n + 1}_sync`) || 0;
    if (modSrc.includes(SOURCES.indexOf(`lfo_${n + 1}`)) && sy >= 1 && sy <= 3) synced.push(`lfo ${n + 1}`);
  }
  for (let n = 0; n < 4; n++) {
    const sy = num(`random_${n + 1}_sync`) || 0;
    if (SOURCES.includes(`random_${n + 1}`) && modSrc.includes(SOURCES.indexOf(`random_${n + 1}`)) && sy >= 1 && sy <= 3) {
      synced.push(`random ${n + 1}`);
    }
  }
  for (const fx of ["chorus", "flanger", "delay"]) {
    const sy = num(`${fx}_sync`) || 0;
    if ((num(`${fx}_on`) || 0) >= 0.5 && sy >= 1 && sy <= 3) synced.push(fx);
  }
  if (synced.length && Math.abs(bpm - 120.0) >= 0.5) {
    notes.push(`saved at ${bpm.toFixed(1)} BPM in Vital: set Vitalik's tempo to match (tempo-synced: ${synced.join(", ")})`);
  }

  // 5. Effect chain order
  const order = decodeFloatToOrder(num("effect_chain_order") || 0.0, VITAL_NUM_EFFECTS);
  const fxOrder = new Uint8Array(FX_N);
  let fxw = 0;
  for (const e of order) {
    const idx = EFFECTS.indexOf(VITAL_EFFECTS[e]);
    if (idx >= 0 && fxw < FX_N) fxOrder[fxw++] = idx;
  }
  for (const fx of ["compressor", "phaser", "filter_fx"]) {
    if ((num(`${fx}_on`) || 0) >= 0.5) {
      notes.push(`${fx} is on in Vital; Vitalik has none (skipped)`);
    }
  }

  // 6. Pack 576-byte vk_patch_t
  const raw = new Uint8Array(PATCH_SIZE);
  const dv = new DataView(raw.buffer);
  raw[OFS_VERSION] = VK_PATCH_VERSION;
  for (let i = 0; i < Math.min(name.length, VK_NAME_MAX - 1); i++) raw[OFS_NAME + i] = name.charCodeAt(i);
  raw.set(new Uint8Array(p.buffer), OFS_P);
  raw.set(modSrc, OFS_MOD_SRC);
  for (let i = 0; i < NUM_MOD; i++) dv.setUint16(OFS_MOD_DST + 2 * i, modDst[i], true);
  raw.set(lineBytes, OFS_LFO);
  raw.set(fxOrder, OFS_FX);

  return {
    raw,
    report: {
      name,
      mods: slot,
      wts: usedWtNames,
      notes,
      version: String(vitalJson.synth_version || "?"),
      author: String(vitalJson.author || ""),
      style: String(vitalJson.preset_style || ""),
      comments: String(vitalJson.comments || ""),
      comp: compressorSettings(s),
    },
  };
}

// ==============================================================================
// The compressor's make-up (Vitalik/tools/vital_import.py compressor_makeup, byte-for-byte). Vitalik has no
// compressor; Vital's is often an upward one (OTT style) that lifts a quiet patch by 10..15 dB. level_probe.js plays
// the patch in Vitalik's engine (WebAssembly), runs its voice bus through a copy of Vital's compressor and returns
// the gain it would have added; applyMakeup puts it back into the volume and, past the volume's +6 dB, into the
// oscillator levels. The level only: the compressor's squash and pumping are not reproduced.
// ==============================================================================
const COMP_BANDS = ["low", "band", "high"];
const COMP_BAND_FIELDS = ["upper_threshold", "lower_threshold", "upper_ratio", "lower_ratio", "gain"];
const COMP_DEFAULTS = {
  enabled_bands: 0.0, attack: 0.5, release: 0.5, mix: 1.0,
  low_upper_threshold: -28.0, low_lower_threshold: -35.0, low_upper_ratio: 0.9, low_lower_ratio: 0.8, low_gain: 16.3,
  band_upper_threshold: -25.0, band_lower_threshold: -36.0, band_upper_ratio: 0.857, band_lower_ratio: 0.8,
  band_gain: 11.7,
  high_upper_threshold: -30.0, high_lower_threshold: -35.0, high_upper_ratio: 1.0, high_lower_ratio: 0.8,
  high_gain: 16.3,
};                                              // Vital's own (synth_parameters.cpp)
export const MAKEUP_MIN_DB = 0.5;               // smaller differences are left alone
export const MAKEUP_PEAK_DBFS = 20.0 * Math.log10(23000 / 32768); // the probe's chord stays under vk_limit's knee

// The compressor's settings in the probe's order, or null when it is off
export function compressorSettings(s) {
  const get = (k) => {
    const v = s["compressor_" + k];
    return typeof v === "number" && Number.isFinite(v) ? v : COMP_DEFAULTS[k];
  };
  const on = s.compressor_on;
  if (typeof on !== "number" || !(on >= 0.5) || get("mix") <= 0.0) return null;
  const out = [pyRound(get("enabled_bands")), get("attack"), get("release"), get("mix")];
  for (const b of COMP_BANDS) for (const f of COMP_BAND_FIELDS) out.push(get(`${b}_${f}`));
  return out;
}

// The patch with gainDb more level: the volume first (up to Vital's +6 dB), then the oscillators' levels and the
// modulations into them (levels are quadratic: x k on all of them is k^2 on the amplitude, each level's top within 1).
// Returns { raw, got } (the gain it got, dB).
export function applyMakeup(patch, gainDb) {
  const buf = Uint8Array.from(patch);
  const dv = new DataView(buf.buffer);
  const p = new Int8Array(buf.buffer, OFS_P, P_COUNT);
  const sp = (i) => PARAMS[i].spec;
  const vi = PINDEX["volume"];
  const raw = fromStore(sp(vi), p[vi]);
  const db0 = Math.sqrt(Math.max(raw, 0.0)) - 80.0;
  const want = db0 + gainDb > -80.0 ? (db0 + gainDb + 80.0) ** 2 : 0.0;
  p[vi] = toStore(sp(vi), want);
  let got = Math.sqrt(Math.max(fromStore(sp(vi), p[vi]), 0.0)) - 80.0 - db0;
  const rest = gainDb - got;
  if (rest > MAKEUP_MIN_DB / 2) {
    const levels = [];
    for (let o = 0; o < 3; o++) {
      const on = PINDEX[`osc_${o + 1}_on`];
      if (fromStore(sp(on), p[on]) >= 0.5) levels.push(PINDEX[`osc_${o + 1}_level`]);
    }
    if (fromStore(sp(PINDEX["sample_on"]), p[PINDEX["sample_on"]]) >= 0.5) levels.push(PINDEX["sample_level"]);
    const dst = (k) => dv.getUint16(OFS_MOD_DST + 2 * k, true) - 1;
    const mods = [];
    for (let k = 0; k < NUM_MOD; k++) if (levels.includes(dst(k)) && buf[OFS_MOD_SRC + k]) mods.push(k);
    const amt = {};
    for (const k of mods) amt[k] = PINDEX[`modulation_${k + 1}_amount`];
    const tops = () => levels.map((li) => {
      let top = fromStore(sp(li), p[li]);
      let add = 0;
      for (const k of mods) if (dst(k) === li) add += Math.max(0.0, fromStore(sp(amt[k]), p[amt[k]]));
      return top + add;
    });
    const before = tops();
    const peak = before.length ? Math.max(...before) : 0.0;
    if (peak > 0.0) {
      const k = Math.min(10.0 ** (rest / 40.0), 1.0 / peak);
      if (k > 1.0) {
        for (const li of levels) p[li] = toStore(sp(li), fromStore(sp(li), p[li]) * k);
        for (const k2 of mods) p[amt[k2]] = toStore(sp(amt[k2]), fromStore(sp(amt[k2]), p[amt[k2]]) * k);
        const sum = (a) => a.reduce((x, y) => x + y, 0);
        got += 40.0 * Math.log10(sum(tops()) / sum(before));
      }
    }
  }
  return { raw: buf, got };
}

// What to do with a measured gain g (dB) on a patch whose output peaks at peak (dBFS): { raw, note }
export function makeupFromMeasure(patch, g, peak) {
  const fmt = (x) => (x >= 0 ? "+" : "") + x.toFixed(1);
  const room = MAKEUP_PEAK_DBFS - peak;         // Vital's compressor holds its peaks down; a plain gain would not
  const want = g > 0 ? Math.min(g, room) : g;
  if (Math.abs(want) < MAKEUP_MIN_DB) {
    const why = Math.abs(g) < MAKEUP_MIN_DB ? "" : ` (its peaks are already at ${peak.toFixed(1)} dBFS)`;
    return { raw: patch, note: `compressor: adds ${fmt(g)} dB in Vital, left as it is${why}` };
  }
  const { raw, got } = applyMakeup(patch, want);
  let msg = `compressor: adds ${fmt(g)} dB in Vital; made up ${fmt(got)} dB`;
  if (want < g - 0.05) msg += ` (held to ${fmt(want)} dB: more would push its peaks into the limiter)`;
  else if (want - got >= 1.0) msg += ` (${(want - got).toFixed(1)} dB short: the volume and the oscillator levels are at their tops)`;
  return { raw, note: msg + " (the level only, not its squash)" };
}

// ==============================================================================
// Unpack / Inspect / Edit / Retarget 576-byte vk_patch_t
// ==============================================================================
export function unpackPatch(raw) {
  if (!raw || raw.length !== PATCH_SIZE) return null;
  if (raw[OFS_VERSION] !== VK_PATCH_VERSION) return null;
  let name = "";
  for (let i = 0; i < VK_NAME_MAX; i++) {
    const c = raw[OFS_NAME + i];
    if (c === 0) break;
    if (c >= 32 && c <= 126) name += String.fromCharCode(c);
  }
  if (!name) return null;

  const p = new Int8Array(P_COUNT);
  for (let i = 0; i < P_COUNT; i++) p[i] = (raw[OFS_P + i] << 24) >> 24;

  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const mods = [];
  for (let i = 0; i < NUM_MOD; i++) {
    const src = raw[OFS_MOD_SRC + i];
    const dst = dv.getUint16(OFS_MOD_DST + 2 * i, true);
    if (src > 0 && dst > 0 && dst <= P_COUNT) {
      const amt = p[PINDEX[`modulation_${i + 1}_amount`]];
      const bipolar = p[PINDEX[`modulation_${i + 1}_bipolar`]];
      const bypass = p[PINDEX[`modulation_${i + 1}_bypass`]];
      mods.push({ slot: i, src, dst: dst - 1, amount: amt, bipolar: !!bipolar, bypass: !!bypass });
    }
  }

  const lfos = [];
  for (let n = 0; n < NUM_LFO; n++) {
    const off = OFS_LFO + n * LINE_SIZE;
    const x = [], y = [], power = [];
    if (raw[off + 1] & LINE_GRID) {              // equal steps -> points: each step flat, jumps between
      const steps = Math.min(LINE_MAX_GRID, raw[off]);
      for (let k = 0; k < steps; k++) {
        const yk = lineGridY(raw, off, k) / 4095;
        x.push(k / steps, (k + 1) / steps);
        y.push(yk, yk);
        power.push(0, 0);
      }
      lfos.push({ numPoints: x.length, smooth: false, steps, x, y, power });
      continue;
    }
    if (raw[off + 1] & LINE_STEPS) {             // steps -> points: each step flat to the next, jumps between
      const steps = Math.min(LINE_MAX_STEPS, raw[off]);
      for (let k = 0; k < steps; k++) {
        const yk = raw[off + 3 + 2 * k] / 255;
        x.push(raw[off + 2 + 2 * k] / 255, k + 1 < steps ? raw[off + 4 + 2 * k] / 255 : 1);
        y.push(yk, yk);
        power.push(0, 0);
      }
      lfos.push({ numPoints: x.length, smooth: false, steps, x, y, power });
      continue;
    }
    const numPoints = Math.min(LFO_MAX_POINTS, raw[off]);
    const smooth = !!(raw[off + 1] & LINE_SMOOTH);
    for (let i = 0; i < numPoints; i++) {
      x.push(raw[off + 2 + i] / 255);
      y.push(raw[off + 2 + LFO_MAX_POINTS + i] / 255);
      const pb = (raw[off + 2 + 2 * LFO_MAX_POINTS + i] << 24) >> 24;
      power.push(pb / 8);
    }
    lfos.push({ numPoints, smooth, x, y, power });
  }

  const fxOrder = Array.from(raw.subarray(OFS_FX, OFS_FX + FX_N));
  const usedUwt = [];
  for (let o = 0; o < NUM_OSC; o++) {
    if (p[PINDEX[`osc_${o + 1}_on`]]) {
      const wt = p[PINDEX[`osc_${o + 1}_wavetable`]] & 0x7F;
      if (wt >= VK_NTABLES && wt < VK_TOTAL_TABLES) usedUwt.push({ osc: o + 1, uwtIdx: wt - VK_NTABLES });
    }
  }

  return { name, p, mods, lfos, fxOrder, usedUwt };
}

export function renamePatchBytes(raw, newName) {
  const out = raw.slice();
  const clean = sanitizeName(newName, VK_NAME_MAX, "PATCH");
  out.fill(0, OFS_NAME, OFS_NAME + VK_NAME_MAX);
  for (let i = 0; i < Math.min(clean.length, VK_NAME_MAX - 1); i++) out[OFS_NAME + i] = clean.charCodeAt(i);
  return out;
}

// Update osc_N_wavetable indices when user wavetables are reordered/moved/deleted
export function remapPatchUwtRefs(raw, oldToNewMap) {
  const out = raw.slice();
  for (let o = 0; o < NUM_OSC; o++) {
    const idx = OFS_P + PINDEX[`osc_${o + 1}_wavetable`];
    const wt = out[idx] & 0x7F;
    if (wt >= VK_NTABLES && wt < VK_TOTAL_TABLES) {
      const oldU = wt - VK_NTABLES;
      if (oldU in oldToNewMap) {
        const nextU = oldToNewMap[oldU];
        out[idx] = nextU === null || nextU < 0 ? 0 : VK_NTABLES + nextU;
      }
    }
  }
  return out;
}

// ==============================================================================
// Flash area pack/unpack (CRC32 + 12-byte area header, matches platform.c)
// ==============================================================================
export function packAreaSectors(magic, payload, numSectors) {
  const buf = new Uint8Array(numSectors * SECTOR_SIZE);
  buf.fill(0xFF);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, magic >>> 0, true);
  dv.setUint32(4, payload.length >>> 0, true);
  dv.setUint32(8, crc32(payload) >>> 0, true);
  buf.set(payload, 12);
  return buf;
}

export function unpackAreaSectors(areaBytes, expectedMagic, maxPayload) {
  if (!areaBytes || areaBytes.length < 12) return null;
  const dv = new DataView(areaBytes.buffer, areaBytes.byteOffset, areaBytes.byteLength);
  const magic = dv.getUint32(0, true);
  const len = dv.getUint32(4, true);
  const storedCrc = dv.getUint32(8, true);
  if (magic !== (expectedMagic >>> 0)) return null;
  if (len === 0 || len > maxPayload || 12 + len > areaBytes.length) return null;
  const payload = areaBytes.subarray(12, 12 + len);
  if (crc32(payload) !== storedCrc) return null;
  return payload;
}

export function packUwtEntry(name, spec) {
  const out = new Uint8Array(VK_UWT_ENTRY_SIZE);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, UWT_MAGIC >>> 0, true);
  const nm = sanitizeName(name, VK_UWT_NAME, "USER WT");
  for (let i = 0; i < Math.min(nm.length, VK_UWT_NAME - 1); i++) out[4 + i] = nm.charCodeAt(i);
  const specBytes = new Uint8Array(spec.buffer, spec.byteOffset, spec.byteLength);
  out.set(specBytes, 4 + VK_UWT_NAME);
  return out;
}

export function unpackUwtEntry(u8, offset = 0) {
  if (u8.length < offset + VK_UWT_ENTRY_SIZE) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset + offset, VK_UWT_ENTRY_SIZE);
  if (dv.getUint32(0, true) !== UWT_MAGIC) return null;
  let name = "";
  for (let i = 0; i < VK_UWT_NAME; i++) {
    const c = u8[offset + 4 + i];
    if (c === 0) break;
    if (c >= 32 && c <= 126) name += String.fromCharCode(c);
  }
  const specCopy = new Int16Array(VK_NFRAMES * VK_UWT_NHARM * 2);
  const specSrc = new DataView(u8.buffer, u8.byteOffset + offset + 4 + VK_UWT_NAME, specCopy.byteLength);
  for (let i = 0; i < specCopy.length; i++) specCopy[i] = specSrc.getInt16(i * 2, true);
  return { name: name || "USER WT", spec: specCopy };
}

export function getBoardAddresses(board = "fm1") {
  return board === "smk37"
    ? { settingsAt: SMK_SETTINGS_AT, blobsAt: SMK_BLOBS_AT, ownerAt: SMK_OWNER_AT, slotsAt: SMK_SLOTS_AT }
    : { settingsAt: FM1_SETTINGS_AT, blobsAt: FM1_BLOBS_AT, ownerAt: null, slotsAt: FM1_SLOTS_AT };
}

/**
 * Parse a sector map { addr: Uint8Array(4096) } into Vitalik preset slots (56),
 * user wavetable slots (16), and detected VKPJ project slots (slots 4..7).
 */
export function parseFlashSectors(sectors, board = "fm1") {
  const { blobsAt, slotsAt } = getBoardAddresses(board);
  const presets = new Array(NUSER).fill(null);
  const wavetables = new Array(VK_NUWT).fill(null);
  const projectSlots = {}; // flashSlotIndex (4..7) -> { projects: [name0, name1], rawSectors: [u8, u8, u8, u8] }

  // 1. User preset blobs (8 blobs x 7 patches = 56 slots)
  for (let b = 0; b < NBLOB; b++) {
    const sec = sectors[blobsAt + b * SECTOR_SIZE];
    if (!sec) continue;
    const payload = unpackAreaSectors(sec, STORE_MAGIC, SECTOR_MAX);
    if (!payload || payload.length !== BLOB_PAYLOAD_SIZE) continue;
    for (let i = 0; i < PER_BLOB; i++) {
      const raw = payload.subarray(i * PATCH_SIZE, (i + 1) * PATCH_SIZE).slice();
      const info = unpackPatch(raw);
      if (info) {
        presets[b * PER_BLOB + i] = { raw, name: info.name, source: "device", notes: [] };
      }
    }
  }

  // 2. Flash slots (8 slots x 16 KiB = 4 sectors each)
  for (let s = 0; s < NSLOT; s++) {
    const area = new Uint8Array(SLOT_SECT * SECTOR_SIZE);
    let hasAny = false;
    const rawSecs = [];
    for (let k = 0; k < SLOT_SECT; k++) {
      const sec = sectors[slotsAt + (s * SLOT_SECT + k) * SECTOR_SIZE];
      if (sec) {
        hasAny = true;
        area.set(sec, k * SECTOR_SIZE);
        rawSecs.push(sec.slice());
      } else {
        area.fill(0xFF, k * SECTOR_SIZE, (k + 1) * SECTOR_SIZE);
        rawSecs.push(new Uint8Array(SECTOR_SIZE).fill(0xFF));
      }
    }
    if (!hasAny) continue;
    const payload = unpackAreaSectors(area, SLOT_AREA_MAGIC, SLOT_MAX);
    if (!payload) continue;

    // Check if this slot holds VKPJ projects (vk_proj.h: 2 entries per slot in slots 4..7)
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const firstMagic = payload.length >= 4 ? dv.getUint32(0, true) : 0;
    const halfOff = Math.floor(payload.length / 2);
    const secondMagic = payload.length >= halfOff + 4 ? dv.getUint32(halfOff, true) : 0;

    if (firstMagic === PROJ_MAGIC || secondMagic === PROJ_MAGIC) {
      const readProjName = (off) => {
        if (off + 20 > payload.length || dv.getUint32(off, true) !== PROJ_MAGIC) return null;
        let nm = "";
        for (let i = 0; i < VK_NAME_MAX; i++) {
          const c = payload[off + 8 + i];
          if (c === 0) break;
          if (c >= 32 && c <= 126) nm += String.fromCharCode(c);
        }
        return nm || "PROJECT";
      };
      projectSlots[s] = {
        slotIndex: s,
        names: [readProjName(0), readProjName(halfOff)],
        rawSectors: rawSecs,
      };
      continue;
    }

    // Otherwise check VUWT user wavetables (2 entries per slot, 7700 B each)
    if (payload.length === VK_UWT_SLOT_SIZE) {
      for (let j = 0; j < VK_UWT_PER_SLOT; j++) {
        const entry = unpackUwtEntry(payload, j * VK_UWT_ENTRY_SIZE);
        if (entry) wavetables[s * VK_UWT_PER_SLOT + j] = { ...entry, source: "device" };
      }
    }
  }

  return { presets, wavetables, projectSlots };
}

/**
 * Build flash sectors { addr: Uint8Array(4096) } from sparse 56-slot presets & 16-slot wavetables.
 * opts.includeEmptyBlobs: include erased (0xFF) sectors for empty blobs (when syncing full bank to hardware)
 * opts.includeEmptyUwtSlots: include erased (0xFF) sectors for empty UWT slots (respecting projectSlots!)
 * opts.projectSlots: map of protected VKPJ slots that should NOT be overwritten unless forced
 */
export function buildFlashSectors(presetSlots, uwtSlots, board = "fm1", opts = {}) {
  const { blobsAt, slotsAt } = getBoardAddresses(board);
  const sectors = {};
  const includeEmptyBlobs = !!opts.includeEmptyBlobs;
  const includeEmptyUwtSlots = !!opts.includeEmptyUwtSlots;
  const projectSlots = opts.projectSlots || {};
  const maxUwtSlotCount = opts.allowSharedProjectSlots ? NSLOT : 4;

  // User preset blobs (8 blobs x 7 patches)
  for (let b = 0; b < NBLOB; b++) {
    let any = false;
    const payload = new Uint8Array(BLOB_PAYLOAD_SIZE);
    for (let i = 0; i < PER_BLOB; i++) {
      const p = presetSlots[b * PER_BLOB + i];
      if (p && p.raw && p.raw.length === PATCH_SIZE) {
        payload.set(p.raw, i * PATCH_SIZE);
        any = true;
      }
    }
    if (any) {
      sectors[blobsAt + b * SECTOR_SIZE] = packAreaSectors(STORE_MAGIC, payload, 1);
    } else if (includeEmptyBlobs) {
      sectors[blobsAt + b * SECTOR_SIZE] = new Uint8Array(SECTOR_SIZE).fill(0xFF);
    }
  }

  // User wavetable slots (2 entries per 16 KiB slot)
  for (let s = 0; s < NSLOT; s++) {
    const e0 = uwtSlots[s * 2] || null;
    const e1 = uwtSlots[s * 2 + 1] || null;
    const hasWt = !!(e0 || e1);

    // Protect existing VKPJ projects in slots 4..7 unless user put a wavetable there explicitly
    if (projectSlots[s] && !hasWt) continue;
    if (!hasWt && s >= maxUwtSlotCount) continue;

    if (hasWt) {
      const payload = new Uint8Array(VK_UWT_SLOT_SIZE);
      if (e0) payload.set(packUwtEntry(e0.name, e0.spec), 0);
      if (e1) payload.set(packUwtEntry(e1.name, e1.spec), VK_UWT_ENTRY_SIZE);
      const area = packAreaSectors(SLOT_AREA_MAGIC, payload, SLOT_SECT);
      for (let k = 0; k < SLOT_SECT; k++) {
        sectors[slotsAt + (s * SLOT_SECT + k) * SECTOR_SIZE] =
          area.subarray(k * SECTOR_SIZE, (k + 1) * SECTOR_SIZE).slice();
      }
    } else if (includeEmptyUwtSlots) {
      for (let k = 0; k < SLOT_SECT; k++) {
        sectors[slotsAt + (s * SLOT_SECT + k) * SECTOR_SIZE] = new Uint8Array(SECTOR_SIZE).fill(0xFF);
      }
    }
  }

  return sectors;
}

// ---- Lightweight ZIP / .vitalbank extractor (uses native DecompressionStream("deflate-raw"))
export async function extractZipEntries(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.byteLength - 22; i >= Math.max(0, u8.byteLength - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054B50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid ZIP / .vitalbank archive");
  const total = dv.getUint16(eocd + 10, true);
  let cd = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const entries = [];
  for (let idx = 0; idx < total && cd + 46 <= u8.byteLength; idx++) {
    if (dv.getUint32(cd, true) !== 0x02014B50) break;
    const method = dv.getUint16(cd + 10, true);
    const compSize = dv.getUint32(cd + 20, true);
    const nameLen = dv.getUint16(cd + 28, true);
    const extraLen = dv.getUint16(cd + 30, true);
    const cmtLen = dv.getUint16(cd + 32, true);
    const localOff = dv.getUint32(cd + 42, true);
    const name = dec.decode(u8.subarray(cd + 46, cd + 46 + nameLen));
    cd += 46 + nameLen + extraLen + cmtLen;
    if (name.endsWith("/")) continue;
    const low = name.toLowerCase();
    if (!low.endsWith(".vital") && !low.endsWith(".vitaltable") && !low.endsWith(".wav") &&
        !low.endsWith(".vkp") && !low.endsWith(".vkwt")) continue;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const comp = u8.subarray(start, start + compSize);
    let data;
    if (method === 0) {
      data = comp.slice();
    } else if (method === 8 && typeof DecompressionStream !== "undefined") {
      const ds = new DecompressionStream("deflate-raw");
      const writer = ds.writable.getWriter();
      writer.write(comp);
      writer.close();
      data = new Uint8Array(await new Response(ds.readable).arrayBuffer());
    } else continue;
    entries.push({ name, data });
  }
  return entries;
}

export function exportPackJson(presetSlots, uwtSlots, board = "fm1", opts = {}) {
  const secs = buildFlashSectors(presetSlots, uwtSlots, board, opts);
  const out = {};
  for (const addr of Object.keys(secs).map(Number).sort((a, b) => a - b)) {
    out[`0x${addr.toString(16).toUpperCase().padStart(6, "0")}`] = bytesToB64(secs[addr]);
  }
  return JSON.stringify({
    format: PACK_FORMAT,
    board,
    presets: presetSlots.filter(Boolean).length,
    wavetables: uwtSlots.filter(Boolean).length,
    sectors: out,
  }, null, 2);
}

export function exportFlashBin(presetSlots, uwtSlots, board = "fm1", opts = {}) {
  const secs = buildFlashSectors(presetSlots, uwtSlots, board, opts);
  const img = new Uint8Array(0x100000).fill(0xFF);
  for (const [addrStr, data] of Object.entries(secs)) {
    const addr = Number(addrStr);
    if (addr >= 0 && addr + SECTOR_SIZE <= img.length) img.set(data, addr);
  }
  return img;
}
