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
  bpm: 100, beatsPerBar: 4, metroOn: false, metroVol: 0.5, loopSync: true, loopLevel: 1,
};

// Amp voicings: pre-gain range (dB), stage biases, second-stage gain (dB)
const AMP_MODELS = [
  { name: 'Clean',  preMax: 18, bias1: 0.05, bias2: 0.0, stage2: 0,  mix2: 0 },
  { name: 'Crunch', preMax: 32, bias1: 0.20, bias2: 0.1, stage2: 6,  mix2: 1 },
  { name: 'Lead',   preMax: 42, bias1: 0.25, bias2: 0.15, stage2: 16, mix2: 1 },
];

// ---------------------------------------------------------------- Engine core (no Web Audio dependency)
class GuitarEngineCore {
  constructor(fs, post = () => {}) {
    this.fs = fs; this.post = post;
    this.p = { ...DEFAULTS };

    // smoothed gains
    this.sIn = 1; this.sPre = 1; this.sStage2 = 1; this.sAmpVol = 1; this.sMaster = 1; this.sLoopLvl = 1;
    this.smooth = coef(0.02, fs);
    // bypass crossfades (0 = bypassed, 1 = on)
    this.w = { gate: 1, drive: 0, amp: 1, cab: 1, chorus: 0, delay: 0, reverb: 1, monitor: 1, wah: 0, flanger: 0, pc: 0 };
    this.wCoef = coef(0.015, fs);

    // gate
    this.gEnv = 0; this.gGain = 1; this.gOpen = false;
    this.gRel = coef(0.08, fs); this.gEnvRel = coef(0.05, fs); this.gAtk = coef(0.001, fs);

    // wah (state-variable band-pass, Simper/Zavalishin TPT form)
    this.wahIc1 = 0; this.wahIc2 = 0; this.wahEnv = 0; this.wahPhase = 0; this.wahU = 0.5;
    this.wahAtk = coef(0.004, fs); this.wahRel = coef(0.15, fs); this.wahSm = coef(0.008, fs);

    // vocal pitch correction
    this.pc = new PitchCorrector(fs);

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
    const m = AMP_MODELS[clamp(p.ampModel | 0, 0, 2)];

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

    this.pc.set(p.pcKey, p.pcScale, p.pcSpeed);
    // wah: LFO 0.1..6 Hz, resonance Q 1.5..9.5, auto-wah sensitivity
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
  }

  // ---------------------------------------------------------- messages from UI
  handle(msg) {
    switch (msg.type) {
      case 'params': this.updateParams(msg.params); break;
      case 'loop': this.loopCommand(msg.cmd); break;
      case 'record': this.setRecording(!!msg.on); break;
      case 'exportLoop': this.exportLoop(); break;
      case 'metroReset': this.mSample = 0; this.mLastBeat = -1; break;
    }
  }

  // ---------------------------------------------------------- looper
  loopClear() {
    this.lState = 'empty'; // empty | rec | play | odub | stop
    this.layers = []; this.redo = []; this.cur = null;
    this.lLen = 0; this.lPos = 0; this.recLen = 0; this.targetLen = 0; this.loopBars = 0;
  }
  barLen() { return this.beatLen * clamp(this.p.beatsPerBar | 0, 1, 12); }
  syncing() { return this.p.loopSync && this.p.metroOn; }

  loopCommand(cmd) {
    const s = this.lState;
    if (cmd === 'main') {
      if (s === 'empty') {
        this.recLen = 0; this.targetLen = 0; this.lState = 'rec';
        if (this.syncing()) { this.mSample = 0; this.mLastBeat = -1; } // loop starts on beat 1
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
      wah: p.wahOn ? 1 : 0, flanger: p.flangerOn ? 1 : 0, pc: p.pcOn ? 1 : 0,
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
        for (let k = 0; k < this.layers.length; k++) loopOut += this.layers[k][pos];
        if (st === 'odub') this.cur[pos] += x;
        this.lPos = pos + 1 >= this.lLen ? 0 : pos + 1;
      }
      let y = live + loopOut * this.sLoopLvl;

      // --- recorder tap (no click)
      if (this.recOn) {
        this.recChunk[this.recFill++] = y;
        if (this.recFill === this.recChunk.length) {
          const full = this.recChunk; this.recChunk = new Float32Array(4096); this.recFill = 0;
          this.post({ type: 'recChunk', data: full }, [full.buffer]);
        }
      }

      // --- metronome (locked to the loop when synced)
      if (p.metroOn) {
        let beatPos;
        if (this.syncing() && this.loopBars > 0 && (st === 'play' || st === 'odub')) {
          const loopBeats = this.loopBars * clamp(p.beatsPerBar | 0, 1, 12);
          beatPos = this.lPos / (this.lLen / loopBeats);
        } else {
          beatPos = this.mSample / this.beatLen; this.mSample++;
        }
        const b = Math.floor(beatPos);
        if (b !== this.mLastBeat) {
          this.mLastBeat = b;
          this.beat = b % clamp(p.beatsPerBar | 0, 1, 12);
          this.clickEnv = 1; this.clickPhase = 0;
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
if (typeof module !== 'undefined') module.exports = { GuitarEngineCore, DEFAULTS, AMP_MODELS, Biquad, TubeStage, PitchCorrector };
