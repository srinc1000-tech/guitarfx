# Loboto-Tone: guitar effects lab (web version)

A mobile guitar effects app with a retro sci-fi brain-in-a-jar theme: noise gate, drive pedal, 3-voice amp, cabinet sim, chorus, delay (free or tempo-synced), reverb, a tempo-synced looper with overdub/undo/redo, tuner, metronome, presets and WAV recording.

This is the web version, built to dial in the sound and controls before the native Android app. Everything was written from scratch; no code from GarageBand, Loopy Pro or any other app is used.

## Run it on your phone

The browser only allows the microphone on **HTTPS** (or `localhost`), so the app has to be hosted. Any static host works:

- **Live:** https://srinc1000-tech.github.io/guitarfx/ (this repo, served by GitHub Pages). That version can be installed: in Chrome, open the menu and choose *Add to Home screen*. It then runs full-screen and works offline.
- **Single file:** `dist/guitarfx.html` is the whole app in one file. Upload it to any HTTPS host and open it. It works the same, but can't be installed as an app.
- **On a computer:** `cd web && python3 -m http.server 8000`, then open `http://localhost:8000`.

### Getting a good signal on the Moto G
1. **Wired headphones only.** Bluetooth adds 150 ms or more of delay, and the phone speaker will feed back into the guitar input.
2. Guitar goes into the mic contact of the 3.5 mm jack, through a TRRS splitter or your buffer box. Pick it in the **Input** menu that appears after you tap Start.
3. Set **Input gain** so the IN meter peaks in the yellow and the red dot never lights.
4. Raise **Gate threshold** until the hiss disappears when you aren't playing.

Expect about 40–100 ms of total delay in Chrome on Android. That's fine for looping, practising with the metronome and recording takes, but noticeable when playing live through it. Getting below that is what the native version is for.

## Using it
| | |
|---|---|
| Big looper button | **REC** → **PLAY** (closes the first loop) → **DUB** (overdub) → **PLAY** |
| ■ | stop / play from the top |
| ↶ ↷ ✕ | undo layer / redo layer / clear |
| Snap loops to bars | with the metronome on, the first loop rounds to whole bars (stop early and it records to the bar line; stop late and it trims), and the metronome then locks to the loop |
| ● (top bar) | records what you hear (guitar + loop, no click) as a WAV take |
| ♪ | tuner (YIN pitch detection on the dry input; mutes output while open) |
| Presets | 5 factory sounds; save your own, export/import them as JSON |

Double-tap any slider to reset it.

## Files
```
engine.js     all DSP: one AudioWorklet, plain per-sample math (this is what gets ported)
app.js        UI, audio setup, tuner, presets, WAV encoding
index.html, style.css, manifest.webmanifest, sw.js, icons
dist/guitarfx.html   single-file build (python3 build_standalone.py)
test/test_engine.js  offline DSP tests (node test/test_engine.js)
test/test_browser.js headless Chrome smoke test with a fake microphone
```

### Signal chain
input gain → noise gate → drive (180 Hz HPF, 720 Hz mid hump, ADAA soft-clip, tone LPF) → amp (HPF, 2 asymmetric tube stages with antiderivative anti-aliasing, bass/mid/treble/presence) → cab (7-biquad speaker/mic curve, 1x12 or 4x12) → chorus → delay (gliding time, filtered feedback) → Freeverb → master → looper → recorder tap → metronome → soft limiter (never exceeds 0 dBFS).

## Plan for the native Android version
`engine.js` has no Web Audio dependencies (`GuitarEngineCore` is plain classes and arrays), so the port is mostly mechanical:

| Web | Native |
|---|---|
| `GuitarEngineCore` + effect classes | C++ classes with the same names, `double` inside the tube stages |
| AudioWorklet `process()` | `oboe::FullDuplexStream` callback, `PerformanceMode::LowLatency`, `SharingMode::Exclusive`, float |
| `port.postMessage` params | `std::atomic<float>` per parameter, set from Kotlin over JNI |
| meters/loop state messages | lock-free ring buffer the UI polls ~25×/s |
| `new Float32Array` in looper/recorder | preallocated pools (never allocate on the audio thread) |
| JS has no denormals | enable flush-to-zero on the audio thread |
| HTML UI | Jetpack Compose, same layout |

Typical result on a mid-range phone is around 15–35 ms round trip with wired headphones.

**Play Store:** the native app is the one to publish. A common split is free core effects + looper, with paid Pro unlocking more amp models, IR cabinet loading, unlimited presets and longer loops. Keep ads off the playing screen, since ad SDK work can cause audio dropouts.

## Loboto-Graph

`graph/` is a separate app that only plays the hologram videos from `screensaver/list.json`, full screen. The website version is `graph/index.html`; the Android app in `graph/android` bundles the same page. `.github/workflows/graph.yml` builds it and publishes it under the release tag `graph`.
