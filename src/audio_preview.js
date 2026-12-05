// SPDX-License-Identifier: GPL-3.0-only
// Lightweight Web Audio API previewer for Vitalik user wavetables and presets.
// Uses AudioContext.createPeriodicWave directly on Vitalik's 120-harmonic Q15 spectra
// for crystal-clear, band-limited auditioning without external audio libraries.

import { PARAMS, PINDEX, fromStore } from "./param_spec.js";
import { VK_NFRAMES, VK_NTABLES, VK_UWT_NHARM, unpackPatch } from "./vital_codec.js";

export class AudioPreview {
  constructor() {
    this.ctx = null;
    this.activeNodes = [];
  }

  ensureCtx() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error("Web Audio API not supported in this browser");
      this.ctx = new AC();
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  }

  stopAll() {
    const now = this.ctx ? this.ctx.currentTime : 0;
    for (const item of this.activeNodes) {
      try {
        if (item.gain) {
          item.gain.gain.cancelScheduledValues(now);
          item.gain.gain.setTargetAtTime(0.0001, now, 0.02);
        }
        if (item.stopAt) item.stopAt(now + 0.08);
      } catch (_) {}
    }
    this.activeNodes = [];
  }

  makePeriodicWaveFromSpec(ctx, spec, frameFloat) {
    const f = Math.max(0, Math.min(VK_NFRAMES - 1, frameFloat));
    const f0 = Math.floor(f), f1 = Math.min(VK_NFRAMES - 1, f0 + 1), fr = f - f0;
    const real = new Float32Array(VK_UWT_NHARM + 1);
    const imag = new Float32Array(VK_UWT_NHARM + 1);
    const b0 = f0 * VK_UWT_NHARM * 2;
    const b1 = f1 * VK_UWT_NHARM * 2;
    for (let k = 0; k < VK_UWT_NHARM; k++) {
      real[k + 1] = (spec[b0 + 2 * k] * (1 - fr) + spec[b1 + 2 * k] * fr) / 32767;
      imag[k + 1] = (spec[b0 + 2 * k + 1] * (1 - fr) + spec[b1 + 2 * k + 1] * fr) / 32767;
    }
    return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
  }

  makeBuiltinWave(ctx, tableIdx, waveFrame) {
    // Quick expressive approximation of Vitalik's built-in tables for browser preview
    const real = new Float32Array(65);
    const imag = new Float32Array(65);
    const pos = Math.max(0, Math.min(1, waveFrame / 255));
    if (tableIdx === 0) {
      // BASIC SHAPES: 0 sine -> 0.2 tri -> 0.4 saw -> 0.6 square -> 1.0 pulse
      if (pos < 0.12) {
        imag[1] = 1;
      } else if (pos < 0.3) {
        for (let k = 1; k <= 31; k += 2) imag[k] = ((k % 4 === 1) ? 1 : -1) / (k * k);
      } else if (pos < 0.52) {
        for (let k = 1; k <= 64; k++) imag[k] = 1 / k;
      } else {
        const duty = Math.max(0.08, 0.5 - (pos - 0.6) * 0.8);
        for (let k = 1; k <= 64; k++) imag[k] = Math.sin(k * Math.PI * duty) / k;
      }
    } else if (tableIdx === 2) {
      // PWM
      const duty = 0.05 + pos * 0.45;
      for (let k = 1; k <= 64; k++) imag[k] = Math.sin(k * Math.PI * duty) / k;
    } else if (tableIdx === 10 || tableIdx === 11) {
      // ODD / ORGAN
      for (let k = 1; k <= 31; k += 2) imag[k] = Math.pow(0.7 + pos * 0.28, k) / Math.sqrt(k);
    } else {
      // Rich harmonic sweep
      const tilt = 0.4 + pos * 1.4;
      for (let k = 1; k <= 64; k++) imag[k] = 1 / Math.pow(k, Math.max(0.35, 1.8 - tilt));
    }
    return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
  }

  playWavetable(spec, { midiNote = 48, frameIdx = 0, sweep = false, duration = 1.4 } = {}) {
    const ctx = this.ensureCtx();
    this.stopAll();
    const now = ctx.currentTime;
    const freq = 440 * Math.pow(2, (midiNote - 69) / 12);

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.exponentialRampToValueAtTime(0.24, now + 0.02);
    master.gain.setValueAtTime(0.24, now + duration - 0.18);
    master.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    master.connect(ctx.destination);

    if (!sweep) {
      const osc = ctx.createOscillator();
      osc.frequency.setValueAtTime(freq, now);
      osc.setPeriodicWave(this.makePeriodicWaveFromSpec(ctx, spec, frameIdx));
      osc.connect(master);
      osc.start(now);
      osc.stop(now + duration + 0.02);
      this.activeNodes.push({ gain: master, stopAt: (t) => osc.stop(t) });
      return;
    }

    // Smooth crossfaded 16-frame wavetable sweep
    const stepDur = duration / VK_NFRAMES;
    const oscs = [];
    for (let f = 0; f < VK_NFRAMES; f++) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.frequency.setValueAtTime(freq, now);
      osc.setPeriodicWave(this.makePeriodicWaveFromSpec(ctx, spec, f));
      const tStart = now + f * stepDur;
      const tEnd = tStart + stepDur;
      g.gain.setValueAtTime(0, now);
      if (f === 0) {
        g.gain.setValueAtTime(1, now);
      } else {
        g.gain.setValueAtTime(0, Math.max(now, tStart - stepDur * 0.5));
        g.gain.linearRampToValueAtTime(1, tStart);
      }
      if (f < VK_NFRAMES - 1) {
        g.gain.setValueAtTime(1, tStart);
        g.gain.linearRampToValueAtTime(0, tEnd);
      }
      osc.connect(g);
      g.connect(master);
      osc.start(now);
      osc.stop(now + duration + 0.05);
      oscs.push(osc);
    }
    this.activeNodes.push({ gain: master, stopAt: (t) => oscs.forEach((o) => o.stop(t)) });
  }

  playPreset(rawPatch, uwtSlots, { midiNote = 60, duration = 1.25 } = {}) {
    const info = unpackPatch(rawPatch);
    if (!info) return;
    const ctx = this.ensureCtx();
    this.stopAll();
    const now = ctx.currentTime;
    const { p } = info;

    const getVal = (id) => {
      const idx = PINDEX[id];
      return fromStore(PARAMS[idx].spec, p[idx]);
    };

    // ENV 1 ADSR
    const atk = Math.min(1.2, Math.max(0.005, Math.pow(Math.max(0, getVal("env_1_attack")), 4)));
    const dec = Math.min(1.5, Math.max(0.02, Math.pow(Math.max(0, getVal("env_1_decay")), 4)));
    const sus = Math.max(0.02, Math.min(1, getVal("env_1_sustain")));
    const rel = Math.min(1.2, Math.max(0.04, Math.pow(Math.max(0, getVal("env_1_release")), 4)));

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.0001, now);
    amp.gain.linearRampToValueAtTime(0.22, now + atk);
    amp.gain.exponentialRampToValueAtTime(Math.max(0.001, 0.22 * sus), now + atk + dec);
    const noteOff = now + Math.max(duration, atk + 0.25);
    amp.gain.setValueAtTime(Math.max(0.001, 0.22 * sus), noteOff);
    amp.gain.exponentialRampToValueAtTime(0.0001, noteOff + rel);

    // Filter 1 (if on)
    let sink = amp;
    if (p[PINDEX["filter_1_on"]]) {
      const flt = ctx.createBiquadFilter();
      const cutNote = getVal("filter_1_cutoff");
      const cutHz = Math.min(18000, Math.max(30, 440 * Math.pow(2, (cutNote - 69) / 12)));
      const res = getVal("filter_1_resonance");
      const blend = getVal("filter_1_blend");
      flt.type = blend > 1.35 ? "highpass" : blend > 0.65 ? "bandpass" : "lowpass";
      flt.frequency.setValueAtTime(cutHz, now);
      flt.Q.setValueAtTime(0.7 + res * 12, now);
      flt.connect(amp);
      sink = flt;
    }
    amp.connect(ctx.destination);

    const oscs = [];
    const voiceTrans = getVal("voice_transpose");
    for (let o = 1; o <= 3; o++) {
      if (!p[PINDEX[`osc_${o}_on`]]) continue;
      const lvlRaw = getVal(`osc_${o}_level`);
      const lvl = Math.max(0.02, lvlRaw * lvlRaw);
      const trans = getVal(`osc_${o}_transpose`) + voiceTrans;
      const tune = getVal(`osc_${o}_tune`);
      const wtIdx = p[PINDEX[`osc_${o}_wavetable`]] & 0x7F;
      const wf = getVal(`osc_${o}_wave_frame`);
      const uni = Math.min(5, Math.max(1, Math.round(getVal(`osc_${o}_unison_voices`))));
      const detRaw = getVal(`osc_${o}_unison_detune`);
      const detPct = (detRaw * detRaw) / 100; // 0..1

      let wave;
      if (wtIdx >= VK_NTABLES && uwtSlots[wtIdx - VK_NTABLES]) {
        wave = this.makePeriodicWaveFromSpec(ctx, uwtSlots[wtIdx - VK_NTABLES].spec, (wf / 255) * (VK_NFRAMES - 1));
      } else {
        wave = this.makeBuiltinWave(ctx, wtIdx, wf);
      }

      const baseFreq = 440 * Math.pow(2, (midiNote + trans + tune - 69) / 12);
      for (let u = 0; u < uni; u++) {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        const spread = uni > 1 ? ((u / (uni - 1)) * 2 - 1) * (detPct * 35) : 0; // cents
        osc.frequency.setValueAtTime(baseFreq, now);
        osc.detune.setValueAtTime(spread, now);
        osc.setPeriodicWave(wave);
        g.gain.setValueAtTime(lvl / Math.sqrt(uni) * 0.55, now);
        osc.connect(g);
        g.connect(sink);
        osc.start(now);
        osc.stop(noteOff + rel + 0.05);
        oscs.push(osc);
      }
    }
    this.activeNodes.push({ gain: amp, stopAt: (t) => oscs.forEach((o) => o.stop(t)) });
  }
}
