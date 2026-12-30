/*
 * GuitarFX DSP engine
 * -------------------
 * Every effect is written as plain per-sample math (no Web Audio nodes) so this
 * file can be ported almost line-for-line to C++ for the native Android/Oboe app.
 * Porting notes are marked "C++:".
 *
 * Signal chain (mono):
 *   input gain -> noise gate -> vocal pitch correct -> wah -> drive pedal -> amp (2 ADAA tube stages + tone stack)
 *   -> cabinet sim -> flanger -> chorus -> delay -> reverb -> master
 *   -> looper (records post-FX, plays back mixed in) -> recorder tap -> + metronome -> safety limiter
 */

const TWO_PI = Math.PI * 2;
const dbToLin = (d) => Math.pow(10, d / 20);
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
// one-pole smoothing coefficient for a time constant in seconds
const coef = (sec, fs) => 1 - Math.exp(-1 / (Math.max(sec, 1e-5) * fs));

// ---------------------------------------------------------------- Biquad (RBJ cookbook)
class Biquad {
  constructor() { this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.z1 = 0; this.z2 = 0; }
  set(type, fs, f, Q = 0.7071, gainDb = 0) {
    f = clamp(f, 10, fs * 0.45);
    const A = Math.pow(10, gainDb / 40), w0 = TWO_PI * f / fs;
    const cw = Math.cos(w0), sw = Math.sin(w0), alpha = sw / (2 * Q);
    let b0, b1, b2, a0, a1, a2;
    switch (type) {
      case 'lowpass': b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'highpass': b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'peaking': b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break;
      case 'lowshelf': {
        const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) - (A - 1) * cw + s); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - s);
        a0 = (A + 1) + (A - 1) * cw + s; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - s; break;
      }
      case 'highshelf': {
        const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) + (A - 1) * cw + s); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - s);
        a0 = (A + 1) - (A - 1) * cw + s; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - s; break;
      }
      default: b0 = 1; b1 = 0; b2 = 0; a0 = 1; a1 = 0; a2 = 0;
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
  }
  process(x) { // transposed direct form II.  C++: flush denormals (FTZ/DAZ) on the audio thread.
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

// ---------------------------------------------------------------- Anti-aliased tube stage
// First-order antiderivative anti-aliasing (ADAA) of an asymmetric tanh.
// Much less aliasing than a plain waveshaper, with no oversampling.  C++: use double here.
class TubeStage {
  constructor(bias = 0) { this.xp = 0; this.setBias(bias); }
  setBias(b) { this.bias = b; this.tb = Math.tanh(b); }
  f(x) { return Math.tanh(x + this.bias) - this.tb; }
  F(x) { // antiderivative of f: log(cosh(x+b)) - tanh(b)*x, in a numerically stable form
    const a = Math.abs(x + this.bias);
    return a + Math.log1p(Math.exp(-2 * a)) - Math.LN2 - this.tb * x;
  }
  process(x) {
    const d = x - this.xp;
    const y = Math.abs(d) < 1e-6 ? this.f(0.5 * (x + this.xp)) : (this.F(x) - this.F(this.xp)) / d;
    this.xp = x;
    return y;
  }
}

// ---------------------------------------------------------------- Delay line with fractional read
class DelayLine {
  constructor(maxSamples) {
    let n = 1; while (n < maxSamples + 4) n <<= 1;
    this.buf = new Float32Array(n); this.mask = n - 1; this.w = 0;
  }
  write(x) { this.buf[this.w] = x; this.w = (this.w + 1) & this.mask; }
  read(d) { // d = delay in samples (>= 1), linear interpolation
    const rp = this.w - d, i = Math.floor(rp), fr = rp - i;
    const a = this.buf[i & this.mask], b = this.buf[(i + 1) & this.mask];
    return a + (b - a) * fr;
  }
}

// ---------------------------------------------------------------- Vocal pitch correction
// Detects the sung note (YIN on a 4x-decimated copy), snaps it to the nearest note of a key and
// scale, then shifts the voice with a two-head delay-line pitch shifter. The window is a whole
// number of pitch periods so the two heads stay in phase (no comb filtering on held notes).
// Speed 0 = instant snap (robotic), 1 = slow and natural.  ~12-20 ms of latency while on.
const PC_SCALES = [0xFFF, 0xAB5, 0x5AD];   // chromatic, major (0 2 4 5 7 9 11), natural minor (0 2 3 5 7 8 10)
class PitchCorrector {
  constructor(fs) {
    this.fs = fs;
    this.D = Math.max(1, Math.round(fs / 11025)); this.dfs = fs / this.D;
    this.aa1 = new Biquad(); this.aa2 = new Biquad();
    this.aa1.set('lowpass', fs, 0.4 * this.dfs, 0.54); this.aa2.set('lowpass', fs, 0.4 * this.dfs, 1.31);
    this.N = 512; this.WIN = 192; this.HOP = 64;
    this.maxTau = Math.min(this.N - this.WIN - 2, Math.floor(this.dfs / 55));
    this.minTau = Math.max(2, Math.floor(this.dfs / 1100));
    this.dbuf = new Float32Array(this.N); this.dw = 0; this.dc = 0; this.hopC = 0;
    this.frame = new Float64Array(this.N); this.dif = new Float64Array(this.maxTau + 2);
    this.line = new DelayLine(Math.ceil(0.08 * fs));
    this.minD = Math.round(0.002 * fs); this.maxWin = Math.floor(0.07 * fs);
    this.ph = 0.25; this.win = Math.round(0.02 * fs); this.winT = this.win; this.winSm = coef(0.05, fs);
    this.corr = 0; this.corrT = 0; this.k = 1; this.target = -1; this.midiIn = -1; this.unv = 0;
    this.unvMax = Math.ceil(0.08 * fs / (this.HOP * this.D));
    this.key = 0; this.mask = 0xFFF;
  }
  set(key, scale, speed) {
    this.key = (((key | 0) % 12) + 12) % 12;
    this.mask = PC_SCALES[clamp(scale | 0, 0, 2)];
    const t = 0.3 * speed * speed;
    this.k = t < 1e-4 ? 1 : 1 - Math.exp(-1 / (t * this.fs));
  }
  allowed(n) { return (this.mask >> ((((n - this.key) % 12) + 12) % 12)) & 1; }
  snap(m) {
    if (this.target >= 0 && Math.abs(m - this.target) < 0.65 && this.allowed(this.target)) return this.target;
    const r = Math.round(m); let best = r, bd = 99;
    for (let n = r - 2; n <= r + 2; n++) if (this.allowed(n)) { const dd = Math.abs(m - n); if (dd < bd) { bd = dd; best = n; } }
    return best;
  }
  unvoiced() {
    if (++this.unv >= this.unvMax) { this.corrT = 0; this.target = -1; this.midiIn = -1; }
  }
  detect() {
    const N = this.N, W = this.WIN, T = this.maxTau, f = this.frame, L = W + T;
    let e = 0;
    for (let j = 0; j < L; j++) { const v = this.dbuf[(this.dw - L + j + N) & (N - 1)]; f[j] = v; }
    for (let j = 0; j < W; j++) e += f[j] * f[j];
    if (e / W < 1e-5) { this.unvoiced(); return; }
    const d = this.dif; d[0] = 1; let run = 0, best = -1;
    for (let tau = 1; tau <= T; tau++) {
      let sum = 0;
      for (let j = 0; j < W; j++) { const q = f[j] - f[j + tau]; sum += q * q; }
      run += sum; d[tau] = run > 0 ? (sum * tau) / run : 1;
    }
    for (let tau = this.minTau; tau < T; tau++) {
      if (d[tau] < 0.15) { while (tau + 1 < T && d[tau + 1] < d[tau]) tau++; best = tau; break; }
    }
    if (best < 1) { this.unvoiced(); return; }
    const a = d[best - 1], b = d[best], c = d[best + 1], den = a - 2 * b + c;
    const t = best + (Math.abs(den) > 1e-12 ? clamp((0.5 * (a - c)) / den, -1, 1) : 0);
    const hz = this.dfs / t;
    this.unv = 0;
    this.midiIn = 69 + 12 * Math.log2(hz / 440);
    this.target = this.snap(this.midiIn);
    this.corrT = clamp(this.target - this.midiIn, -2, 2);
    const period = this.fs / hz;
    const m = Math.max(1, Math.round((0.01 * this.fs) / period));
    this.winT = Math.min(this.maxWin, 2 * m * period);
  }
  process(x, on) {
    const y = this.aa2.process(this.aa1.process(x));
    if (++this.dc >= this.D) {
      this.dc = 0; this.dbuf[this.dw] = y; this.dw = (this.dw + 1) & (this.N - 1);
      if (on && ++this.hopC >= this.HOP) { this.hopC = 0; this.detect(); }
    }
    this.line.write(x);
    if (!on) return x;
    this.corr += (this.corrT - this.corr) * this.k;
    const ratio = Math.pow(2, this.corr / 12);
    this.win += (this.winT - this.win) * this.winSm;
    this.ph += (1 - ratio) / this.win;
    if (this.ph >= 1) this.ph -= 1; else if (this.ph < 0) this.ph += 1;
    let p2 = this.ph + 0.5; if (p2 >= 1) p2 -= 1;
    const s1 = Math.sin(Math.PI * this.ph), g1 = s1 * s1;
    return this.line.read(this.minD + this.ph * this.win) * g1 + this.line.read(this.minD + p2 * this.win) * (1 - g1);
  }
}

// ---------------------------------------------------------------- Freeverb (mono)
class Comb {
  constructor(n) { this.buf = new Float32Array(n); this.i = 0; this.filt = 0; this.fb = 0.84; this.damp = 0.2; }
  process(x) {
    const out = this.buf[this.i];
    this.filt = out * (1 - this.damp) + this.filt * this.damp;
    this.buf[this.i] = x + this.filt * this.fb;
    if (++this.i >= this.buf.length) this.i = 0;
    return out;
  }
}
class Allpass {
  constructor(n) { this.buf = new Float32Array(n); this.i = 0; }
  process(x) {
    const b = this.buf[this.i], out = b - x;
    this.buf[this.i] = x + b * 0.5;
    if (++this.i >= this.buf.length) this.i = 0;
    return out;
  }
}
class Reverb {
  constructor(fs) {
    const s = fs / 44100;
    this.combs = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617].map((n) => new Comb(Math.round(n * s)));
    this.aps = [556, 441, 341, 225].map((n) => new Allpass(Math.round(n * s)));
  }
  set(size, damp) {
    for (const c of this.combs) { c.fb = 0.7 + 0.28 * size; c.damp = 0.4 * damp; }
  }
  process(x) {
    const inp = x * 0.015;
    let y = 0;
    for (let k = 0; k < 8; k++) y += this.combs[k].process(inp);
    for (let k = 0; k < 4; k++) y = this.aps[k].process(y);
    return y * 3;
  }
}

// ---------------------------------------------------------------- Defaults (shared with UI + presets)
const DEFAULTS = {
  inputGain: 0,            // dB  -12..+24
  gateOn: true, gateThresh: -58,          // dB
  pcOn: false, pcKey: 0, pcScale: 0, pcSpeed: 0.35, pcMix: 1,   // vocal pitch correct: key 0 = C, scale 0 chromatic / 1 major / 2 minor
  ocOn: false, ocSub: 0.5, ocUp: 0, ocDry: 0.7, ocTone: 0.6,   // octave pedal
  swOn: false, swRise: 0.45, swSens: 0.5,   // swell: each note fades in from silence
  wahOn: false, wahMode: 0, wahPos: 0.5, wahSens: 0.6, wahRate: 0.35, wahQ: 0.5,   // mode 0 = auto (envelope), 1 = sweep (LFO), 2 = foot (manual)
  driveOn: false, drive: 0.5, driveTone: 0.5, driveLevel: 0.5,
  ampOn: true, ampModel: 1, ampGain: 0.5, bass: 0, mid: 0, treble: 0, presence: 0, ampVolume: 0.6,
  cabOn: true, cabType: 1,                // 0 = 1x12 combo, 1 = 4x12 closed back
  flangerOn: false, flRate: 0.25, flDepth: 0.7, flRegen: 0.5, flMix: 0.7,
  chorusOn: false, chorusRate: 0.8, chorusDepth: 0.5, chorusMix: 0.5,
  delayOn: false, delayTime: 380, delaySync: 0, delayFeedback: 0.35, delayTone: 0.5, delayMix: 0.3,
  reverbOn: true, reverbSize: 0.5, reverbDamp: 0.5, reverbMix: 0.18,
  master: 0,               // dB  -24..+6
  monitor: true,           // hear live guitar
  hush: 0,                 // 1 = the live input is recorded but not heard (phone's own mic next to its speaker)
  bpm: 100, beatsPerBar: 4, metroOn: false, metroVol: 0.5, loopSync: true, loopLevel: 1,
  // studio (multitrack + drums)
  stVol0: 0.8, stVol1: 0.8, stVol2: 0.8, stVol3: 0.8, stVol4: 0.8, stVol5: 0.8, stVol6: 0.8, stVol7: 0.8,
  stMute: 0, stSolo: 0, stArm: 0, stLoop: 0, stLat: 0, songBars: 16,
  drOn: 1, drVol: 0.7, swing: 0, swingMode: 0, drAud: 0,
  // keyboards
  kbSound: 0, kbVol: 0.8, recSrc: 0,
};

// Amp voicings: pre-gain range (dB), stage biases, second-stage gain (dB)
const AMP_MODELS = [
  { name: 'Clean',  preMax: 18, bias1: 0.05, bias2: 0.0, stage2: 0,  mix2: 0 },
  { name: 'Crunch', preMax: 32, bias1: 0.20, bias2: 0.1, stage2: 6,  mix2: 1 },
  { name: 'Lead',   preMax: 42, bias1: 0.25, bias2: 0.15, stage2: 16, mix2: 1 },
];

// ---------------------------------------------------------------- Studio: drum machine + 8-track recorder
// Drum sounds are synthesized (no samples).  Noise comes from a 32-bit xorshift so the C++ port
// produces the same numbers.  C++: studio.hpp mirrors this file line for line.
const ST_TRACKS = 8, DR_INST = 8, DR_STEPS = 16, DR_PATS = 4, DR_MAXBARS = 512, ST_MAX_SEC = 300, PEAK_BLOCK = 1024;
const PEAK_ALPH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const q16 = (v) => { v = v > 1 ? 1 : v < -1 ? -1 : v; return Math.floor(v * 32767 + 0.5); };

const DR_VOICES = 14, DR_SGAIN = [0.7, 0.62, 0.6, 0.42, 0.42, 0.6, 0.6, 0.55];
const DR_JAM = 5, JAM_ARR = [0, 0, 0, 1];   // drAud 5: jam beat for the pedal screen, main x3 + fill
class DrumKit {
  constructor(fs) {
    this.fs = fs; this.seed = 22222;
    const d = (s) => Math.exp(-1 / (s * fs));
    this.dkA = d(0.17); this.dkP = d(0.03); this.dkC = d(0.0025);
    this.dsT = d(0.07); this.dsN = d(0.14); this.dcB = d(0.007); this.dcT = d(0.16);
    this.dhC = d(0.04); this.dhO = d(0.32); this.dtA = d(0.2); this.dtP = d(0.09); this.dcr = d(1.1);
    this.sHp = new Biquad(); this.sHp.set('highpass', fs, 1500, 0.7);
    this.sLp = new Biquad(); this.sLp.set('lowpass', fs, 9000, 0.7);
    this.cHp = new Biquad(); this.cHp.set('highpass', fs, 900, 1.0);
    this.cLp = new Biquad(); this.cLp.set('lowpass', fs, 2400, 1.0);
    this.hHp1 = new Biquad(); this.hHp1.set('highpass', fs, 7000, 0.8);
    this.hHp2 = new Biquad(); this.hHp2.set('highpass', fs, 7000, 0.8);
    this.crHp = new Biquad(); this.crHp.set('highpass', fs, 4200, 0.7);
    this.mInc = [205.3, 304.4, 369.6, 522.7, 540.0, 800.0].map((f) => f * 1.6 / fs);
    this.mPh = [0, 0, 0, 0, 0, 0];
    this.kA = 0; this.kP = 0; this.kC = 0; this.kPh = 0;
    this.sT = 0; this.sN = 0; this.sPh1 = 0; this.sPh2 = 0;
    this.cOn = false; this.cCnt = 0; this.cV = 0; this.cB = 0; this.cT = 0;
    this.c1 = Math.floor(0.011 * fs); this.c2 = Math.floor(0.022 * fs);
    this.hC = 0; this.hO = 0; this.cr = 0;
    this.tLA = 0; this.tLP = 0; this.tLPh = 0; this.tHA = 0; this.tHP = 0; this.tHPh = 0;
    // recorded hits (Virtuosity Drums, CC0): several takes per drum and strength, played in rotation.
    // Drums without a recording (the clap), or everything until the file has loaded, use the synth above.
    this.bank = null; this.rr = new Array(DR_INST * 2).fill(0); this.vAge = 0; this.vRel = d(0.012);
    this.sv = []; for (let i = 0; i < DR_VOICES; i++) this.sv.push({ on: false, inst: 0, base: 0, n: 0, pos: 0, step: 1, g: 0, env: 1, rel: false, age: 0 });
  }
  load(data, sr, notes) {
    const hits = Array.from({ length: DR_INST * 2 }, () => []);
    for (const h of notes) if (h.i >= 0 && h.i < DR_INST && h.s >= 0 && h.n > 4 && h.s + h.n <= data.length) hits[h.i * 2 + (h.v === 2 ? 1 : 0)].push(h);
    this.bank = { d: data, sc: data instanceof Int16Array ? 1 / 32768 : 1, sr, hits };
  }
  playHit(inst, v) {
    const B = this.bank; if (!B) return false;
    const k = inst * 2 + (v >= 0.99 ? 1 : 0), list = B.hits[k];
    if (!list.length) return false;
    const h = list[this.rr[k]++ % list.length];
    for (const o of this.sv) if (o.on && (o.inst === inst || (inst === 3 && o.inst === 4))) o.rel = true;   // closed hat chokes the open one
    let s = this.sv.find((o) => !o.on);
    if (!s) { s = this.sv[0]; for (const o of this.sv) if (o.age < s.age) s = o; }
    s.on = true; s.inst = inst; s.base = h.s; s.n = h.n; s.pos = 0; s.step = B.sr / this.fs; s.g = v * DR_SGAIN[inst] * B.sc; s.env = 1; s.rel = false; s.age = ++this.vAge;
    return true;
  }
  sampled() {
    let out = 0; const B = this.bank;
    for (let i = 0; i < DR_VOICES; i++) {
      const s = this.sv[i]; if (!s.on) continue;
      if (s.rel) { s.env *= this.vRel; if (s.env < 1e-3) { s.on = false; continue; } }
      const j = Math.floor(s.pos), f = s.pos - j, D = B.d, b0 = s.base + j;
      const xm = j > 0 ? D[b0 - 1] : 0, x0 = D[b0], x1 = D[b0 + 1], x2 = D[b0 + 2];
      const c = (x1 - xm) * 0.5, w = c + (x0 - x1), a = w + (x0 - x1) + (x2 - x0) * 0.5, b = w + a;
      out += (((a * f - b) * f + c) * f + x0) * s.g * s.env;
      s.pos += s.step; if (s.pos >= s.n - 3) s.on = false;
    }
    return out;
  }
  noise() {
    let x = this.seed;
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    this.seed = x; return x / 2147483648 - 1;
  }
  trigger(inst, v) {
    if (this.bank && this.playHit(inst, v)) return;
    switch (inst) {
      case 0: this.kA = v; this.kP = 1; this.kC = v; this.kPh = 0; break;
      case 1: this.sT = v; this.sN = v; this.sPh1 = 0; this.sPh2 = 0; break;
      case 2: this.cOn = true; this.cCnt = 0; this.cV = v; this.cT = 0; break;
      case 3: this.hC = v; this.hO = 0; break;
      case 4: this.hO = v; break;
      case 5: this.tLA = v; this.tLP = 1; this.tLPh = 0; break;
      case 6: this.tHA = v; this.tHP = 1; this.tHPh = 0; break;
      case 7: this.cr = v; break;
    }
  }
  process() {
    let out = 0;
    if (this.kA > 1e-4) {
      this.kPh += (48 + 130 * this.kP) / this.fs; if (this.kPh >= 1) this.kPh -= 1;
      const k = Math.sin(TWO_PI * this.kPh) * this.kA + this.noise() * this.kC * 0.25;
      out += Math.tanh(1.5 * k) * 0.85;
      this.kA *= this.dkA; this.kP *= this.dkP; this.kC *= this.dkC;
    }
    if (this.sT > 1e-4 || this.sN > 1e-4) {
      this.sPh1 += 185 / this.fs; if (this.sPh1 >= 1) this.sPh1 -= 1;
      this.sPh2 += 330 / this.fs; if (this.sPh2 >= 1) this.sPh2 -= 1;
      const tone = (Math.sin(TWO_PI * this.sPh1) * 0.6 + Math.sin(TWO_PI * this.sPh2) * 0.4) * this.sT;
      const n = this.sLp.process(this.sHp.process(this.noise())) * this.sN;
      out += tone * 0.5 + n * 0.9;
      this.sT *= this.dsT; this.sN *= this.dsN;
    }
    if (this.cOn) {
      const t = this.cCnt;
      if (t === 0 || t === this.c1 || t === this.c2) this.cB = this.cV;
      if (t === this.c2) this.cT = this.cV * 0.8;
      const n = this.cLp.process(this.cHp.process(this.noise()));
      out += n * (this.cB + this.cT) * 1.6;
      this.cB *= this.dcB; this.cT *= this.dcT; this.cCnt = t + 1;
      if (t > this.c2 && this.cT < 1e-4) this.cOn = false;
    }
    if (this.hC > 1e-4 || this.hO > 1e-4 || this.cr > 1e-4) {
      let m = 0;
      for (let j = 0; j < 6; j++) { let ph = this.mPh[j] + this.mInc[j]; if (ph >= 1) ph -= 1; this.mPh[j] = ph; m += ph < 0.5 ? 1 : -1; }
      m /= 6;
      if (this.hC > 1e-4 || this.hO > 1e-4) {
        const h = this.hHp2.process(this.hHp1.process(0.6 * m + 0.4 * this.noise()));
        out += h * (this.hC + this.hO) * 1.5;
        this.hC *= this.dhC; this.hO *= this.dhO;
      }
      if (this.cr > 1e-4) {
        out += this.crHp.process(0.5 * m + 0.5 * this.noise()) * this.cr * 0.6;
        this.cr *= this.dcr;
      }
    }
    if (this.tLA > 1e-4) {
      this.tLPh += (92 + 40 * this.tLP) / this.fs; if (this.tLPh >= 1) this.tLPh -= 1;
      out += Math.sin(TWO_PI * this.tLPh) * this.tLA * 0.9;
      this.tLA *= this.dtA; this.tLP *= this.dtP;
    }
    if (this.tHA > 1e-4) {
      this.tHPh += (150 + 50 * this.tHP) / this.fs; if (this.tHPh >= 1) this.tHPh -= 1;
      out += Math.sin(TWO_PI * this.tHPh) * this.tHA * 0.8;
      this.tHA *= this.dtA; this.tHP *= this.dtP;
    }
    out *= 0.7;
    return this.bank ? out + this.sampled() : out;
  }
}

const ST_MAX_EV = 8192;   // key presses and releases in one take
// Swung position of 16th step k, in steps.  mode 0 = 16th swing, 1 = 8th swing (shuffle).
function swungStep(k, swing, mode) {
  if (swing <= 0) return k;
  const r = 0.5 + swing / 6;                    // 0.5 (straight) .. 0.6667 (triplet)
  const span = mode ? 4 : 2;
  const base = Math.floor(k / span) * span, u = (k - base) / span;
  const v = u < 0.5 ? u * 2 * r : r + (u - 0.5) * 2 * (1 - r);
  return base + v * span;
}

class Studio {
  constructor(fs) {
    this.fs = fs; this.maxLen = Math.floor(ST_MAX_SEC * fs);
    this.buf = new Array(ST_TRACKS).fill(null); this.len = new Array(ST_TRACKS).fill(0);
    this.undo = null; this.undoT = -1; this.undoA = 0; this.undoB = 0; this.undoLen = 0;
    this.state = 0; this.pos = 0; this.startPos = 0;
    this.ev = []; this.take = null;                             // keys played during a take: [sample, note (-1 = all off), velocity, sound]
    this.recT = -1; this.recStart = 0; this.recA = -1; this.recB = 0; this.recOldLen = 0;
    this.g = new Array(ST_TRACKS).fill(0); this.tg = new Array(ST_TRACKS).fill(0);
    this.drG = 0; this.drT = 0; this.sm = coef(0.02, fs);
    this.kit = new DrumKit(fs);
    this.pat = new Uint8Array(DR_PATS * DR_INST * DR_STEPS); this.arr = new Uint8Array(DR_MAXBARS); this.nArr = 0;
    this.nextStep = 0; this.nextT = 0; this.needSync = true;
    this.fadeN = Math.floor(0.004 * fs); this.dirty = 0;
    this.stepLen = 1; this.barLen = 1; this.spb = 16; this.L = 0; this.songEnd = 1; this.loop = false; this.aud = 0;
    this.swing = 0; this.swingMode = 0; this.mute = 0; this.solo = 0; this.arm = 0; this.drOn = true;
  }
  update(p, beatLen, bpb) {
    const stepLen = beatLen / 4;
    if (stepLen !== this.stepLen || bpb * 4 !== this.spb || p.swing !== this.swing || (p.swingMode | 0) !== this.swingMode || (p.drAud | 0) !== this.aud) this.needSync = true;
    if (this.aud === DR_JAM && this.stepLen > 1 && stepLen !== this.stepLen) this.pos = Math.floor(this.pos * stepLen / this.stepLen);   // keep the place in the beat
    this.stepLen = stepLen; this.spb = bpb * 4; this.barLen = beatLen * bpb;
    this.swing = p.swing; this.swingMode = p.swingMode | 0; this.aud = p.drAud | 0;
    this.L = Math.floor(clamp(p.stLat, 0, 500) * this.fs / 1000 + 0.5);
    this.songEnd = clamp(p.songBars | 0, 1, DR_MAXBARS) * this.barLen;
    this.loop = !!p.stLoop; this.mute = p.stMute | 0; this.solo = p.stSolo | 0; this.arm = clamp(p.stArm | 0, 0, ST_TRACKS - 1);
    this.drOn = !!p.drOn;
    const v = [p.stVol0, p.stVol1, p.stVol2, p.stVol3, p.stVol4, p.stVol5, p.stVol6, p.stVol7];
    this.vols = v;
    for (let t = 0; t < ST_TRACKS; t++) {
      const on = !((this.mute >> t) & 1) && (!this.solo || ((this.solo >> t) & 1));
      this.tg[t] = on ? v[t] / 32768 : 0;
    }
    this.drT = (this.drOn || this.aud) ? p.drVol : 0;
  }
  stepTime(k) { return swungStep(k, this.swing, this.swingMode) * this.stepLen; }
  jamming() { return this.aud === DR_JAM && this.state === 1; }
  jamRestart() { if (this.jamming()) { this.pos = 0; this.needSync = true; } }
  jamSnap() {   // the looper is at its start: put the beat on the nearest bar line
    if (!this.jamming()) return;
    const p = Math.floor(Math.round(this.pos / this.barLen) * this.barLen + 0.5);
    if (Math.abs(p - this.pos) > this.stepLen * 0.5) this.needSync = true;
    this.pos = p;
  }
  sync(pos) {
    let k = pos <= 0 ? 0 : Math.floor(pos / this.stepLen);
    while (k > 0 && this.stepTime(k - 1) >= pos) k--;
    while (this.stepTime(k) < pos) k++;
    this.nextStep = k; this.nextT = this.stepTime(k); this.needSync = false;
  }
  setDrums(pat, arr, n) {
    this.pat.set(pat.subarray(0, this.pat.length));
    this.nArr = Math.min(n, DR_MAXBARS); this.arr.fill(255); this.arr.set(arr.subarray(0, this.nArr));
  }
  hasTrack(t) { return !!this.buf[t]; }
  logNote(n, vel, sound) { if (this.state === 2 && this.ev.length < ST_MAX_EV) this.ev.push([this.pos - this.L, n, vel, sound]); }
  alloc(t) {   // C++: done on the UI thread before the record command is queued
    if (!this.buf[t]) this.buf[t] = new Int16Array(this.maxLen);
    if (!this.undo) this.undo = new Int16Array(this.maxLen);
  }
  command(c, arg) {
    const s = this.state;
    if (c === 'play') {
      if (s === 0) { this.startPos = this.pos; this.state = 1; this.needSync = true; }
    } else if (c === 'stop') {
      if (s === 2) this.finishTake();
      if (s !== 0) { this.state = 0; this.pos = this.startPos; } else { this.pos = 0; this.startPos = 0; }
      this.needSync = true;
    } else if (c === 'rec') {
      if (s === 2) { this.finishTake(); this.state = 1; return; }
      const t = this.arm;
      if (!this.buf[t] || !this.undo) return;
      this.ev = []; this.recT = t; this.recA = -1; this.recB = 0; this.recOldLen = this.len[t];
      if (this.undoT === t || this.undoT >= 0) this.undoT = -1;   // the undo buffer gets reused
      if (s === 0) {
        this.startPos = this.pos; this.recStart = this.pos;
        this.pos = this.pos - Math.floor(this.barLen + 0.5);      // one bar count-in
        this.needSync = true;
      } else this.recStart = this.pos;
      this.state = 2;
    } else if (c === 'seek') {
      if (s !== 2) { this.pos = Math.max(0, arg | 0); if (s === 0) this.startPos = this.pos; this.needSync = true; }
    } else if (c === 'clear') {
      if (!(s === 2 && this.recT === arg)) { this.len[arg] = 0; this.buf[arg] = null; if (this.undoT === arg) this.undoT = -1; }
    } else if (c === 'undo') {   // C++: done on the UI thread while stopped
      if (s === 0 && this.undoT >= 0 && this.buf[this.undoT]) {
        this.buf[this.undoT].set(this.undo.subarray(this.undoA, this.undoB), this.undoA);
        this.len[this.undoT] = this.undoLen; this.dirty |= 1 << this.undoT; this.undoT = -1;
      }
    }
  }
  finishTake() {
    const t = this.recT;
    if (t >= 0 && this.recA >= 0) {
      const B = this.buf[t], U = this.undo, f = Math.min(this.fadeN, this.recB - this.recA);
      for (let i = 0; i < f; i++) {   // crossfade back into what was there at the punch-out
        const idx = this.recB - f + i, gm = (i + 1) / f;
        B[idx] = q16(B[idx] / 32768 * (1 - gm) + U[idx] / 32768 * gm);
      }
      this.undoT = t; this.undoA = this.recA; this.undoB = this.recB; this.undoLen = this.recOldLen;
      this.take = { t, a: this.recA, b: this.recB, ev: this.ev };
      if (this.recB > this.len[t]) this.len[t] = this.recB;
      this.dirty |= 1 << t;
    }
    this.recT = -1; this.recA = -1;
  }
  tick(x) {
    let out = 0;
    const st = this.state;
    if (st !== 0) {
      let pos = this.pos;
      if (this.aud) {
        if (pos >= this.barLen * (this.aud === DR_JAM ? 4 : 1)) { pos = 0; this.needSync = true; }
      } else if (st === 1 && pos >= this.songEnd) {
        if (this.loop) { pos = 0; this.needSync = true; } else { this.state = 0; pos = this.startPos; this.needSync = true; }
      }
      if (this.state !== 0) {
        if (this.needSync) this.sync(pos);
        if (pos >= 0 && (this.drOn || this.aud)) {
          while (pos >= this.nextT) {
            const k = this.nextStep, bar = Math.floor(k / this.spb), col = (k - bar * this.spb) % DR_STEPS;
            const pi = this.aud === DR_JAM ? JAM_ARR[bar & 3] : this.aud ? this.aud - 1 : (bar < this.nArr ? this.arr[bar] : 0);
            if (pi < DR_PATS) {
              const o = pi * DR_INST * DR_STEPS + col;
              for (let inst = 0; inst < DR_INST; inst++) { const v = this.pat[o + inst * DR_STEPS]; if (v) this.kit.trigger(inst, v === 2 ? 1 : 0.7); }
            }
            this.nextStep = k + 1; this.nextT = this.stepTime(k + 1);
          }
        }
        if (pos >= 0 && !this.aud) {
          for (let t = 0; t < ST_TRACKS; t++) {
            const tgt = (st === 2 && t === this.recT && pos >= this.recStart) ? 0 : this.tg[t];
            const g = this.g[t] += (tgt - this.g[t]) * this.sm;
            const B = this.buf[t];
            if (B && pos < this.len[t] && g > 1e-9) out += B[pos] * g;
          }
        }
        if (st === 2) {
          const w = pos - this.L;
          if (w >= this.recStart) {
            if (w >= this.maxLen) { this.finishTake(); this.state = 1; }
            else {
              const B = this.buf[this.recT], old = B[w];
              if (this.recA < 0) this.recA = w;
              this.undo[w] = old;
              const i = w - this.recA;
              const v = i < this.fadeN ? old / 32768 * (1 - i / this.fadeN) + x * (i / this.fadeN) : x;
              B[w] = q16(v); this.recB = w + 1;
            }
          }
        }
        this.pos = pos + 1;
      } else this.pos = pos;
    }
    this.drG += (this.drT - this.drG) * this.sm;
    out += this.kit.process() * this.drG;
    return out;
  }
  peaks(t, from) {
    const B = this.buf[t], n = Math.ceil(this.len[t] / PEAK_BLOCK);
    let s = '';
    for (let b = Math.max(0, from); b < n; b++) {
      let m = 0; const e = Math.min(this.len[t], (b + 1) * PEAK_BLOCK);
      for (let i = b * PEAK_BLOCK; i < e; i++) { const a = B[i] < 0 ? -B[i] : B[i]; if (a > m) m = a; }
      s += PEAK_ALPH[Math.min(63, Math.floor(Math.sqrt(m / 32768) * 64))];
    }
    return s;
  }
  // Play noted-down keys again onto a track.  regions: [{ a, b, vol, ev: [[sample, note, velocity, sound], ...] }]; one undo step for all
  // keep: part of the take just recorded, so Undo takes back both together
  playKeys(t, regions, inst, keep = false) {
    const B = this.buf[t]; if (!B || this.state === 2 || !regions.length) return false;
    if (!this.undo) this.undo = new Int16Array(this.maxLen);
    let A = this.maxLen, Z = 0;
    for (const r of regions) { A = Math.min(A, Math.max(0, r.a)); Z = Math.max(Z, Math.min(this.maxLen, r.b)); }
    if (Z <= A) return false;
    let oldLen = this.len[t], len = oldLen;
    if (keep && this.undoT === t) {
      const a = this.undoA, b = this.undoB; oldLen = this.undoLen;
      if (A < a) this.undo.set(B.subarray(A, a), A); else A = a;
      if (Z > b) this.undo.set(B.subarray(b, Z), b); else Z = b;
    } else this.undo.set(B.subarray(A, Z), A);
    for (const r of regions) {
      const kb = new Sampler(this.fs), a = Math.max(0, r.a), b = Math.min(this.maxLen, r.b), f = Math.min(this.fadeN, (b - a) >> 1);
      kb.inst = inst; let k = 0;
      for (let i = r.ev.length ? Math.min(a, r.ev[0][0]) : a; i < b; i++) {
        while (k < r.ev.length && r.ev[k][0] <= i) { const e = r.ev[k++]; kb.setSound(e[3]); if (e[1] < 0) kb.allOff(); else kb.note(e[1], e[2]); }
        const y = kb.process() * r.vol; if (i < a) continue;
        const g = Math.min(1, (i - a) / f, (b - i) / f), o = this.undo[i] / 32768;
        B[i] = q16(g < 1 ? o * (1 - g) + y * g : y);
      }
    }
    if (Z > len) this.len[t] = Z;
    this.undoT = t; this.undoA = A; this.undoB = Z; this.undoLen = oldLen; this.dirty |= 1 << t;
    return true;
  }
  // offline mixdown: a second studio shares the tracks and drum data and plays the song once
  // only: one track alone (0..7) or the drums alone (8), at the level it has in the mix
  render(only = -1) {
    const r = new Studio(this.fs);
    r.kit.bank = this.kit.bank;
    r.buf = this.buf; r.len = this.len.slice(); r.pat = this.pat; r.arr = this.arr; r.nArr = this.nArr;
    for (const k of ['stepLen', 'barLen', 'spb', 'songEnd', 'swing', 'swingMode', 'drOn', 'mute', 'solo', 'drT']) r[k] = this[k];
    r.tg = this.tg.slice(); r.g = this.tg.slice(); if (only >= 0) { r.mute = 0; r.solo = 0; for (let t = 0; t < ST_TRACKS; t++) r.tg[t] = r.g[t] = t === only ? this.vols[t] / 32768 : 0; r.drOn = only === ST_TRACKS && this.drOn; r.drT = r.drOn ? this.drT : 0; }
    r.drG = r.drT; r.aud = 0; r.loop = false; r.L = 0;
    r.state = 1; r.pos = 0; r.startPos = 0; r.needSync = true;
    const n = Math.floor(this.songEnd) + Math.floor(2 * this.fs), out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let y = r.tick(0); const ay = Math.abs(y);
      if (ay > 0.8 && only < 0) y = Math.sign(y) * (0.8 + 0.2 * Math.tanh((ay - 0.8) / 0.2));
      out[i] = y;
    }
    return out;
  }
  load(tracks, sr) {
    for (let t = 0; t < ST_TRACKS; t++) {
      const src = tracks[t];
      if (!src || !src.length) { this.buf[t] = null; this.len[t] = 0; continue; }
      const B = new Int16Array(this.maxLen);
      if (sr === this.fs) { const n = Math.min(src.length, this.maxLen); B.set(src.subarray(0, n)); this.len[t] = n; }
      else {
        const ratio = sr / this.fs, n = Math.min(this.maxLen, Math.floor((src.length - 1) / ratio));
        for (let i = 0; i < n; i++) { const x = i * ratio, j = Math.floor(x), f = x - j; B[i] = Math.floor(src[j] * (1 - f) + src[j + 1] * f + 0.5); }
        this.len[t] = n;
      }
      this.buf[t] = B;
    }
    this.undoT = -1; this.pos = 0; this.startPos = 0; this.needSync = true; this.dirty = 0;
  }
}

// ---------------------------------------------------------------- Keyboard synth (6 sounds, 10 voices)
// C++: synth.hpp mirrors this class line for line.
const KB_VOICES = 10, KB_SOUNDS = ['Piano', 'Organ', 'Electric piano', 'Synth', 'Bass', 'Strings'];
const KB_GAIN = [0.19, 0.1, 0.2, 0.12, 0.26, 0.09];
const ORG_R = [0.5, 1, 1.5, 2, 3, 4], ORG_A = [0.55, 1, 0.45, 0.5, 0.3, 0.2];
function blepSaw(ph, dt) {
  let y = 2 * ph - 1;
  if (ph < dt) { const t = ph / dt; y -= t + t - t * t - 1; }
  else if (ph > 1 - dt) { const t = (ph - 1) / dt; y -= t * t + t + t + 1; }
  return y;
}
class Synth {
  constructor(fs) {
    this.fs = fs; this.sound = 0; this.age = 0; this.lfo = 0;
    this.v = [];
    for (let i = 0; i < KB_VOICES; i++) this.v.push({ on: false, note: 0, f: 0, vel: 0, stage: 0, env: 0, age: 0, ph: [0, 0, 0, 0, 0, 0], pe: [0, 0, 0], pd: [0, 0, 0], ic1: 0, ic2: 0, ex: 0 });
    this.setSound(0);
  }
  setSound(s) {
    s = clamp(s | 0, 0, KB_SOUNDS.length - 1);
    if (s === this.sound && this.atkInc) return;
    this.sound = s;
    for (const v of this.v) v.on = false;
    const fs = this.fs, d = (t) => Math.exp(-1 / (t * fs));
    const A = [0.002, 0.005, 0.002, 0.008, 0.003, 0.35][s], S = [1, 1, 1, 0.75, 0.55, 1][s];
    const D = [1, 1, 1, 0.4, 0.6, 1][s], R = [0.12, 0.04, 0.15, 0.3, 0.07, 0.5][s];
    this.atkInc = 1 / (A * fs); this.sus = S; this.decC = d(D); this.relC = d(R);
  }
  note(n, vel) {
    if (vel > 0) this.noteOn(n, vel / 127); else this.noteOff(n);
  }
  noteOn(n, vel) {
    let v = this.v.find((x) => x.on && x.note === n);
    if (!v) v = this.v.find((x) => !x.on);
    if (!v) { v = this.v[0]; for (const x of this.v) if (x.age < v.age) v = x; }
    const fresh = !v.on || v.note !== n;
    const f = 440 * Math.pow(2, (n - 69) / 12), fs = this.fs, d = (t) => Math.exp(-1 / (t * fs));
    v.on = true; v.note = n; v.f = f; v.vel = vel; v.stage = 1; v.age = ++this.age;
    if (fresh) { v.env = 0; v.ph = [0, 0, 0, 0, 0, 0]; v.ic1 = 0; v.ic2 = 0; }
    const s = this.sound, low = Math.pow(261.6 / f, 0.5);
    if (s === 0) { const tau = clamp(2.6 * low, 0.35, 7); v.pd = [d(tau), d(tau / 2.2), d(tau / 4)]; v.pe = [1, 1, 1]; }
    else if (s === 1) { v.pd = [d(0.25), 0, 0]; v.pe = [1, 0, 0]; }
    else if (s === 2) { v.pd = [d(0.5), d(0.06), d(clamp(2.2 * Math.pow(261.6 / f, 0.4), 0.4, 5))]; v.pe = [1, 1, 1]; }
    else if (s === 3) { v.pd = [d(0.4), 0, 0]; v.pe = [1, 0, 0]; }
    else if (s === 4) { v.pd = [d(0.15), 0, 0]; v.pe = [1, 0, 0]; }
    else { v.pd = [0, 0, 0]; v.pe = [0, 0, 0]; }
  }
  noteOff(n) { for (const v of this.v) if (v.on && v.note === n && v.stage < 3) v.stage = 3; }
  allOff() { for (const v of this.v) if (v.on) v.stage = 3; }
  svf(v, x, fc, q) {
    const g = Math.tan(Math.PI * Math.min(fc, this.fs * 0.42) / this.fs), k = 1 / q;
    const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
    const v3 = x - v.ic2, v1 = a1 * v.ic1 + a2 * v3, v2 = v.ic2 + a2 * v.ic1 + a3 * v3;
    v.ic1 = 2 * v1 - v.ic1; v.ic2 = 2 * v2 - v.ic2;
    return v2;
  }
  process() {
    const fs = this.fs, s = this.sound;
    this.lfo += 5.8 / fs; if (this.lfo >= 1) this.lfo -= 1;
    const lfoS = Math.sin(TWO_PI * this.lfo);
    let out = 0;
    for (let i = 0; i < KB_VOICES; i++) {
      const v = this.v[i];
      if (!v.on) continue;
      if (v.stage === 1) { v.env += this.atkInc; if (v.env >= 1) { v.env = 1; v.stage = 2; } }
      else if (v.stage === 2) v.env = this.sus + (v.env - this.sus) * this.decC;
      else { v.env *= this.relC; if (v.env < 1e-4) { v.on = false; continue; } }
      const f = v.f, ph = v.ph, pe = v.pe;
      let y = 0;
      if (s === 0) {          // piano: slightly stretched partials, the high ones die first
        for (let k = 0; k < 6; k++) {
          const n = k + 1;
          ph[k] += f * n * Math.sqrt(1 + 0.0004 * n * n) / fs; if (ph[k] >= 1) ph[k] -= 1;
          const a = (k === 0 ? 1 : (0.35 + 0.65 * v.vel) / Math.pow(n, 1.4)) * pe[k < 2 ? 0 : k < 4 ? 1 : 2];
          y += Math.sin(TWO_PI * ph[k]) * a;
        }
        pe[0] *= v.pd[0]; pe[1] *= v.pd[1]; pe[2] *= v.pd[2];
        y *= 0.5 + 0.5 * v.vel;
      } else if (s === 1) {   // organ: drawbars + percussion + tremolo
        for (let k = 0; k < 6; k++) { ph[k] += f * ORG_R[k] / fs; if (ph[k] >= 1) ph[k] -= 1; y += Math.sin(TWO_PI * ph[k]) * (ORG_A[k] + (k === 4 ? 0.6 * pe[0] : 0)); }
        pe[0] *= v.pd[0];
        y *= 1 + 0.12 * lfoS;
      } else if (s === 2) {   // electric piano: FM with a bell-like tine
        ph[0] += f / fs; if (ph[0] >= 1) ph[0] -= 1;
        const idx = (0.4 + 2.2 * v.vel) * pe[0];
        y = Math.sin(TWO_PI * ph[0] + idx * Math.sin(TWO_PI * ph[0]));
        if (f * 14 < fs * 0.4) { ph[1] += f * 14 / fs; if (ph[1] >= 1) ph[1] -= 1; y += 0.12 * v.vel * pe[1] * Math.sin(TWO_PI * ph[1]); }
        y *= pe[2] * (0.4 + 0.6 * v.vel);
        pe[0] *= v.pd[0]; pe[1] *= v.pd[1]; pe[2] *= v.pd[2];
      } else if (s === 3) {   // synth: two detuned saws through a filter sweep
        const f1 = f * 1.004, f2 = f * 0.996;
        ph[0] += f1 / fs; if (ph[0] >= 1) ph[0] -= 1; ph[1] += f2 / fs; if (ph[1] >= 1) ph[1] -= 1;
        const x = blepSaw(ph[0], f1 / fs) + blepSaw(ph[1], f2 / fs);
        y = this.svf(v, x, 200 + f * (1.5 + 10 * v.vel * (0.25 + 0.75 * pe[0])), 1.6);
        pe[0] *= v.pd[0];
      } else if (s === 4) {   // bass: saw + sub square, plucky filter
        ph[0] += f / fs; if (ph[0] >= 1) ph[0] -= 1; ph[1] += f * 0.5 / fs; if (ph[1] >= 1) ph[1] -= 1;
        let p2 = ph[1] + 0.5; if (p2 >= 1) p2 -= 1;
        const sq = blepSaw(ph[1], f * 0.5 / fs) - blepSaw(p2, f * 0.5 / fs);
        y = this.svf(v, blepSaw(ph[0], f / fs) + 0.5 * sq, 60 + f * (1 + 7 * v.vel * pe[0]), 1.2);
        pe[0] *= v.pd[0];
      } else {                // strings: three detuned saws, slow attack, vibrato
        const vib = 1 + 0.003 * lfoS;
        const fr = [f * 0.994 * vib, f * vib, f * 1.006 * vib];
        let x = 0;
        for (let k = 0; k < 3; k++) { ph[k] += fr[k] / fs; if (ph[k] >= 1) ph[k] -= 1; x += blepSaw(ph[k], fr[k] / fs); }
        y = this.svf(v, x, Math.min(f * 5 + 300, 7000), 0.8);
      }
      out += y * v.env;
    }
    return out * KB_GAIN[s];
  }
}

// ---------------------------------------------------------------- Keyboard sampler: recorded instrument notes 
// A recording every few keys, pitched to the keys in between, at up to three playing strengths (v = the hardest
// velocity it covers) and sometimes with alternating takes; held instruments loop seamlessly.
// Falls back to the synth while an instrument is still loading.  C++: sampler.hpp mirrors this class.
const SMP_VOICES = 16, SMP_REL = [0.3, 0.06, 0.35, 0.15, 0.12, 0.45], SMP_GAIN = 0.75, SMP_TRIM = [1.1, 0.26, 0.9, 0.85, 1.4, 1.05],
  SMP_VCURVE = [1.4, 0.3, 1.4, 1.4, 1.2, 1.2];
class Sampler {
  constructor(fs) {
    this.fs = fs; this.sound = 0; this.age = 0;
    this.inst = [null, null, null, null, null, null];
    this.synth = new Synth(fs); this.rr = 0;
    this.v = [];
    for (let i = 0; i < SMP_VOICES; i++) this.v.push({ on: false, note: 0, stage: 0, env: 0, age: 0, d: null, sc: 1, base: 0, n: 0, ls: 0, le: 0, pos: 0, step: 1, g: 0, lpA: 1, lp: 0, relC: 0 });
    this.atkInc = 1 / (0.002 * fs);
  }
  load(i, data, sr, notes) { if (i >= 0 && i < 6) this.inst[i] = { d: data, sc: data instanceof Int16Array ? 1 / 32768 : 1, sr, notes, multi: notes.some((n) => (n.v || 127) < 127) }; }
  setSound(s) {
    s = clamp(s | 0, 0, 5);
    if (s === this.sound) return;
    this.sound = s; for (const v of this.v) v.on = false;
    this.synth.setSound(s);
  }
  note(n, vel) {
    if (vel <= 0) { this.noteOff(n); return; }
    const I = this.inst[this.sound];
    if (!I) { this.synth.note(n, vel); return; }
    let best = I.notes[0], takes = 0;
    for (const s of I.notes) if (Math.abs(s.m - n) < Math.abs(best.m - n)) best = s;
    const m = best.m;   // notes are sorted by key, then strength: the softest layer that still covers this velocity
    for (const s of I.notes) if (s.m === m) { best = s; if ((s.v || 127) >= vel) break; }
    for (const s of I.notes) if (s.m === m && s.v === best.v) takes++;
    if (takes > 1) { let k = this.rr++ % takes; for (const s of I.notes) if (s.m === m && s.v === best.v && k-- === 0) { best = s; break; } }
    let v = this.v.find((x) => x.on && x.note === n);
    if (!v) v = this.v.find((x) => !x.on);
    if (!v) { v = this.v[0]; for (const x of this.v) if (x.age < v.age) v = x; }
    const vv = vel / 127, fc = I.multi || this.sound === 1 ? 9000 + 12000 * vv : 1500 + 18000 * vv * vv;   // real layers bring their own brightness
    v.on = true; v.note = n; v.stage = 1; v.env = 0; v.age = ++this.age;
    v.d = I.d; v.sc = I.sc; v.base = best.s; v.n = best.n; v.ls = best.ls; v.le = best.le;
    v.pos = 0; v.step = Math.pow(2, (n - best.m) / 12) * I.sr / this.fs;
    v.g = Math.pow(vv, SMP_VCURVE[this.sound]) * SMP_GAIN * SMP_TRIM[this.sound]; v.lpA = Math.min(1, 1 - Math.exp(-TWO_PI * fc / this.fs)); v.lp = 0;
    v.relC = Math.exp(-1 / (SMP_REL[this.sound] * this.fs));
  }
  noteOff(n) { for (const v of this.v) if (v.on && v.note === n && v.stage < 3) v.stage = 3; this.synth.noteOff(n); }
  allOff() { for (const v of this.v) if (v.on) v.stage = 3; this.synth.allOff(); }
  at(v, j) {
    if (v.le > 0 && j >= v.le) j -= v.le - v.ls;
    if (j < 0) j = 0; else if (j > v.n - 1) j = v.n - 1;
    return v.d[v.base + j];
  }
  process() {
    let out = 0;
    for (let i = 0; i < SMP_VOICES; i++) {
      const v = this.v[i];
      if (!v.on) continue;
      if (v.stage === 1) { v.env += this.atkInc; if (v.env >= 1) { v.env = 1; v.stage = 2; } }
      else if (v.stage === 3) { v.env *= v.relC; if (v.env < 1e-4) { v.on = false; continue; } }
      const j = Math.floor(v.pos), f = v.pos - j;
      const xm1 = this.at(v, j - 1), x0 = this.at(v, j), x1 = this.at(v, j + 1), x2 = this.at(v, j + 2);
      const c = (x1 - xm1) * 0.5, w = c + (x0 - x1), a = w + (x0 - x1) + (x2 - x0) * 0.5, b = w + a;
      const y = (((a * f - b) * f + c) * f + x0) * v.sc;
      v.lp += (y - v.lp) * v.lpA;
      out += v.lp * v.env * v.g;
      v.pos += v.step;
      if (v.le > 0) { if (v.pos >= v.le) v.pos -= v.le - v.ls; }
      else if (v.pos >= v.n - 2) v.on = false;
    }
    return out + this.synth.process();
  }
}

// ---------------------------------------------------------------- Octave pedal: polyphonic octave down / up
// The signal is split into 80 narrow complex bands at ~8 kHz; halving or doubling each band's phase moves
// every string's note an octave separately, so chords stay in tune.  C++: octaver.hpp mirrors this class.
const OC_N = 80, OC_DN = 0.2, OC_UP = 0.3;
class Octaver {
  constructor(fs) {
    this.D = Math.max(1, Math.floor(fs / 8000 + 0.5)); this.cnt = 0;
    const lo = fs / this.D, lp = (f, q) => { const b = new Biquad(); b.set('lowpass', fs, f, q); return b; };
    this.a1 = lp(2600, 0.541); this.a2 = lp(2600, 1.307);
    this.d1 = lp(3400, 0.541); this.d2 = lp(3400, 1.307); this.u1 = lp(3400, 0.541); this.u2 = lp(3400, 1.307);
    for (const k of ['cr', 'ci', 'g', 're', 'im', 's']) this[k] = new Float64Array(OC_N);
    const fn = (n) => 480 * Math.pow(2, 0.027 * n) - 420;
    for (let n = 0; n < OC_N; n++) {
      const r = Math.exp(-Math.PI * (fn(n + 1) - fn(n - 1)) * 0.5 * 1.35 / lo), w = TWO_PI * fn(n) / lo;
      this.cr[n] = r * Math.cos(w); this.ci[n] = r * Math.sin(w); this.g[n] = (1 - r) * 2; this.s[n] = 1;
    }
    this.dn0 = 0; this.dn1 = 0; this.up0 = 0; this.up1 = 0; this.down = 0; this.up = 0;
  }
  reset() { this.re.fill(0); this.im.fill(0); this.s.fill(1); this.dn0 = this.dn1 = this.up0 = this.up1 = 0; this.cnt = 0; }
  process(x) {
    const v = this.a2.process(this.a1.process(x));
    if (++this.cnt >= this.D) {
      this.cnt = 0;
      const { cr, ci, g, re, im, s } = this;
      let sd = 0, su = 0;
      for (let n = 0; n < OC_N; n++) {
        const pr = re[n], pi = im[n];
        const yr = cr[n] * pr - ci[n] * pi + g[n] * v, yi = cr[n] * pi + ci[n] * pr;
        if (yr < 0 && (yi < 0) !== (pi < 0)) s[n] = -s[n];   // crossed the branch cut: keep the half angle continuous
        re[n] = yr; im[n] = yi;
        const a = Math.sqrt(yr * yr + yi * yi) + 1e-12;
        sd += s[n] * Math.sqrt(a * (a + yr) * 0.5);
        su += (yr * yr - yi * yi) / a;
      }
      this.dn0 = this.dn1; this.dn1 = sd * OC_DN; this.up0 = this.up1; this.up1 = su * OC_UP;
    }
    const t = this.cnt / this.D;
    this.down = this.d2.process(this.d1.process(this.dn0 + (this.dn1 - this.dn0) * t));
    this.up = this.u2.process(this.u1.process(this.up0 + (this.up1 - this.up0) * t));
  }
}

// ---------------------------------------------------------------- Engine core (no Web Audio dependency)
class GuitarEngineCore {
  constructor(fs, post = () => {}) {
    this.fs = fs; this.post = post;
    this.p = { ...DEFAULTS };

    // smoothed gains
    this.sIn = 1; this.sPre = 1; this.sStage2 = 1; this.sAmpVol = 1; this.sMaster = 1; this.sLoopLvl = 1;
    this.smooth = coef(0.02, fs);
    // bypass crossfades (0 = bypassed, 1 = on)
    this.w = { gate: 1, drive: 0, amp: 1, cab: 1, chorus: 0, delay: 0, reverb: 1, monitor: 1, wah: 0, flanger: 0, pc: 0, sw: 0, oc: 0 };
    this.wCoef = coef(0.015, fs);

    // gate
    this.gEnv = 0; this.gGain = 1; this.gOpen = false;
    this.gRel = coef(0.08, fs); this.gEnvRel = coef(0.05, fs); this.gAtk = coef(0.001, fs);

    // wah (state-variable band-pass, Simper/Zavalishin TPT form)
    this.swEf = 0; this.swEs = 0; this.swG = 1; this.swHold = 0; this.swTh = 0.003; this.swInc = 0.0001;
    this.swFRel = Math.exp(-1 / (0.01 * fs)); this.swSC = 1 - Math.exp(-1 / (0.1 * fs)); this.swHoldN = Math.floor(0.04 * fs);
    this.wahIc1 = 0; this.wahIc2 = 0; this.wahEnv = 0; this.wahPhase = 0; this.wahU = 0.5;
    this.wahAtk = coef(0.004, fs); this.wahRel = coef(0.15, fs); this.wahSm = coef(0.008, fs);

    // vocal pitch correction
    this.pc = new PitchCorrector(fs);
    this.oc = new Octaver(fs); this.ocLp = new Biquad(); this.ocWas = false; this.sOcS = 0; this.sOcU = 0; this.sOcD = 1;

    // flanger
    this.flLine = new DelayLine(Math.ceil(0.012 * fs)); this.flPhase = 0;

    // drive pedal
    this.drHp = new Biquad(); this.drMid = new Biquad(); this.drLp = new Biquad(); this.drStage = new TubeStage(0.05);

    // amp
    this.ampHp = new Biquad(); this.ampStage1 = new TubeStage(0.2); this.ampInter = new Biquad();
    this.ampInterHp = new Biquad(); this.ampStage2 = new TubeStage(0.1);
    this.toneB = new Biquad(); this.toneM = new Biquad(); this.toneT = new Biquad(); this.toneP = new Biquad();

    // cab
    this.cab = [new Biquad(), new Biquad(), new Biquad(), new Biquad(), new Biquad(), new Biquad(), new Biquad()];

    // chorus
    this.chLine = new DelayLine(Math.ceil(0.03 * fs)); this.chPhase = 0;

    // delay
    this.dlLine = new DelayLine(Math.ceil(2.1 * fs)); this.dlLp = new Biquad(); this.dlHp = new Biquad();
    this.dlCur = 0.38 * fs; this.dlGlide = coef(0.12, fs);

    // reverb
    this.rev = new Reverb(fs); this.revHp = new Biquad();

    // metronome
    this.mSample = 0; this.mLastBeat = -1; this.clickEnv = 0; this.clickPhase = 0; this.clickInc = 0;
    this.clickDecay = Math.exp(-1 / (0.025 * fs)); this.beat = 0;

    // looper
    this.maxLoop = Math.floor(60 * fs);           // 60 s first-take buffer.  C++: preallocate everything.
    this.recBuf = new Float32Array(this.maxLoop);
    this.loopClear();

    // studio
    this.st = new Studio(fs);
    this.kb = new Sampler(fs); this.sKb = 0.8; this.sHush = 0;

    // recorder
    this.recOn = false; this.recChunk = new Float32Array(4096); this.recFill = 0;

    // meters
    this.inPeak = 0; this.outPeak = 0; this.meterCount = 0; this.meterEvery = Math.floor(fs / 25);

    this.updateParams({});
  }

  // ---------------------------------------------------------- parameters
  updateParams(changes) {
    Object.assign(this.p, changes);
    const p = this.p, fs = this.fs;
    const m = AMP_MODELS[(p.ampModel | 0) === 3 ? 1 : clamp(p.ampModel | 0, 0, 2)];

    this.tIn = dbToLin(p.inputGain);
    this.gThr = dbToLin(p.gateThresh);

    // drive pedal: tight low end, mid hump, gain 0..40 dB, tone LPF 800 Hz..8 kHz
    this.drHp.set('highpass', fs, 180, 0.7);
    this.drMid.set('peaking', fs, 720, 0.8, 6);
    this.drLp.set('lowpass', fs, 800 * Math.pow(10, p.driveTone), 0.7);
    this.drGain = dbToLin(6 + 34 * p.drive);
    this.drLevel = dbToLin(-24 + 30 * p.driveLevel);

    // amp
    this.ampStage1.setBias(m.bias1); this.ampStage2.setBias(m.bias2);
    this.ampHp.set('highpass', fs, m.name === 'Lead' ? 120 : 80, 0.7);
    this.ampInter.set('lowpass', fs, 6500, 0.7);
    this.ampInterHp.set('highpass', fs, 60, 0.7);
    this.tPre = dbToLin(m.preMax * p.ampGain);
    this.tStage2 = dbToLin(m.stage2);
    this.mix2 = m.mix2;
    this.toneB.set('lowshelf', fs, 110, 0.7071, p.bass);
    this.toneM.set('peaking', fs, 750, 0.7, p.mid);
    this.toneT.set('highshelf', fs, 2800, 0.7071, p.treble);
    this.toneP.set('highshelf', fs, 5500, 0.7071, p.presence);
    this.tAmpVol = dbToLin(-38 + 32 * p.ampVolume);

    // cab sims (filter approximations of speaker + mic response)
    const c = this.cab;
    if ((p.cabType | 0) === 0) { // 1x12 open-back combo
      c[0].set('highpass', fs, 75, 0.7);   c[1].set('highpass', fs, 75, 0.9);
      c[2].set('peaking', fs, 130, 1.4, 3); c[3].set('peaking', fs, 500, 1.0, -2);
      c[4].set('peaking', fs, 2200, 1.2, 3); c[5].set('lowpass', fs, 5800, 0.8); c[6].set('lowpass', fs, 6500, 0.6);
    } else { // 4x12 closed back
      c[0].set('highpass', fs, 70, 0.7);   c[1].set('highpass', fs, 85, 1.1);
      c[2].set('peaking', fs, 110, 1.6, 5); c[3].set('peaking', fs, 400, 1.0, -3);
      c[4].set('peaking', fs, 2600, 1.4, 4); c[5].set('lowpass', fs, 4600, 0.9); c[6].set('lowpass', fs, 5200, 0.6);
    }

    this.ocLp.set('lowpass', this.fs, 180 * Math.pow(22, clamp(p.ocTone, 0, 1)), 0.7);
    this.pc.set(p.pcKey, p.pcScale, p.pcSpeed);
    // wah: LFO 0.1..6 Hz, resonance Q 1.5..9.5, auto-wah sensitivity
    this.swTh = Math.pow(10, (-20 - 40 * clamp(p.swSens, 0, 1)) / 20);
    this.swInc = 1 / ((0.05 + 1.95 * p.swRise * p.swRise) * this.fs);
    this.wahInc = TWO_PI * (0.1 + 5.9 * p.wahRate * p.wahRate) / fs;
    this.wahK = 1 / (1.5 + 8 * p.wahQ);
    this.wahSensMul = 2 + 40 * p.wahSens * p.wahSens;

    // flanger: LFO 0.05..5 Hz, regeneration up to 0.9
    this.flInc = TWO_PI * (0.05 + 4.95 * p.flRate * p.flRate) / fs;
    this.flFb = 0.9 * p.flRegen;

    // chorus
    this.chInc = TWO_PI * (0.1 + 4.9 * p.chorusRate * p.chorusRate) / fs;

    // delay
    const beatSec = 60 / clamp(p.bpm, 30, 300);
    const dSec = p.delaySync > 0 ? beatSec * p.delaySync : p.delayTime / 1000;
    this.dlTarget = clamp(dSec, 0.01, 2.0) * fs;
    this.dlLp.set('lowpass', fs, 1200 * Math.pow(10, p.delayTone), 0.6);
    this.dlHp.set('highpass', fs, 120, 0.6);

    // reverb
    this.rev.set(p.reverbSize, p.reverbDamp);
    this.revHp.set('highpass', fs, 200, 0.6);

    this.tMaster = dbToLin(p.master);
    this.beatLen = fs * beatSec;
    if (this.kb) this.kb.setSound(p.kbSound);
    if (this.st) this.st.update(p, this.beatLen, clamp(p.beatsPerBar | 0, 1, 12));
  }

  // ---------------------------------------------------------- messages from UI
  handle(msg) {
    switch (msg.type) {
      case 'params': this.updateParams(msg.params); break;
      case 'loop': this.loopCommand(msg.cmd); break;
      case 'record': this.setRecording(!!msg.on); break;
      case 'exportLoop': this.exportLoop(); break;
      case 'metroReset': this.mSample = 0; this.mLastBeat = -1; break;
      case 'studio': this.studioMsg(msg); break;
      case 'drumLoad': this.st.kit.load(msg.data, msg.sr, msg.notes); break;
      case 'kbLoad': this.kb.load(msg.i | 0, msg.data, msg.sr, msg.notes); this.post({ type: 'kbLoaded', i: msg.i }); break;
      case 'kb': if (this.p.recSrc) this.st.logNote(msg.all ? -1 : msg.note | 0, msg.all ? 0 : msg.vel | 0, this.kb.sound); if (msg.all) this.kb.allOff(); else this.kb.note(msg.note | 0, msg.vel | 0); break;
    }
  }

  // ---------------------------------------------------------- studio messages
  studioMsg(m) {
    const st = this.st;
    switch (m.cmd) {
      case 'rec': if (st.state !== 2) st.alloc(st.arm); st.command('rec'); break;
      case 'play': case 'stop': case 'seek': case 'clear': case 'undo': st.command(m.cmd, m.arg); break;
      case 'drums': st.setDrums(m.pat, m.arr, m.n); break;
      case 'peaks': this.post({ type: 'stPeaks', id: m.id, t: m.t, from: m.from, s: st.peaks(m.t, m.from) }); break;
      case 'dump': {
        const tracks = st.buf.map((B, t) => (B && st.len[t] ? B.slice(0, st.len[t]) : null));
        this.post({ type: 'stDump', id: m.id, tracks, sr: this.fs }, tracks.filter(Boolean).map((a) => a.buffer));
        st.dirty = 0; break;
      }
      case 'load': st.load(m.tracks, m.sr); this.post({ type: 'stLoaded', id: m.id }); break;
      case 'notes': this.post({ type: 'stNotes', id: m.id, take: st.take }); break;
      case 'playKeys': this.post({ type: 'stPlayed', id: m.id, ok: st.playKeys(m.t, m.regions, this.kb.inst, m.keep) }); break;
      case 'export': { const d = st.render(m.only == null ? -1 : m.only); this.post({ type: 'stExport', id: m.id, data: d }, [d.buffer]); break; }
    }
  }

  // ---------------------------------------------------------- looper
  loopClear() {
    this.lState = 'empty'; // empty | rec | play | odub | stop
    this.layers = []; this.redo = []; this.cur = null;
    this.lLen = 0; this.lPos = 0; this.recLen = 0; this.targetLen = 0; this.loopBars = 0;
  }
  barLen() { return this.beatLen * clamp(this.p.beatsPerBar | 0, 1, 12); }
  syncing() { return this.p.loopSync && (this.p.metroOn || this.st.jamming()); }

  loopCommand(cmd) {
    const s = this.lState;
    if (cmd === 'main') {
      if (s === 'empty') {
        this.recLen = 0; this.targetLen = 0; this.lState = 'rec';
        if (this.syncing()) { this.mSample = 0; this.mLastBeat = -1; this.st.jamRestart(); } // loop starts on beat 1
      } else if (s === 'rec') {
        this.finishFirstTake();
      } else if (s === 'play') {
        this.startOverdub();
      } else if (s === 'odub') {
        this.endOverdub();
      } else if (s === 'stop') {
        this.lPos = 0; this.lState = 'play';
      }
    } else if (cmd === 'stop') {
      if (s === 'rec') this.finishFirstTake(true);        // ends stopped
      else if (s === 'play' || s === 'odub') { if (s === 'odub') this.endOverdub(); this.lState = 'stop'; }
      else if (s === 'stop') { this.lPos = 0; this.lState = 'play'; }
    } else if (cmd === 'undo') {
      if (s === 'odub') { this.endOverdub(); }
      if (this.layers.length > 1) this.redo.push(this.layers.pop());
      else if (this.layers.length === 1 && this.lState !== 'rec') { this.loopClear(); }
    } else if (cmd === 'redo') {
      if (this.redo.length && this.lState !== 'rec' && this.lState !== 'empty') this.layers.push(this.redo.pop());
    } else if (cmd === 'clear') {
      this.loopClear();
    }
  }

  finishFirstTake(immediate = false) {
    let rec = this.recLen;
    if (rec < this.fs * 0.25) { this.loopClear(); return; } // too short, discard
    let len = rec;
    if (this.syncing()) {
      const bar = this.barLen();
      const bars = Math.max(1, Math.round(rec / bar));
      len = Math.round(bars * bar);
      this.loopBars = bars;
      if (len > rec && !immediate) { this.targetLen = len; return; } // keep recording to the bar line
      len = Math.min(len, rec);
    } else {
      this.loopBars = 0;
    }
    this.lLen = len;
    const base = this.recBuf.subarray(0, len);
    // short fades at the seam to avoid a click
    const f = Math.min(Math.floor(this.fs * 0.004), len >> 2);
    for (let i = 0; i < f; i++) { const g = i / f; base[i] *= g; base[len - 1 - i] *= g; }
    this.layers = [base]; this.redo = [];
    this.lPos = (rec - len) % len;
    this.targetLen = 0;
    this.lState = immediate ? 'stop' : 'play';
    if (immediate) this.lPos = 0;
  }
  startOverdub() {
    this.cur = new Float32Array(this.lLen); // C++: take from a preallocated layer pool
    this.layers.push(this.cur); this.redo = [];
    this.lState = 'odub';
  }
  endOverdub() { this.cur = null; this.lState = 'play'; }

  exportLoop() {
    if (!this.lLen) { this.post({ type: 'loopData', data: null }); return; }
    const out = new Float32Array(this.lLen);
    for (const L of this.layers) for (let i = 0; i < this.lLen; i++) out[i] += L[i];
    this.post({ type: 'loopData', data: out, bars: this.loopBars }, [out.buffer]);
  }

  // ---------------------------------------------------------- recorder
  setRecording(on) {
    if (!on && this.recOn && this.recFill > 0) {
      const tail = this.recChunk.slice(0, this.recFill);
      this.post({ type: 'recChunk', data: tail }, [tail.buffer]);
    }
    this.recOn = on; this.recFill = 0;
    if (!on) this.post({ type: 'recDone' });
  }

  // ---------------------------------------------------------- per-sample processing
  process(input, outputs, n) {
    const p = this.p, sm = this.smooth, wc = this.wCoef, W = this.w;
    const tgt = {
      gate: p.gateOn ? 1 : 0, drive: p.driveOn ? 1 : 0, amp: p.ampOn ? 1 : 0, cab: p.cabOn ? 1 : 0,
      chorus: p.chorusOn ? 1 : 0, delay: p.delayOn ? 1 : 0, reverb: p.reverbOn ? 1 : 0, monitor: p.monitor ? 1 : 0,
      wah: p.wahOn ? 1 : 0, flanger: p.flangerOn ? 1 : 0, pc: p.pcOn ? 1 : 0, sw: p.swOn ? 1 : 0, oc: p.ocOn ? 1 : 0,
    };
    const out0 = outputs[0];
    for (let i = 0; i < n; i++) {
      // crossfade weights
      for (const k in tgt) W[k] += (tgt[k] - W[k]) * wc;
      this.sIn += (this.tIn - this.sIn) * sm;
      this.sPre += (this.tPre - this.sPre) * sm;
      this.sAmpVol += (this.tAmpVol - this.sAmpVol) * sm;
      this.sMaster += (this.tMaster - this.sMaster) * sm;
      this.sLoopLvl += (p.loopLevel - this.sLoopLvl) * sm;

      let x = input ? input[i] : 0;
      const ax = Math.abs(x); if (ax > this.inPeak) this.inPeak = ax;
      x *= this.sIn;

      // --- noise gate (peak envelope + hysteresis)
      const a = Math.abs(x);
      this.gEnv = a > this.gEnv ? a : this.gEnv + (a - this.gEnv) * this.gEnvRel;
      if (!this.gOpen && this.gEnv > this.gThr) this.gOpen = true;
      else if (this.gOpen && this.gEnv < this.gThr * 0.5) this.gOpen = false;
      this.gGain += ((this.gOpen ? 1 : 0) - this.gGain) * (this.gOpen ? this.gAtk : this.gRel);
      x *= 1 - W.gate + W.gate * this.gGain;

      // --- vocal pitch correction
      { const on = W.pc > 1e-4, y = this.pc.process(x, on); if (on) x += (y - x) * clamp(p.pcMix, 0, 1) * W.pc; }

      // --- octave pedal: sub + upper octave, tone filters the added octaves only
      if (W.oc > 1e-4) {
        if (!this.ocWas) { this.oc.reset(); this.ocWas = true; }
        this.sOcS += (p.ocSub * 2.2 - this.sOcS) * sm; this.sOcU += (p.ocUp - this.sOcU) * sm; this.sOcD += (p.ocDry - this.sOcD) * sm;
        this.oc.process(x);
        const y = x * this.sOcD + this.ocLp.process(this.oc.down * this.sOcS + this.oc.up * this.sOcU);
        x += (y - x) * W.oc;
      } else this.ocWas = false;

      // --- wah: resonant band-pass swept 380 Hz .. 2.4 kHz by the playing (auto), an LFO (sweep) or the treadle (foot)
      const aw = Math.abs(x);
      this.wahEnv += (aw - this.wahEnv) * (aw > this.wahEnv ? this.wahAtk : this.wahRel);
      if (W.wah > 1e-4) {
        const mode = p.wahMode | 0;
        let u;
        if (mode === 0) u = Math.min(1, this.wahEnv * this.wahSensMul);
        else if (mode === 1) { this.wahPhase += this.wahInc; if (this.wahPhase > TWO_PI) this.wahPhase -= TWO_PI; u = 0.5 - 0.5 * Math.cos(this.wahPhase); }
        else u = clamp(p.wahPos, 0, 1);
        this.wahU += (u - this.wahU) * this.wahSm;
        const fc = 380 * Math.pow(6.315789, this.wahU);
        const g = Math.tan(Math.PI * fc / this.fs), k = this.wahK;
        const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
        const v3 = x - this.wahIc2, v1 = a1 * this.wahIc1 + a2 * v3, v2 = this.wahIc2 + a2 * this.wahIc1 + a3 * v3;
        this.wahIc1 = 2 * v1 - this.wahIc1; this.wahIc2 = 2 * v2 - this.wahIc2;
        const y = v1 * k * 3.2 + v2 * 0.35;
        x += (y - x) * W.wah;
      }

      // --- swell: a new note (a jump above the recent level) restarts a fade-in from silence
      {
        const as = Math.abs(x);
        this.swEf = as > this.swEf ? as : this.swEf * this.swFRel;
        this.swEs += (this.swEf - this.swEs) * this.swSC;
        this.swHold++;
        if (this.swEf > this.swTh && this.swEf > this.swEs * 1.6 + 1e-5 && this.swHold > this.swHoldN) { this.swG = 0; this.swHold = 0; }
        else if (this.swEf < this.swTh * 0.5) this.swG = 0;
        else if (this.swG < 1) this.swG = Math.min(1, this.swG + this.swInc);
        if (W.sw > 1e-4) { const c = this.swG * this.swG * (3 - 2 * this.swG); x *= 1 - W.sw + W.sw * c; }
      }

      // --- drive pedal
      if (W.drive > 1e-4) {
        let y = this.drMid.process(this.drHp.process(x));
        y = this.drStage.process(y * this.drGain);
        y = this.drLp.process(y) * this.drLevel;
        x += (y - x) * W.drive;
      }

      // --- amp
      if (W.amp > 1e-4) {
        let y = this.ampHp.process(x) * this.sPre * 3;
        y = this.ampStage1.process(y);
        y = this.ampInterHp.process(this.ampInter.process(y));
        if (this.mix2 > 0) y = this.ampStage2.process(y * this.tStage2);
        y = this.toneP.process(this.toneT.process(this.toneM.process(this.toneB.process(y))));
        y *= this.sAmpVol;
        x += (y - x) * W.amp;
      }

      // --- cabinet
      if (W.cab > 1e-4) {
        let y = x; for (let k = 0; k < 7; k++) y = this.cab[k].process(y);
        y *= 1.2;
        x += (y - x) * W.cab;
      }

      // --- flanger: short swept delay (0.25..5 ms) with regeneration, mixed with the dry signal
      this.flPhase += this.flInc; if (this.flPhase > TWO_PI) this.flPhase -= TWO_PI;
      const flMs = 0.25 + (0.15 + 4.6 * p.flDepth) * 0.5 * (1 - Math.cos(this.flPhase));
      const flWet = this.flLine.read(flMs * this.fs / 1000);
      this.flLine.write(x + flWet * this.flFb * W.flanger);
      if (W.flanger > 1e-4) {
        const m = p.flMix * W.flanger;
        x = x * (1 - 0.5 * m) + flWet * 0.5 * m * (1 - 0.35 * this.flFb);
      }

      // --- chorus
      this.chLine.write(x);
      if (W.chorus > 1e-4) {
        this.chPhase += this.chInc; if (this.chPhase > TWO_PI) this.chPhase -= TWO_PI;
        const dMs = 7 + 6 * p.chorusDepth * 0.5 * (1 + Math.sin(this.chPhase));
        const wet = this.chLine.read(dMs * this.fs / 1000);
        const mix = p.chorusMix * W.chorus;
        x = x * (1 - 0.5 * mix) + wet * 0.5 * mix * 1.4;
      }

      // --- delay (glides on time changes, filtered feedback)
      this.dlCur += (this.dlTarget - this.dlCur) * this.dlGlide;
      const echo = this.dlLine.read(this.dlCur);
      const fb = this.dlHp.process(this.dlLp.process(echo));
      this.dlLine.write(x + fb * p.delayFeedback * W.delay);
      x += echo * p.delayMix * W.delay;

      // --- reverb
      if (W.reverb > 1e-4) {
        const wet = this.rev.process(this.revHp.process(x));
        x += wet * p.reverbMix * W.reverb;
      }

      x *= this.sMaster;
      const live = x * W.monitor;

      // --- looper
      let loopOut = 0;
      const st = this.lState;
      if (st === 'rec') {
        this.recBuf[this.recLen++] = x;
        if (this.targetLen && this.recLen >= this.targetLen) this.finishFirstTake();
        else if (this.recLen >= this.maxLoop) this.finishFirstTake();
      } else if (st === 'play' || st === 'odub') {
        const pos = this.lPos;
        if (pos === 0 && this.loopBars > 0 && p.loopSync) this.st.jamSnap();
        for (let k = 0; k < this.layers.length; k++) loopOut += this.layers[k][pos];
        if (st === 'odub') this.cur[pos] += x;
        this.lPos = pos + 1 >= this.lLen ? 0 : pos + 1;
      }
      let y = live + loopOut * this.sLoopLvl;

      // --- studio (tracks + drums)
      const stPos = this.st.pos, stOn = this.st.state !== 0;
      this.sKb += (p.kbVol - this.sKb) * sm;
      const kb = this.kb.process() * this.sKb;
      y += this.st.tick(p.recSrc ? kb : x) + kb;

      // --- recorder tap (no click)
      if (this.recOn) {
        this.recChunk[this.recFill++] = y;
        if (this.recFill === this.recChunk.length) {
          const full = this.recChunk; this.recChunk = new Float32Array(4096); this.recFill = 0;
          this.post({ type: 'recChunk', data: full }, [full.buffer]);
        }
      }

      // --- singing into the phone's own mic: recorded above, but kept out of the speaker so it can't howl
      this.sHush += (p.hush - this.sHush) * sm;
      y -= live * this.sHush;

      // --- metronome (locked to the loop when synced)
      const jam = this.st.jamming();
      if (p.metroOn || jam || (stOn && stPos < 0)) {
        let beatPos;
        if (stOn) beatPos = stPos / this.beatLen;
        else if (this.syncing() && this.loopBars > 0 && (st === 'play' || st === 'odub')) {
          const loopBeats = this.loopBars * clamp(p.beatsPerBar | 0, 1, 12);
          beatPos = this.lPos / (this.lLen / loopBeats);
        } else {
          beatPos = this.mSample / this.beatLen; this.mSample++;
        }
        const b = Math.floor(beatPos);
        if (b !== this.mLastBeat) {
          this.mLastBeat = b;
          const bp = clamp(p.beatsPerBar | 0, 1, 12); this.beat = ((b % bp) + bp) % bp;
          if (p.metroOn || !jam) { this.clickEnv = 1; this.clickPhase = 0; }
          this.clickInc = TWO_PI * (this.beat === 0 ? 1600 : 1000) / this.fs;
        }
      } else { this.mSample = 0; this.mLastBeat = -1; }
      if (this.clickEnv > 1e-4) {
        y += Math.sin(this.clickPhase) * this.clickEnv * p.metroVol * 0.5;
        this.clickPhase += this.clickInc; this.clickEnv *= this.clickDecay;
      }

      // --- safety limiter (soft knee above -2 dB, never exceeds 1.0)
      const ay = Math.abs(y);
      if (ay > 0.8) y = Math.sign(y) * (0.8 + 0.2 * Math.tanh((ay - 0.8) / 0.2));
      if (!(y === y)) y = 0; // NaN guard
      if (ay > this.outPeak) this.outPeak = Math.min(ay, 1);

      for (let c = 0; c < outputs.length; c++) outputs[c][i] = y;
    }

    // meters ~25 fps
    this.meterCount += n;
    if (this.meterCount >= this.meterEvery) {
      this.meterCount = 0;
      this.post({
        type: 'meter', inPeak: this.inPeak, outPeak: this.outPeak, gate: this.gGain, beat: this.beat, wah: this.wahU, pcIn: this.pc.midiIn, pcNote: this.pc.target,
        loop: { state: this.lState, pos: this.lPos, len: this.lLen, recLen: this.recLen, layers: this.layers.length,
                redo: this.redo.length, bars: this.loopBars, target: this.targetLen },
        st: { state: this.st.state, pos: this.st.pos, lens: this.st.len.slice(), undo: this.st.undoT >= 0, recT: this.st.recT, dirty: this.st.dirty, max: this.st.maxLen },
      });
      this.inPeak = 0; this.outPeak = 0;
    }
  }
}

// ---------------------------------------------------------------- AudioWorklet wrapper
if (typeof registerProcessor === 'function') {
  class GuitarEngineProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new GuitarEngineCore(sampleRate, (m, t) => this.port.postMessage(m, t || []));
      this.port.onmessage = (e) => this.core.handle(e.data);
    }
    process(inputs, outputs) {
      const inp = inputs[0] && inputs[0].length ? inputs[0][0] : null;
      const out = outputs[0];
      this.core.process(inp, out, out[0].length);
      return true;
    }
  }
  registerProcessor('guitar-engine', GuitarEngineProcessor);
}
if (typeof module !== 'undefined') module.exports = { GuitarEngineCore, DEFAULTS, AMP_MODELS, Biquad, TubeStage, PitchCorrector, Octaver, Studio, DrumKit, swungStep, Sampler, Synth };
