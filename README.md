# Vitalik Manager

Lightweight, standalone preset & wavetable librarian for the **[Vitalik](https://github.com/mtytel/vital)** wavetable synthesizer firmware on the **M-VAVE FM-1** and **SMK-37** (Patch v2).

## Features

- **Native Vital Preset Support (`.vital`)**: Converts `.vital` presets directly (all 309 Vitalik v2 parameters, 16-slot modulation compaction, weighted 16-point LFO curve reduction, FX chain ordering, and embedded custom wavetables) with a detailed conversion report.
- **Recorded Samples Become Wavetables**: A preset built on Vital's SAMPLE source (a piano, a voice) no longer plays white noise: the recording's pitch is detected, 16 cycles from its attack to its decay become a user wavetable on a free oscillator, and a free envelope scans them over the recording's length. Noise-like samples stay white noise.
- **Compressor Level Make-Up**: Vitalik has no compressor, so quiet Vital presets that rely on Vital's upward/OTT compressor are played through an embedded WebAssembly build of Vitalik's engine (`vk_probe_wasm.js`) and Vital's multiband compressor math (`level_probe.js`) to restore their output level (volume first, then oscillator levels, capped to stay under the limiter knee).
- **Vital's Compressor Level Made Up**: Vitalik has no compressor, and many Vital presets are built quiet for Vital's upward (OTT-style) compressor to lift. On import the Manager plays the patch in Vitalik's own engine (built into the page as WebAssembly), runs it through a copy of Vital's compressor, and puts the level it would have added back into the patch volume, then the oscillator levels. It is capped so the peaks stay under Vitalik's limiter, and the conversion notes say what was measured and made up. Only the level comes back, not the compressor's squash. The result is byte-identical to `Vitalik/tools/vital_import.py`.
- **Wavetable Converter & 3D Visualizer**: Imports `.vitaltable`, `.wav` (8/16/24/32-bit PCM & float32), `.vitalbank`/`.zip`, and `.vkwt` into Vitalik's 16-frame × 120-harmonic Q15 spectrum format. Includes a 3D waterfall view, frame scrubber, harmonic spectrum display, and `.wav` export (16×2048 32-bit float, Serum/Vital compatible).
- **Bidirectional USB-MIDI SysEx (`kit_backup.h`)**:
  - **Pull from Device** to inspect, reorganize, rename, or export presets & wavetables currently on your FM-1 / SMK-37.
  - **Push to Device** over USB-MIDI with automatic reboot.
  - **Full Flash Backup** to a timestamped JSON archive.
- **Automatic Link Retargeting & Project Safety**:
  - Drag-and-drop reorder or swap User Wavetables (`U01–U16`) and every preset referencing them updates automatically.
  - Automatically detects **4-Track Groovebox Projects (`VKPJ`)** in flash slots `4–7` (`U09–U16`) and protects them from accidental overwrite.
- **Browser Audio Preview**: Audition presets and sweep wavetable frames directly via Web Audio `PeriodicWave` synthesis.
- **Offline Flash Export**: Export `pack.json` (`vitalik-flash-v2` for the Vitalik Web Emulator) or 1 MiB `.bin` NOR flash images.

## Standalone Release Downloads

Two lightweight artifacts are built for every release:

1. **`vitalik-manager.html`** (~326 KB single file, zero dependencies)
   - Host on GitHub Pages or open in Chrome/Edge over HTTPS/localhost for direct Web MIDI SysEx.
   - Also works 100% offline via `file://` for converting `.vital` presets, inspecting wavetables, and exporting `pack.json` / `.bin`.
2. **`VitalikManager.exe`** (Windows standalone executable, ~8 MB, zero external deps)
   - Double-click to launch locally on `127.0.0.1` and open in any browser (Chrome, Edge, Firefox).
   - Includes a built-in native **Windows WinMM MIDI SysEx bridge** (`ctypes` → `winmm.dll`) so USB-MIDI hardware transfers work offline without Web MIDI permission dialogs.

## Parity with Vitalik's Python importer

The converter is a port of Vitalik's `tools/vital_import.py`, and the two must turn the same `.vital` into the same
bytes. **Every change to the Python porter goes with the same change here, in the same piece of work.**

| Here | Vitalik |
| --- | --- |
| `src/vital_codec.js` | `tools/vital_import.py` |
| `src/param_spec.js` | `tools/vk_param_spec.py` |
| `src/level_probe.js` | `tools/vk_level_probe.c` |
| `src/vk_probe_wasm.js` (built) | `web/probe/vk_probe_wasm.c`, `tools/vk_probe_render.h`, the engine |

After porting, run `node tests/verify_codec.mjs`; every patch must be byte-identical to `vital_import.py`'s. Add
presets that show the change to its lists. Then rebuild `dist/`. The checklist is in Vitalik's `HANDOFF.md`,
"Importer parity with Vitalik Manager".

## Building from Source

Requires Python 3.10+ (standard library only for the HTML bundle and local launcher; `pyinstaller` only to package the standalone `.exe`).

```bash
# 1. Build the single-file standalone HTML (dist/vitalik-manager.html)
python scripts/build_bundle.py

# 2. Run locally without building an EXE (Windows/macOS/Linux)
python launcher/vitalik_manager.py

# 3. Build standalone executable (dist/VitalikManager.exe)
python launcher/build_exe.py

# Rebuild the level probe (src/vk_probe_wasm.js, committed) after Vitalik's engine changes:
# needs LLVM clang + wasm-ld and a Vitalik checkout (../Vitalik/Vitalik or VITALIK_ROOT)
python scripts/build_probe_wasm.py

# 4. Run verification tests (requires Node.js 18+)
node tests/verify_codec.mjs

# 5. (Optional) Rebuild src/vk_probe_wasm.js after Vitalik engine changes (requires LLVM clang + wasm-ld)
python scripts/build_probe_wasm.py
```

## License

GPL-3.0-only. See [LICENSE](LICENSE).
