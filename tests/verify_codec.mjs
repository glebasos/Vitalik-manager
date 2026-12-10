// SPDX-License-Identifier: GPL-3.0-only
// Verification suite for Vitalik Manager codec, flash layout, VKPJ safety, and
// byte-for-byte parity with Vitalik/tools/vital_import.py on real .vital presets.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { P_COUNT, PARAMS, PINDEX } from "../src/param_spec.js";
import {
  BLOB_PAYLOAD_SIZE,
  FM1_BLOBS_AT,
  FM1_SLOTS_AT,
  NUSER,
  OFS_FX,
  OFS_LFO,
  OFS_MOD_DST,
  OFS_MOD_SRC,
  OFS_P,
  PATCH_SIZE,
  PROJ_MAGIC,
  SECTOR_SIZE,
  SLOT_AREA_MAGIC,
  SLOT_SECT,
  VK_NTABLES,
  VK_UWT_ENTRY_SIZE,
  VK_UWT_SLOT_SIZE,
  buildFlashSectors,
  convertVitalPreset,
  engineAmount,
  fitName,
  VK_NAME_MAX,
  presetSourceName,
  LINE_SIZE,
  lineGridY,
  crc32,
  framesToUwtSpec,
  packAreaSectors,
  packUwtEntry,
  parseFlashSectors,
  remapPatchUwtRefs,
  renamePatchBytes,
  specFingerprint,
  unpackPatch,
  uwtSpecToWavBytes,
  wavBytesToFrames,
} from "../src/vital_codec.js";
import { bkPack7, bkUnpack7 } from "../src/sysex_midi.js";
import { compressorMakeup } from "../src/level_probe.js";

console.log("=== Vitalik Manager Codec Verification ===");

// 1. Struct layout assertions (must match firmware/src/vitalik.c _Static_assert)
assert.equal(P_COUNT, 309, "P_COUNT must be 309");
assert.equal(OFS_P, 13, "OFS_P must be 13");
assert.equal(OFS_MOD_SRC, 322, "OFS_MOD_SRC must be 322");
assert.equal(OFS_MOD_DST, 338, "OFS_MOD_DST must be 338");
assert.equal(OFS_LFO, 370, "OFS_LFO must be 370");
assert.equal(OFS_FX, 570, "OFS_FX must be 570");
assert.equal(PATCH_SIZE, 576, "PATCH_SIZE must be 576");
assert.equal(BLOB_PAYLOAD_SIZE, 4032, "BLOB_PAYLOAD_SIZE must be 4032");
assert.equal(NUSER, 56, "NUSER must be 56");
assert.equal(VK_UWT_ENTRY_SIZE, 7700, "VK_UWT_ENTRY_SIZE must be 7700");
assert.equal(VK_UWT_SLOT_SIZE, 15400, "VK_UWT_SLOT_SIZE must be 15400");
console.log("[PASS] Binary struct offsets and sizes match Vitalik firmware v2");

// 2. CRC32 & pack7/unpack7 round-trip
assert.equal(crc32(new TextEncoder().encode("123456789")), 0xCBF43926, "IEEE CRC32 mismatch");
const rnd = new Uint8Array(256);
for (let i = 0; i < 256; i++) rnd[i] = (i * 73 + 19) & 0xFF;
const p7 = bkPack7(rnd);
assert.ok(p7.every((b) => b >= 0 && b <= 0x7F), "pack7 bytes must be 7-bit");
const u7 = bkUnpack7(p7, 256);
assert.deepEqual(u7, rnd, "pack7/unpack7 round-trip mismatch");
console.log("[PASS] CRC32 and SysEx pack7/unpack7 verified");

// 3. Synthetic .vital preset & wavetable + WAV round-trip + VKPJ protection
const syntheticVital = {
  preset_name: "Test Lead",
  synth_version: "1.5.5",
  settings: {
    osc_1_on: 1,
    osc_1_level: 0.8,
    osc_1_unison_voices: 5,
    filter_1_on: 1,
    filter_1_cutoff: 72,
    wavetables: [
      {
        name: "Custom Line",
        groups: [
          {
            components: [
              {
                type: "Line Source",
                keyframes: [
                  { position: 0, num_points: 3, points: [0, 0, 0.5, 1, 1, 0], powers: [0, 0, 0] },
                  { position: 255, num_points: 2, points: [0, 0, 1, 1], powers: [2, 0] },
                ],
              },
            ],
          },
        ],
      },
    ],
    modulations: [{ source: "lfo_1", destination: "filter_1_cutoff" }],
    modulation_1_amount: 0.42,
    lfos: [{ num_points: 3, points: [0, 1, 0.5, 0, 1, 1], powers: [0, 0, 0], smooth: false }],
  },
};

const uwtSlots = new Array(16).fill(null);
const alloc = (name, spec) => {
  const fp = specFingerprint(spec);
  for (let i = 0; i < uwtSlots.length; i++) if (uwtSlots[i] && specFingerprint(uwtSlots[i].spec) === fp) return i;
  const idx = uwtSlots.findIndex((x) => !x);
  if (idx < 0) return null;
  uwtSlots[idx] = { name, spec };
  return idx;
};

const { raw, report } = convertVitalPreset(syntheticVital, "Test Lead", alloc);
assert.equal(raw.length, PATCH_SIZE);
assert.equal(report.name, "TEST LEAD");
// Long preset names: shortened so they still say which preset it is (matches fit_name in vital_import.py)
assert.equal(fitName("COOL - LEGEND LEAD - PARTY ROCK", VK_NAME_MAX), "PARTY ROCK");
assert.equal(fitName("Daft Punk - Human After All - Lead - Vital", VK_NAME_MAX), "HUMAN AFTER");
assert.equal(fitName("COOL - LEGEND SYNTH - THE FINAL COUNTDOWN", VK_NAME_MAX), "FNL CNTDWN");
assert.equal(fitName("Cyberpunk 2077", VK_NAME_MAX), "CYBRPNK2077");
assert.equal(fitName("DR_Linn_Tom", VK_NAME_MAX), "DR_LINN_TOM");
assert.equal(presetSourceName("534455534354", "GTA_IV_PLUCK"), "GTA_IV_PLUCK");
assert.equal(report.mods, 1);
assert.equal(uwtSlots[0].name, "CUSTOM LINE");

// Rename + remap WT ref test
const renamed = renamePatchBytes(raw, "Mega Lead!");
assert.equal(unpackPatch(renamed).name, "MEGA LEAD!");
const remapped = remapPatchUwtRefs(renamed, { 0: 3 });
assert.equal(unpackPatch(remapped).p[PINDEX["osc_1_wavetable"]], VK_NTABLES + 3);

// Export UWT -> WAV -> re-import WAV
const wavBytes = uwtSpecToWavBytes(uwtSlots[0].spec);
const reFrames = wavBytesToFrames(wavBytes);
const reSpec = framesToUwtSpec(reFrames);
assert.equal(reSpec.length, uwtSlots[0].spec.length);

// Flash sector round-trip + VKPJ project slot preservation test
const presetSlots = new Array(NUSER).fill(null);
presetSlots[0] = { raw, name: report.name };
presetSlots[7] = { raw: renamed, name: "MEGA LEAD!" }; // second blob

const secs = buildFlashSectors(presetSlots, uwtSlots, "fm1");
// Inject a synthetic VKPJ Groovebox project into flash slot 4 (shared slots 4..7)
const projPayload = new Uint8Array(15000);
const pdv = new DataView(projPayload.buffer);
pdv.setUint32(0, PROJ_MAGIC, true);
projPayload.set(new TextEncoder().encode("MY SONG"), 8);
const projArea = packAreaSectors(SLOT_AREA_MAGIC, projPayload, SLOT_SECT);
for (let k = 0; k < SLOT_SECT; k++) {
  secs[FM1_SLOTS_AT + (4 * SLOT_SECT + k) * SECTOR_SIZE] = projArea.subarray(k * SECTOR_SIZE, (k + 1) * SECTOR_SIZE).slice();
}

const parsed = parseFlashSectors(secs, "fm1");
assert.equal(parsed.presets[0].name, "TEST LEAD");
assert.equal(parsed.presets[7].name, "MEGA LEAD!");
assert.equal(parsed.wavetables[0].name, "CUSTOM LINE");
assert.ok(parsed.projectSlots[4], "VKPJ project in slot 4 must be detected");
assert.equal(parsed.projectSlots[4].names[0], "MY SONG");

// Rebuilding sectors with projectSlots protection must NOT emit sectors overwriting slot 4!
const rebuilt = buildFlashSectors(parsed.presets, parsed.wavetables, "fm1", {
  includeEmptyBlobs: true,
  includeEmptyUwtSlots: true,
  projectSlots: parsed.projectSlots,
  allowSharedProjectSlots: false,
});
assert.equal(rebuilt[FM1_SLOTS_AT + 4 * SLOT_SECT * SECTOR_SIZE], undefined, "Protected VKPJ slot 4 must not be overwritten");
assert.ok(rebuilt[FM1_BLOBS_AT], "Blob 0 must be emitted");
console.log("[PASS] Synthetic preset, WAV round-trip, WT retargeting, and VKPJ protection verified");

// 4. Byte-for-byte parity check against Vitalik/tools/vital_import.py on real .vital presets (if available)
const vitalikTools = "E:/Projects/FM1/Vitalik/Vitalik/tools";
const presetDir = "E:/Projects/FM1/Vitalik/Presets for Vital";
const samplePresets = [
  "E:/Projects/FM1/Vitalik/LD_Release.vital",
  "E:/Projects/FM1/Vitalik/Phatt_Bass.vital",
  "E:/Projects/FM1/Vitalik/DJST_Grand_Piano.vital",   // a recorded sample -> a scanned wavetable
  "E:/Projects/FM1/Vitalik/Freestyler_Seq.vital",     // > 16 modulations: the levels outrank the baked wheel's;
                                                      // a 32-step note sequence -> an exact 12-bit grid line
  "E:/Projects/FM1/Vitalik/Feuer_Frei_Sine.vital",    // a 32-step line (not pitch) -> a grid line, not reduced
  "E:/Projects/FM1/Vitalik/DR_Linn_Tom.vital",        // velocity -> modulation amounts; velocity -> sample_level
  "E:/Projects/FM1/Vitalik/Morning_Keys.vital",       // velocity -> modulation amounts
  "E:/Projects/FM1/Vitalik/ZORG_KY_Lofi_keys.vital",  // velocity -> modulation amounts
  "E:/Projects/FM1/Vitalik/Presets/COOL - LEGEND SYNTH - THE FINAL COUNTDOWN.vital", // long name -> fit_name
  "E:/Projects/FM1/Vitalik/Presets/GTA_IV_PLUCK.vital",// preset_name has no letters -> the file name
  "E:/Projects/FM1/Vitalik/Presets/COOL - LEGEND LEAD - WAKE ME UP.vital", // a sample loudest at its end: pitch
                                                      // found by the fallback windows (was white noise)
  ...(fs.existsSync(presetDir)
    ? fs.readdirSync(presetDir).filter((f) => f.endsWith(".vital")).sort().map((f) => path.join(presetDir, f))
    : []),
].filter((p) => fs.existsSync(p));

if (fs.existsSync(path.join(vitalikTools, "vital_import.py")) && samplePresets.length) {
  // Check all 309 param specs match Python vk_param_spec.py
  const pySpecJson = execFileSync("python", [
    "-c",
    `import json, sys; sys.path.insert(0, ${JSON.stringify(vitalikTools)}); import vk_param_spec as S; ` +
    `print(json.dumps([[fid, d["min"], d["max"], d["default"], list(d["store"]), d["flags"], d["vital"]] for fid, d, _ in S.all_params()]))`,
  ], { encoding: "utf8" });
  const pySpec = JSON.parse(pySpecJson);
  assert.equal(pySpec.length, PARAMS.length, "Param count mismatch vs vk_param_spec.py");
  for (let i = 0; i < pySpec.length; i++) {
    const [fid, lo, hi, def, store, flags, vital] = pySpec[i];
    const js = PARAMS[i];
    assert.equal(js.id, fid, `Param[${i}] id mismatch`);
    assert.ok(Math.abs(js.spec.min - lo) < 1e-6, `Param ${fid} min mismatch`);
    assert.ok(Math.abs(js.spec.max - hi) < 1e-6, `Param ${fid} max mismatch`);
    assert.ok(Math.abs(js.spec.default - def) < 1e-6, `Param ${fid} default mismatch`);
    assert.deepEqual(js.spec.store, store, `Param ${fid} store mismatch`);
    assert.equal(js.spec.flags, flags, `Param ${fid} flags mismatch`);
    assert.equal(js.spec.vital, vital, `Param ${fid} vital flag mismatch`);
  }
  console.log("[PASS] All 309 parameters match Vitalik/tools/vk_param_spec.py 100%");

  for (const fn of samplePresets) {
    const j = JSON.parse(fs.readFileSync(fn, "utf8"));
    const jsUwts = [];
    const jsAlloc = (name, spec) => {
      const fp = specFingerprint(spec);
      const ex = jsUwts.findIndex((w) => w.fp === fp);
      if (ex >= 0) return ex;
      const idx = jsUwts.length;
      jsUwts.push({ name, spec, fp });
      return idx;
    };
    const { raw: jsPatch, report: jsRep } = convertVitalPreset(j, path.basename(fn, ".vital"), jsAlloc);

    const pyOut = execFileSync("python", [
      "-c",
      [
        "import base64, json, sys",
        `sys.path.insert(0, ${JSON.stringify(vitalikTools)})`,
        "import vital_import as vi",
        `j = json.load(open(${JSON.stringify(fn)}, "r", encoding="utf-8"))`,
        "uwts = []; h = {}",
        "def al(n, sp):",
        "    k = vi.spec_hash(sp)",
        "    if k in h: return h[k]",
        "    idx = len(uwts); uwts.append((n, sp)); h[k] = idx; return idx",
        `raw, rep = vi.convert_vital_preset(j, ${JSON.stringify(path.basename(fn, ".vital"))}, al)`,
        'print(json.dumps({"patch": base64.b64encode(raw).decode(), "rep": rep, "uwts": [base64.b64encode(vi.pack_uwt_entry(n, sp)).decode() for n, sp in uwts]}))',
      ].join("\n"),
    ], { encoding: "utf8" });
    const pyRes = JSON.parse(pyOut);
    const pyPatch = new Uint8Array(Buffer.from(pyRes.patch, "base64"));

    // Compare 576-byte vk_patch_t byte-for-byte!
    const diffs = [];
    for (let b = 0; b < PATCH_SIZE; b++) {
      if (jsPatch[b] !== pyPatch[b]) diffs.push({ byte: b, js: jsPatch[b], py: pyPatch[b] });
    }
    assert.equal(diffs.length, 0, `${path.basename(fn)} patch bytes differed at: ${JSON.stringify(diffs.slice(0, 10))}`);

    // Compare user wavetables (allow +-1 LSB int16 FFT rounding tolerance across platforms)
    assert.equal(jsUwts.length, pyRes.uwts.length, `${path.basename(fn)} UWT count mismatch`);
    let maxSpecDiff = 0;
    for (let u = 0; u < jsUwts.length; u++) {
      const jsEntry = packUwtEntry(jsUwts[u].name, jsUwts[u].spec);
      const pyEntry = new Uint8Array(Buffer.from(pyRes.uwts[u], "base64"));
      // Header + name must match byte-for-byte
      assert.deepEqual(jsEntry.subarray(0, 20), pyEntry.subarray(0, 20), `${path.basename(fn)} UWT[${u}] header/name mismatch`);
      const dvJ = new DataView(jsEntry.buffer, jsEntry.byteOffset + 20);
      const dvP = new DataView(pyEntry.buffer, pyEntry.byteOffset + 20);
      for (let i = 0; i < (VK_UWT_ENTRY_SIZE - 20) / 2; i++) {
        const d = Math.abs(dvJ.getInt16(i * 2, true) - dvP.getInt16(i * 2, true));
        if (d > maxSpecDiff) maxSpecDiff = d;
      }
    }
    assert.ok(maxSpecDiff <= 2, `${path.basename(fn)} UWT Q15 spectrum max diff too large: ${maxSpecDiff}`);
    console.log(
      `[PASS] ${path.basename(fn)} -> 576/576 patch bytes IDENTICAL to vital_import.py! ` +
      `(${jsUwts.length} UWTs, max Q15 diff=${maxSpecDiff}, notes=${jsRep.notes.length})`,
    );
  }
} else {
  console.log("[SKIP] Local Vitalik reference presets not found (CI standalone mode)");
}

// 5. Regressions on the real presets, independent of vital_import.py (which once shared these bugs)
const realPreset = (fn) => {
  if (!fs.existsSync(fn)) return null;
  const uwts = [];
  const res = convertVitalPreset(JSON.parse(fs.readFileSync(fn, "utf8")), path.basename(fn, ".vital"),
    (name, spec) => { uwts.push({ name, spec }); return uwts.length - 1; });
  return { ...res, uwts, u: unpackPatch(res.raw) };
};
const tableEnergy = (spec) => spec.reduce((a, v) => a + v * v, 0);
const phatt = realPreset("E:/Projects/FM1/Vitalik/Phatt_Bass.vital");
if (phatt) {
  // Its QUAD SAW / PULSE WIDTH tables are Line Sources: the points sit under keyframe.line (silent if missed)
  assert.ok(phatt.uwts.length >= 2, "Phatt_Bass: expected its two Line Source user tables");
  for (const w of phatt.uwts) assert.ok(tableEnergy(w.spec) > 1e8, `Phatt_Bass: user table ${w.name} is silent`);
  // PULSE WIDTH moves its edge between keyframes: the frames must differ (points interpolated, not one held)
  const pw = phatt.uwts.find((w) => w.name === "PULSE WIDTH");
  const f0 = pw.spec.subarray(0, 240), f15 = pw.spec.subarray(15 * 240, 16 * 240);
  assert.ok(f0.some((v, i) => Math.abs(v - f15[i]) > 1000), "Phatt_Bass: PULSE WIDTH frames should morph");
}
const ld = realPreset("E:/Projects/FM1/Vitalik/LD_Release.vital");
if (ld) {
  // Saved with the mod wheel at 1, which opens filter 1 fully in Vital: baked into the cutoff
  assert.equal(ld.u.p[PINDEX["filter_1_cutoff"]], 64, "LD_Release: saved mod wheel should open filter 1");
  assert.ok(ld.report.notes.some((n) => n.startsWith("mod wheel saved at 1.00")), "LD_Release: mod wheel note");
}
const fs1 = realPreset("E:/Projects/FM1/Vitalik/Freestyler_Seq.vital");
if (fs1) {
  // LFO 4 is the riff: 32 steps into the oscillators' transpose (amount 0.25 of 96 semitones). Each step must play
  // Vital's exact note through the engine's integer path (line Q15, x the stored amount, x 96 semitones)
  const lfo = fs1.u.lfos[3];
  assert.equal(lfo.steps, 32, "Freestyler_Seq: LFO 4 should be a 32-step grid");
  const off = OFS_LFO + 3 * LINE_SIZE;
  const amt = engineAmount(fs1.u.mods.find((m) => m.dst === PINDEX["osc_1_transpose"]).amount);
  const semis = [5, 20, 8, 5, 20, 8, 5, 20, 8, 6, 20, 8, 6, 20, 13, 10, 24, 12, 10, 24, 12, 10, 24, 12, 8, 22, 15, 8,
                 22, 15, 8, 22].map((v) => 24 - v);
  semis.forEach((want, k) => {
    const o = 32768 - Math.trunc((lineGridY(fs1.raw, off, k) << 15) / 4095);
    const got = (((o * amt) >> 15) * (96 << 16) / 32768) / 65536;
    assert.ok(Math.abs(got - want) < 0.01, `Freestyler_Seq: step ${k} plays ${got.toFixed(3)}, want ${want}`);
  });
  assert.ok(!fs1.report.notes.some((n) => n.startsWith("lfo 4:")), "Freestyler_Seq: LFO 4 should not be reduced");
  assert.ok(fs1.report.notes.some((n) => n.startsWith("saved at 163.8 BPM")), "Freestyler_Seq: tempo note");
}
if (phatt || ld || fs1) console.log("[PASS] Line Source tables, keyframe morphing, the saved mod wheel and grid lines verified");

// 6. The compressor's make-up (level_probe.js, the WebAssembly probe) against vital_import.py's (tools/vk_level_probe.c)
{
  // a quiet synthetic patch: works anywhere (no Python, no reference presets)
  const q = convertVitalPreset({ preset_name: "QUIET", synth_version: "1.5.5", settings: {
    osc_1_on: 1, osc_1_level: 0.15, compressor_on: 1, compressor_mix: 1, compressor_enabled_bands: 3 } }, "QUIET",
  () => null);
  assert.ok(q.report.comp, "QUIET: the compressor's settings should be reported");
  const r = await compressorMakeup(q.raw, q.report.comp, new Array(16).fill(null));
  assert.ok(r.note && /made up \+/.test(r.note), `QUIET: no make-up: ${r.note}`);
  assert.ok(unpackPatch(r.raw).p[PINDEX["volume"]] > unpackPatch(q.raw).p[PINDEX["volume"]], "QUIET: volume raised");
  const off = convertVitalPreset({ preset_name: "OFF", synth_version: "1.5.5", settings: { osc_1_level: 0.15 } },
    "OFF", () => null);
  assert.equal(off.report.comp, null, "no compressor: nothing to make up");
  console.log(`[PASS] Compressor make-up on a quiet patch: ${r.note}`);
}
const makeupPresets = [
  "E:/Projects/FM1/Vitalik/Morning_Keys.vital",        // quiet, lifted by Vital's compressor: made up in full
  "E:/Projects/FM1/Vitalik/Phatt_Bass.vital",          // held back by its peaks
  "E:/Projects/FM1/Vitalik/DJST_Grand_Piano.vital",    // multiband at a low mix, on a sampled table
  "E:/Projects/FM1/Vitalik/Particle_Arts_Lead.vital",  // past the volume's +6 dB: into the oscillator levels
  "E:/Projects/FM1/Vitalik/DR_Linn_Tom.vital",         // silent until velocity -> modulation amounts were baked
  "E:/Projects/FM1/Vitalik/Presets/COOL - LEGEND LEAD - WAKE ME UP.vital", // its sample no longer plays as noise
].filter((p) => fs.existsSync(p));
if (fs.existsSync(path.join(vitalikTools, "vital_import.py")) && makeupPresets.length) {
  for (const fn of makeupPresets) {
    const jsUwts = [];
    const alloc = (name, spec) => {
      const fp = specFingerprint(spec);
      const ex = jsUwts.findIndex((w) => w.fp === fp);
      if (ex >= 0) return ex;
      jsUwts.push({ name, spec, fp });
      return jsUwts.length - 1;
    };
    const { raw, report } = convertVitalPreset(JSON.parse(fs.readFileSync(fn, "utf8")), path.basename(fn, ".vital"), alloc);
    const ents = Array.from({ length: 16 }, (_, i) => (jsUwts[i] ? packUwtEntry(jsUwts[i].name, jsUwts[i].spec) : null));
    const js = await compressorMakeup(raw, report.comp, ents);
    const pyOut = execFileSync("python", ["-c", [
      "import base64, json, sys",
      `sys.path.insert(0, ${JSON.stringify(vitalikTools)})`,
      "import vital_import as vi",
      `j = json.load(open(${JSON.stringify(fn)}, "r", encoding="utf-8"))`,
      "uwts = []; h = {}",
      "def al(n, sp):",
      "    k = vi.spec_hash(sp)",
      "    if k in h: return h[k]",
      "    idx = len(uwts); uwts.append((n, sp)); h[k] = idx; return idx",
      `raw, rep = vi.convert_vital_preset(j, ${JSON.stringify(path.basename(fn, ".vital"))}, al)`,
      "notes = {}",
      "comps = {0: rep['comp']} if rep['comp'] else {}",
      "out = vi.compressor_makeup([raw], b''.join(vi.pack_uwt_entry(n, sp) for n, sp in uwts), comps, notes)",
      'print(json.dumps({"patch": base64.b64encode(out[0]).decode(), "notes": notes.get(0, [])}))',
    ].join("\n")], { encoding: "utf8" });
    const py = JSON.parse(pyOut);
    const name = path.basename(fn);
    if (py.notes.some((n) => n.includes("no C compiler"))) {
      console.log(`[SKIP] ${name}: vital_import.py has no C compiler for its probe`);
      continue;
    }
    assert.deepEqual(js.note ? [js.note] : [], py.notes, `${name}: make-up notes differ`);
    const pyPatch = new Uint8Array(Buffer.from(py.patch, "base64"));
    const diffs = [];
    for (let b = 0; b < PATCH_SIZE; b++) if (js.raw[b] !== pyPatch[b]) diffs.push({ byte: b, js: js.raw[b], py: pyPatch[b] });
    assert.equal(diffs.length, 0, `${name}: made-up patch bytes differ at ${JSON.stringify(diffs.slice(0, 10))}`);
    console.log(`[PASS] ${name} -> make-up IDENTICAL to vital_import.py: ${js.note}`);
  }
}

console.log("=== ALL CHECKS PASSED ===");
