// SPDX-License-Identifier: GPL-3.0-only
// Vitalik v2 parameter specification (exact 1:1 mirror of Vitalik tools/vk_param_spec.py,
// after Vital, Copyright 2013-2019 Matt Tytel, GPL-3.0-or-later).

export const SCALE = {
  LINEAR: 0,
  INDEXED: 1,
  QUADRATIC: 2,
  CUBIC: 3,
  QUARTIC: 4,
  EXPONENTIAL: 5,
  SQUAREROOT: 6,
};

export const FLAG_POLY = 1;
export const FLAG_MOD = 2;
export const FLAG_HIDE = 4;

export const NUM_OSC = 3;
export const NUM_FILTERS = 2;
export const NUM_ENV = 3;
export const NUM_LFO = 4;
export const NUM_RANDOM = 2;
export const NUM_MOD = 16;
export const NUM_MACRO = 4;
export const LFO_MAX_POINTS = 16;

export const BUILTIN_TABLES = [
  "BASIC SHAPES", "SAW", "PWM", "SYNC", "FM 1:1", "FM 1:3", "FM 2:1",
  "VOWELS", "CHOIR", "HARMONIC", "ODD", "ORGAN", "FOLD", "DRIVE",
  "RESO SWEEP", "COMB", "DIGITAL", "BUZZ", "NOISE SPECTRA", "STACK",
];

export const FACTORY_PRESET_NAMES = [
  "INIT",
  "BS PWM", "BS SUB 808", "BS REESE", "BS ACID 303", "BS MOOG",
  "BS FM SOLID", "BS PLUCK", "BS GROWL", "BS WOBBLE", "BS DUB SUB",
  "KY DX TINES", "KY RHODES", "KY HOUSEORG", "KY JAZZ ORG",
  "KY LOFI", "KY CLAV", "KY COMB", "KY MUSICBOX",
  "LD SUPERSAW", "LD MONO", "LD SYNC", "LD SQUEEZE",
  "LD SQUARE", "LD CHIP", "LD FLUTE", "LD HOOVER",
  "PD WT PAD", "PD WARM", "PD STRINGS", "PD VOCAL",
  "PD GLASS", "PD SPECTRAL", "PD DARK", "PD LOFI",
  "PL PLUCK", "PL FM BELL", "PL MARIMBA", "PL KOTO", "PL KALIMBA", "PL ARP",
  "CH BRASS", "CH STACK", "CH MIN7", "CH POWER",
  "FX GATE", "FX FLANGE", "FX SCIFI",
];

export const NAMES = {
  OFF_ON: ["OFF", "ON"],
  DEST: ["FILTER 1", "FILTER 2", "FILTER 1+2", "EFFECTS", "DIRECT OUT"],
  STACK: ["UNISON", "CTR DROP 12", "CTR DROP 24", "OCTAVE", "2X OCTAVE", "POWER CHORD", "2X POWER CHRD",
    "MAJOR CHORD", "MINOR CHORD", "HARMONICS", "ODD HARMONICS"],
  PHASE_DIST: ["NONE", "SYNC", "FORMANT", "QUANTIZE", "BEND", "SQUEEZE", "PULSE", "FM < OSC A", "FM < OSC B",
    "FM < SAMPLE", "RM < OSC A", "RM < OSC B", "RM < SAMPLE"],
  MORPH: ["NONE", "VOCODE", "FORMANT SCALE", "HARM STRETCH", "INHARM STRETCH", "SMEAR", "RANDOM AMPS",
    "LOW PASS", "HIGH PASS", "PHASE DISPERSE", "SHEPARD TONE", "TIME SKEW"],
  FMODEL: ["ANALOG", "DIRTY", "LADDER", "DIGITAL", "DIODE", "FORMANT", "COMB", "PHASER"],
  FSTYLE: ["12DB", "24DB", "NOTCH BLEND", "NOTCH SPREAD", "B/P/N", "SHELVING", "STYLE 6", "STYLE 7", "STYLE 8",
    "STYLE 9"],
  FREQ_SYNC: ["SECONDS", "TEMPO", "TEMPO DOT", "TEMPO TRIP", "KEYTRACK"],
  TEMPO: ["FREEZE", "32/1", "16/1", "8/1", "4/1", "2/1", "1/1", "1/2", "1/4", "1/8", "1/16", "1/32", "1/64"],
  SYNC_TYPE: ["TRIGGER", "SYNC", "ENVELOPE", "SUSTAIN ENV", "LOOP POINT", "LOOP HOLD"],
  RANDOM: ["PERLIN", "S & H", "SINE INTERP", "LORENZ"],
  DIST: ["SOFT CLIP", "HARD CLIP", "LINEAR FOLD", "SINE FOLD", "BIT CRUSH", "DOWN SAMPLE"],
  DELAY_STYLE: ["MONO", "STEREO", "PING PONG", "MID PING PONG"],
  PRIORITY: ["NEWEST", "OLDEST", "HIGHEST", "LOWEST", "ROUND ROBIN"],
  EQ_LOW: ["SHELF", "LOW CUT"],
  EQ_BAND: ["PEAK", "NOTCH"],
  EQ_HIGH: ["SHELF", "HIGH CUT"],
};

function P(vid, name, lo, hi, def, opts = {}) {
  const scale = opts.scale ?? SCALE.LINEAR;
  const fmt = opts.fmt ?? "NUM";
  let flags = opts.flags ?? (FLAG_MOD | FLAG_POLY);
  const names = opts.names ?? null;
  const vital = opts.vital ?? true;
  const modIndexed = opts.modIndexed ?? false;
  let store = opts.store ?? null;
  if (!store) {
    if (scale === SCALE.INDEXED) store = [Math.trunc(lo), Math.trunc(hi)];
    else if (lo === -hi) store = [-127, 127];
    else store = [0, 127];
  }
  if (scale === SCALE.INDEXED && !modIndexed) flags &= ~FLAG_MOD;
  return { id: vid, name, min: Number(lo), max: Number(hi), default: Number(def), scale, fmt, flags, names, store, vital };
}

const { LINEAR, INDEXED, QUADRATIC, QUARTIC, EXPONENTIAL, SQUAREROOT } = SCALE;
const M = FLAG_MOD;

const OSC = [
  P("on", "SWITCH", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON" }),
  P("wavetable", "WAVETABLE", 0, 127, 0, { scale: INDEXED, fmt: "WTABLE", vital: false }),
  P("wave_frame", "WAVE FRAME", 0, 255, 0, { fmt: "NUM", store: [0, 127] }),
  P("level", "LEVEL", 0, 1, 0.70710678119, { scale: QUADRATIC, fmt: "PCT" }),
  P("pan", "PAN", -1, 1, 0, { fmt: "BIP" }),
  P("transpose", "TRANSPOSE", -48, 48, 0, { scale: INDEXED, fmt: "SEMI", modIndexed: true }),
  P("tune", "TUNE", -1, 1, 0, { fmt: "CENTS" }),
  P("unison_voices", "UNISON", 1, 8, 1, { scale: INDEXED, fmt: "VOICES" }),
  P("unison_detune", "DETUNE", 0, 10, 4.472135955, { scale: QUADRATIC, fmt: "NUM" }),
  P("detune_power", "DETUNE POWER", -5, 5, 1.5, { fmt: "NUM" }),
  P("detune_range", "DETUNE RANGE", 0, 48, 2, { fmt: "SEMI", store: [0, 96] }),
  P("unison_blend", "BLEND", 0, 1, 0.8, { fmt: "PCT" }),
  P("stereo_spread", "STEREO", 0, 1, 1, { fmt: "PCT" }),
  P("stack_style", "STACK", 0, 10, 0, { scale: INDEXED, fmt: "NAMES", names: "STACK" }),
  P("destination", "DESTINATION", 0, 4, 0, { scale: INDEXED, fmt: "NAMES", names: "DEST" }),
  P("phase", "PHASE", 0, 1, 0.5, { fmt: "DEG" }),
  P("random_phase", "RAND PHASE", 0, 1, 1, { fmt: "PCT" }),
  P("distortion_type", "DISTORTION", 0, 12, 0, { scale: INDEXED, fmt: "NAMES", names: "PHASE_DIST" }),
  P("distortion_amount", "DIST AMOUNT", 0, 1, 0.5, { fmt: "PCT" }),
  P("spectral_morph_type", "SPECTRAL", 0, 11, 0, { scale: INDEXED, fmt: "NAMES", names: "MORPH" }),
  P("spectral_morph_amount", "MORPH AMOUNT", 0, 1, 0.5, { fmt: "PCT", flags: 0 }),
];

const FILTER = [
  P("on", "SWITCH", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON" }),
  P("model", "MODEL", 0, 7, 0, { scale: INDEXED, fmt: "NAMES", names: "FMODEL" }),
  P("style", "STYLE", 0, 9, 0, { scale: INDEXED, fmt: "NAMES", names: "FSTYLE" }),
  P("cutoff", "CUTOFF", 8, 136, 60, { fmt: "HZ_NOTE", store: [-64, 64] }),
  P("resonance", "RESONANCE", 0, 1, 0.5, { fmt: "PCT" }),
  P("drive", "DRIVE", 0, 20, 0, { fmt: "DB" }),
  P("blend", "BLEND", 0, 2, 0, { fmt: "NUM" }),
  P("keytrack", "KEY TRACK", -1, 1, 0, { fmt: "BIP" }),
  P("mix", "MIX", 0, 1, 1, { fmt: "PCT" }),
  P("blend_transpose", "COMB OFFSET", 0, 84, 42, { fmt: "SEMI", store: [0, 84] }),
  P("formant_x", "FORMANT X", 0, 1, 0.5, { fmt: "PCT" }),
  P("formant_y", "FORMANT Y", 0, 1, 0.5, { fmt: "PCT" }),
  P("formant_transpose", "FORMANT TRNS", -12, 12, 0, { fmt: "SEMI", store: [-120, 120] }),
  P("formant_resonance", "FORMANT RES", 0.3, 1, 0.85, { fmt: "PCT" }),
  P("filter_input", "FILTER INPUT", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON" }),
];

const ENV = [
  P("delay", "DELAY", 0, 1.4142135624, 0, { scale: QUARTIC, fmt: "SECS" }),
  P("attack", "ATTACK", 0, 2.37842, 0.1495, { scale: QUARTIC, fmt: "SECS" }),
  P("hold", "HOLD", 0, 1.4142135624, 0, { scale: QUARTIC, fmt: "SECS" }),
  P("decay", "DECAY", 0, 2.37842, 1.0, { scale: QUARTIC, fmt: "SECS" }),
  P("release", "RELEASE", 0, 2.37842, 0.5476, { scale: QUARTIC, fmt: "SECS" }),
  P("attack_power", "ATK POWER", -20, 20, 0, { fmt: "NUM", flags: FLAG_POLY }),
  P("decay_power", "DEC POWER", -20, 20, -2, { fmt: "NUM", flags: FLAG_POLY }),
  P("release_power", "REL POWER", -20, 20, -2, { fmt: "NUM", flags: FLAG_POLY }),
  P("sustain", "SUSTAIN", 0, 1, 1, { fmt: "PCT" }),
];

const LFO = [
  P("frequency", "FREQUENCY", -7, 9, 1, { scale: EXPONENTIAL, fmt: "LFO_FREQ" }),
  P("sync", "SYNC", 0, 4, 1, { scale: INDEXED, fmt: "NAMES", names: "FREQ_SYNC" }),
  P("tempo", "TEMPO", 0, 12, 7, { scale: INDEXED, fmt: "NAMES", names: "TEMPO", modIndexed: true }),
  P("sync_type", "MODE", 0, 5, 0, { scale: INDEXED, fmt: "NAMES", names: "SYNC_TYPE" }),
  P("phase", "PHASE", 0, 1, 0, { fmt: "DEG" }),
  P("fade_time", "FADE IN", 0, 8, 0, { fmt: "SECS" }),
  P("delay_time", "DELAY", 0, 4, 0, { fmt: "SECS" }),
  P("smooth_mode", "SMOOTH", 0, 1, 1, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON" }),
  P("smooth_time", "SMOOTH TIME", -10, 4, -7.5, { scale: EXPONENTIAL, fmt: "SECS_EXP" }),
  P("keytrack_transpose", "KEY TRANSPOSE", -60, 36, -12, { scale: INDEXED, fmt: "SEMI" }),
  P("keytrack_tune", "KEY TUNE", -1, 1, 0, { fmt: "CENTS" }),
];

const RANDOM = [
  P("style", "STYLE", 0, 3, 0, { scale: INDEXED, fmt: "NAMES", names: "RANDOM" }),
  P("frequency", "FREQUENCY", -7, 9, 1, { scale: EXPONENTIAL, fmt: "LFO_FREQ" }),
  P("sync", "SYNC", 0, 4, 1, { scale: INDEXED, fmt: "NAMES", names: "FREQ_SYNC" }),
  P("tempo", "TEMPO", 0, 12, 8, { scale: INDEXED, fmt: "NAMES", names: "TEMPO", modIndexed: true }),
  P("sync_type", "SYNC TYPE", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON" }),
];

export const MODULATION_FIELDS = [
  P("amount", "AMOUNT", -1, 1, 0, { fmt: "BIP", flags: 0 }),
  P("power", "POWER", -10, 10, 0, { fmt: "NUM", flags: 0 }),
  P("bipolar", "BIPOLAR", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON", flags: 0 }),
  P("bypass", "BYPASS", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON", flags: 0 }),
];

const GROUPS = [
  ["osc", NUM_OSC, OSC],
  ["filter", NUM_FILTERS, FILTER],
  ["env", NUM_ENV, ENV],
  ["lfo", NUM_LFO, LFO],
  ["random", NUM_RANDOM, RANDOM],
  ["modulation", NUM_MOD, MODULATION_FIELDS],
];

const SINGLES = [
  P("sample_on", "SAMPLE", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON" }),
  P("sample_level", "LEVEL", 0, 1, 0.70710678119, { scale: QUADRATIC, fmt: "PCT" }),
  P("sample_pan", "PAN", -1, 1, 0, { fmt: "BIP" }),
  P("sample_destination", "DESTINATION", 0, 4, 3, { scale: INDEXED, fmt: "NAMES", names: "DEST" }),
  P("polyphony", "POLYPHONY", 1, 8, 8, { scale: INDEXED, fmt: "VOICES" }),
  P("legato", "LEGATO", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON" }),
  P("voice_priority", "PRIORITY", 0, 4, 4, { scale: INDEXED, fmt: "NAMES", names: "PRIORITY" }),
  P("portamento_time", "GLIDE", -10, 4, -10, { scale: EXPONENTIAL, fmt: "SECS_EXP" }),
  P("portamento_slope", "GLIDE SLOPE", -8, 8, 0, { fmt: "NUM" }),
  P("portamento_force", "GLIDE FORCE", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON" }),
  P("pitch_bend_range", "BEND RANGE", 0, 48, 2, { scale: INDEXED, fmt: "SEMI" }),
  P("velocity_track", "VEL TRACK", -1, 1, 0, { fmt: "BIP" }),
  P("voice_tune", "VOICE TUNE", -1, 1, 0, { fmt: "CENTS" }),
  P("voice_transpose", "TRANSPOSE", -48, 48, 0, { scale: INDEXED, fmt: "SEMI", modIndexed: true }),
  P("voice_amplitude", "AMPLITUDE", 0, 1, 1, { fmt: "PCT" }),
  P("volume", "VOLUME", 0, 7399.4404, 5473.0404, { scale: SQUAREROOT, fmt: "DB_SQRT", flags: M }),
  P("macro_control_1", "MACRO 1", 0, 1, 0, { fmt: "PCT", flags: 0 }),
  P("macro_control_2", "MACRO 2", 0, 1, 0, { fmt: "PCT", flags: 0 }),
  P("macro_control_3", "MACRO 3", 0, 1, 0, { fmt: "PCT", flags: 0 }),
  P("macro_control_4", "MACRO 4", 0, 1, 0, { fmt: "PCT", flags: 0 }),
  // Effects
  P("distortion_on", "DISTORTION", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON", flags: M }),
  P("distortion_type", "TYPE", 0, 5, 0, { scale: INDEXED, fmt: "NAMES", names: "DIST", flags: M }),
  P("distortion_drive", "DRIVE", -30, 30, 0, { fmt: "DB", flags: M }),
  P("distortion_mix", "MIX", 0, 1, 1, { fmt: "PCT", flags: M }),
  P("chorus_on", "CHORUS", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON", flags: M }),
  P("chorus_dry_wet", "MIX", 0, 1, 0.5, { fmt: "PCT", flags: M }),
  P("chorus_feedback", "FEEDBACK", -0.95, 0.95, 0.4, { fmt: "BIP", flags: M }),
  P("chorus_frequency", "FREQUENCY", -6, 3, -3, { scale: EXPONENTIAL, fmt: "LFO_FREQ", flags: M }),
  P("chorus_sync", "SYNC", 0, 3, 1, { scale: INDEXED, fmt: "NAMES", names: "FREQ_SYNC", flags: M }),
  P("chorus_tempo", "TEMPO", 0, 10, 4, { scale: INDEXED, fmt: "NAMES", names: "TEMPO", flags: M }),
  P("chorus_mod_depth", "DEPTH", 0, 1, 0.5, { fmt: "PCT", flags: M }),
  P("chorus_delay_1", "DELAY 1", -10, -5.64386, -9, { scale: EXPONENTIAL, fmt: "SECS_EXP", flags: M }),
  P("chorus_delay_2", "DELAY 2", -10, -5.64386, -7, { scale: EXPONENTIAL, fmt: "SECS_EXP", flags: M }),
  P("flanger_on", "FLANGER", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON", flags: M }),
  P("flanger_dry_wet", "MIX", 0, 0.5, 0.5, { fmt: "PCT", flags: M }),
  P("flanger_feedback", "FEEDBACK", -1, 1, 0.5, { fmt: "BIP", flags: M }),
  P("flanger_frequency", "FREQUENCY", -5, 2, 2, { scale: EXPONENTIAL, fmt: "LFO_FREQ", flags: M }),
  P("flanger_sync", "SYNC", 0, 3, 1, { scale: INDEXED, fmt: "NAMES", names: "FREQ_SYNC", flags: M }),
  P("flanger_tempo", "TEMPO", 0, 10, 4, { scale: INDEXED, fmt: "NAMES", names: "TEMPO", flags: M }),
  P("flanger_center", "CENTER", 8, 136, 64, { fmt: "HZ_NOTE", store: [-64, 64], flags: M }),
  P("flanger_mod_depth", "DEPTH", 0, 1, 0.5, { fmt: "PCT", flags: M }),
  P("delay_on", "DELAY", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON", flags: M }),
  P("delay_dry_wet", "MIX", 0, 1, 0.3334, { fmt: "PCT", flags: M }),
  P("delay_feedback", "FEEDBACK", -1, 1, 0.5, { fmt: "BIP", flags: M }),
  P("delay_frequency", "TIME", -2, 9, 2, { scale: EXPONENTIAL, fmt: "DELAY_FREQ", flags: M }),
  P("delay_sync", "SYNC", 0, 3, 1, { scale: INDEXED, fmt: "NAMES", names: "FREQ_SYNC", flags: M }),
  P("delay_tempo", "TEMPO", 4, 12, 9, { scale: INDEXED, fmt: "NAMES", names: "TEMPO", flags: M }),
  P("delay_style", "STYLE", 0, 3, 0, { scale: INDEXED, fmt: "NAMES", names: "DELAY_STYLE", flags: M }),
  P("delay_filter_cutoff", "FILTER CUTOFF", 8, 136, 60, { fmt: "HZ_NOTE", store: [-64, 64], flags: M }),
  P("delay_filter_spread", "FILTER SPREAD", 0, 1, 1, { fmt: "PCT", flags: M }),
  P("reverb_on", "REVERB", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON", flags: M }),
  P("reverb_dry_wet", "MIX", 0, 1, 0.25, { fmt: "PCT", flags: M }),
  P("reverb_decay_time", "DECAY", -6, 6, 0, { scale: EXPONENTIAL, fmt: "SECS_EXP", flags: M }),
  P("reverb_size", "SIZE", 0, 1, 0.5, { fmt: "PCT", flags: M }),
  P("reverb_pre_low_cutoff", "LOW CUT", 0, 128, 0, { fmt: "HZ_NOTE", store: [0, 127], flags: M }),
  P("reverb_pre_high_cutoff", "HIGH CUT", 0, 128, 110, { fmt: "HZ_NOTE", store: [0, 127], flags: M }),
  P("reverb_high_shelf_cutoff", "HI SHELF", 0, 128, 90, { fmt: "HZ_NOTE", store: [0, 127], flags: M }),
  P("reverb_high_shelf_gain", "HI GAIN", -6, 0, -1, { fmt: "DB", flags: M }),
  P("eq_on", "EQ", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "OFF_ON", flags: M }),
  P("eq_low_mode", "LOW MODE", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "EQ_LOW", flags: M }),
  P("eq_low_cutoff", "LOW CUTOFF", 8, 136, 40, { fmt: "HZ_NOTE", store: [-64, 64], flags: M }),
  P("eq_low_gain", "LOW GAIN", -15, 15, 0, { fmt: "DB", flags: M }),
  P("eq_low_resonance", "LOW RESO", 0, 1, 0.3163, { scale: QUADRATIC, fmt: "PCT", flags: M }),
  P("eq_band_mode", "BAND MODE", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "EQ_BAND", flags: M }),
  P("eq_band_cutoff", "BAND CUTOFF", 8, 136, 80, { fmt: "HZ_NOTE", store: [-64, 64], flags: M }),
  P("eq_band_gain", "BAND GAIN", -15, 15, 0, { fmt: "DB", flags: M }),
  P("eq_band_resonance", "BAND RESO", 0, 1, 0.4473, { scale: QUADRATIC, fmt: "PCT", flags: M }),
  P("eq_high_mode", "HIGH MODE", 0, 1, 0, { scale: INDEXED, fmt: "NAMES", names: "EQ_HIGH", flags: M }),
  P("eq_high_cutoff", "HIGH CUTOFF", 8, 136, 100, { fmt: "HZ_NOTE", store: [-64, 64], flags: M }),
  P("eq_high_gain", "HIGH GAIN", -15, 15, 0, { fmt: "DB", flags: M }),
  P("eq_high_resonance", "HIGH RESO", 0, 1, 0.3163, { scale: QUADRATIC, fmt: "PCT", flags: M }),
];

export const INSTANCE_DEFAULTS = {
  osc_1_on: 1.0,
  osc_2_destination: 1.0,
  osc_3_destination: 3.0,
};

export const SOURCES = [
  "", "env_1", "env_2", "env_3", "lfo_1", "lfo_2", "lfo_3", "lfo_4", "random_1", "random_2",
  "velocity", "note", "note_in_octave", "random", "aftertouch", "mod_wheel", "pitch_wheel",
  "macro_control_1", "macro_control_2", "macro_control_3", "macro_control_4",
];

export const SOURCE_LABELS = [
  "OFF", "ENV 1", "ENV 2", "ENV 3", "LFO 1", "LFO 2", "LFO 3", "LFO 4", "RANDOM 1", "RANDOM 2",
  "VELOCITY", "NOTE", "NOTE IN OCT", "RANDOM", "AFTERTOUCH", "MOD WHEEL", "PITCH WHEEL",
  "MACRO 1", "MACRO 2", "MACRO 3", "MACRO 4",
];

export const VITAL_EFFECTS = ["chorus", "compressor", "delay", "distortion", "eq", "filter_fx", "flanger", "phaser", "reverb"];
export const EFFECTS = ["chorus", "delay", "distortion", "eq", "flanger", "reverb"];
export const EFFECT_LABELS = ["CHORUS", "DELAY", "DISTORTION", "EQ", "FLANGER", "REVERB"];

// Build ordered 309-param table
export const PARAMS = [];
export const PINDEX = Object.create(null);

for (const [prefix, count, fields] of GROUPS) {
  for (let n = 1; n <= count; n++) {
    for (const f of fields) {
      const full = `${prefix}_${n}_${f.id}`;
      const spec = { ...f };
      if (full in INSTANCE_DEFAULTS) spec.default = INSTANCE_DEFAULTS[full];
      const idx = PARAMS.length;
      PARAMS.push({ id: full, spec, group: prefix, instance: n });
      PINDEX[full] = idx;
    }
  }
}
for (const f of SINGLES) {
  const idx = PARAMS.length;
  PARAMS.push({ id: f.id, spec: { ...f }, group: "single", instance: 0 });
  PINDEX[f.id] = idx;
}

export const P_COUNT = PARAMS.length; // 309

// Python-compatible half-to-even rounding (matches Python's round() in vk_param_spec.py)
export function pyRound(x) {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return (f & 1) === 0 ? f : f + 1;
}

export function toStore(spec, raw) {
  const [vmin, vmax] = spec.store;
  const lo = spec.min, hi = spec.max;
  const clamped = Math.min(Math.max(raw, lo), hi);
  if (hi === lo) return vmin;
  return pyRound(vmin + ((clamped - lo) * (vmax - vmin)) / (hi - lo));
}

export function fromStore(spec, v) {
  const [vmin, vmax] = spec.store;
  if (vmax === vmin) return spec.min;
  return spec.min + ((spec.max - spec.min) * (v - vmin)) / (vmax - vmin);
}

export function formatParamValue(spec, storedVal, userWtNames = []) {
  const raw = fromStore(spec, storedVal);
  switch (spec.fmt) {
    case "NAMES": {
      const list = NAMES[spec.names] || [];
      return list[Math.round(raw)] ?? String(storedVal);
    }
    case "WTABLE": {
      const idx = storedVal & 0x7F;
      if (idx < BUILTIN_TABLES.length) return BUILTIN_TABLES[idx];
      const ui = idx - BUILTIN_TABLES.length;
      return userWtNames[ui] ? `U${ui + 1}: ${userWtNames[ui]}` : `USER ${ui + 1}`;
    }
    case "PCT": {
      const v = spec.scale === QUADRATIC ? raw * raw : raw;
      return `${Math.round(v * 100)}%`;
    }
    case "BIP":
      return `${raw >= 0 ? "+" : ""}${Math.round(raw * 100)}%`;
    case "SEMI":
      return `${raw >= 0 ? "+" : ""}${raw.toFixed(Math.abs(raw % 1) > 0.05 ? 1 : 0)} st`;
    case "CENTS":
      return `${raw >= 0 ? "+" : ""}${Math.round(raw * 100)} ct`;
    case "DEG":
      return `${Math.round(raw * 360)}°`;
    case "VOICES":
      return `${Math.round(raw)}`;
    case "SECS": {
      const s = spec.scale === QUARTIC ? Math.pow(Math.max(0, raw), 4) : raw;
      return s < 1 ? `${Math.round(s * 1000)} ms` : `${s.toFixed(2)} s`;
    }
    case "SECS_EXP": {
      const s = Math.pow(2, raw);
      return s < 1 ? `${(s * 1000).toFixed(1)} ms` : `${s.toFixed(2)} s`;
    }
    case "LFO_FREQ":
      return `${Math.pow(2, raw).toFixed(2)} Hz`;
    case "DELAY_FREQ":
      return `${(1000 / Math.pow(2, raw)).toFixed(1)} ms`;
    case "HZ_NOTE": {
      const hz = 440 * Math.pow(2, (raw - 69) / 12);
      return hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${Math.round(hz)} Hz`;
    }
    case "DB":
      return `${raw >= 0 ? "+" : ""}${raw.toFixed(1)} dB`;
    case "DB_SQRT": {
      const db = Math.sqrt(Math.max(0, raw)) - 80;
      return `${db.toFixed(1)} dB`;
    }
    default:
      return `${(spec.scale === QUADRATIC ? raw * raw : raw).toFixed(2)}`;
  }
}
