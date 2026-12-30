// Brain Jar FX — native DSP engine.
// Line-by-line port of web/engine.js so the native app sounds identical to the web version.
// Real-time safe: no allocation, locks or system calls inside process().
#pragma once
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace gfx {

static constexpr double TWO_PI = 6.283185307179586;
static constexpr double PI = 3.141592653589793;
inline double dbToLin(double d) { return std::pow(10.0, d / 20.0); }
inline double clampd(double x, double a, double b) { return x < a ? a : (x > b ? b : x); }
inline double coefFor(double sec, double fs) { return 1.0 - std::exp(-1.0 / (std::max(sec, 1e-5) * fs)); }

// ---------------------------------------------------------------- Biquad (RBJ cookbook)
enum class Bq { LP, HP, PEAK, LSHELF, HSHELF };
struct Biquad {
  double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0, z1 = 0, z2 = 0;
  void set(Bq type, double fs, double f, double Q = 0.7071, double gainDb = 0) {
    f = clampd(f, 10, fs * 0.45);
    const double A = std::pow(10.0, gainDb / 40.0), w0 = TWO_PI * f / fs;
    const double cw = std::cos(w0), sw = std::sin(w0), alpha = sw / (2 * Q);
    double B0, B1, B2, A0, A1, A2;
    switch (type) {
      case Bq::LP: B0 = (1 - cw) / 2; B1 = 1 - cw; B2 = B0; A0 = 1 + alpha; A1 = -2 * cw; A2 = 1 - alpha; break;
      case Bq::HP: B0 = (1 + cw) / 2; B1 = -(1 + cw); B2 = B0; A0 = 1 + alpha; A1 = -2 * cw; A2 = 1 - alpha; break;
      case Bq::PEAK: B0 = 1 + alpha * A; B1 = -2 * cw; B2 = 1 - alpha * A; A0 = 1 + alpha / A; A1 = -2 * cw; A2 = 1 - alpha / A; break;
      case Bq::LSHELF: {
        const double s = 2 * std::sqrt(A) * alpha;
        B0 = A * ((A + 1) - (A - 1) * cw + s); B1 = 2 * A * ((A - 1) - (A + 1) * cw); B2 = A * ((A + 1) - (A - 1) * cw - s);
        A0 = (A + 1) + (A - 1) * cw + s; A1 = -2 * ((A - 1) + (A + 1) * cw); A2 = (A + 1) + (A - 1) * cw - s; break;
      }
      case Bq::HSHELF: default: {
        const double s = 2 * std::sqrt(A) * alpha;
        B0 = A * ((A + 1) + (A - 1) * cw + s); B1 = -2 * A * ((A - 1) + (A + 1) * cw); B2 = A * ((A + 1) + (A - 1) * cw - s);
        A0 = (A + 1) - (A - 1) * cw + s; A1 = 2 * ((A - 1) - (A + 1) * cw); A2 = (A + 1) - (A - 1) * cw - s; break;
      }
    }
    b0 = B0 / A0; b1 = B1 / A0; b2 = B2 / A0; a1 = A1 / A0; a2 = A2 / A0;
  }
  inline double process(double x) {
    const double y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    return y;
  }
};

// ---------------------------------------------------------------- ADAA tube stage
struct TubeStage {
  double xp = 0, bias = 0, tb = 0;
  explicit TubeStage(double b = 0) { setBias(b); }
  void setBias(double b) { bias = b; tb = std::tanh(b); }
  inline double f(double x) const { return std::tanh(x + bias) - tb; }
  inline double F(double x) const {
    const double a = std::fabs(x + bias);
    return a + std::log1p(std::exp(-2 * a)) - 0.6931471805599453 - tb * x;
  }
  inline double process(double x) {
    const double d = x - xp;
    const double y = std::fabs(d) < 1e-6 ? f(0.5 * (x + xp)) : (F(x) - F(xp)) / d;
    xp = x;
    return y;
  }
};

// ---------------------------------------------------------------- delay line (float storage like Float32Array)
struct DelayLine {
  std::vector<float> buf; uint32_t mask = 0, w = 0;
  explicit DelayLine(int maxSamples) {
    uint32_t n = 1; while (n < (uint32_t)maxSamples + 4) n <<= 1;
    buf.assign(n, 0.f); mask = n - 1;
  }
  inline void write(double x) { buf[w] = (float)x; w = (w + 1) & mask; }
  inline double read(double d) const {
    const double rp = (double)w - d; const double fi = std::floor(rp); const double fr = rp - fi;
    const int64_t i = (int64_t)fi;
    const double a = buf[(uint32_t)i & mask], b = buf[(uint32_t)(i + 1) & mask];
    return a + (b - a) * fr;
  }
};

// ---------------------------------------------------------------- Vocal pitch correction (mirrors engine.js)
struct PitchCorrector {
  static constexpr int N = 512, WIN = 192, HOP = 64;
  double fs, dfs; int D;
  Biquad aa1, aa2;
  int maxTau, minTau;
  float dbuf[N] = {0}; int dw = 0, dc = 0, hopC = 0;
  double frame[N] = {0}; std::vector<double> dif;
  DelayLine line;
  double minD, maxWin, ph = 0.25, win, winT, winSm;
  double corr = 0, corrT = 0, k = 1, target = -1, midiIn = -1; int unv = 0, unvMax;
  int key = 0, mask = 0xFFF;
  explicit PitchCorrector(double fs_) : fs(fs_), line((int)std::ceil(0.08 * fs_)) {
    D = std::max(1, (int)std::lround(fs / 11025)); dfs = fs / D;
    aa1.set(Bq::LP, fs, 0.4 * dfs, 0.54); aa2.set(Bq::LP, fs, 0.4 * dfs, 1.31);
    maxTau = std::min(N - WIN - 2, (int)std::floor(dfs / 55));
    minTau = std::max(2, (int)std::floor(dfs / 1100));
    dif.assign(maxTau + 2, 0.0);
    minD = (double)std::lround(0.002 * fs); maxWin = std::floor(0.07 * fs);
    win = (double)std::lround(0.02 * fs); winT = win; winSm = coefFor(0.05, fs);
    unvMax = (int)std::ceil(0.08 * fs / (HOP * D));
  }
  void set(double keyP, double scaleP, double speed) {
    static const int scales[3] = {0xFFF, 0xAB5, 0x5AD};
    key = (((int)keyP % 12) + 12) % 12;
    mask = scales[(int)clampd((double)(int)scaleP, 0, 2)];
    const double t = 0.3 * speed * speed;
    k = t < 1e-4 ? 1.0 : 1.0 - std::exp(-1.0 / (t * fs));
  }
  inline int allowed(int n) const { return (mask >> ((((n - key) % 12) + 12) % 12)) & 1; }
  int snap(double m) const {
    if (target >= 0 && std::fabs(m - target) < 0.65 && allowed((int)target)) return (int)target;
    const int r = (int)std::floor(m + 0.5); int best = r; double bd = 99;
    for (int n = r - 2; n <= r + 2; n++) if (allowed(n)) { const double dd = std::fabs(m - n); if (dd < bd) { bd = dd; best = n; } }
    return best;
  }
  void unvoiced() { if (++unv >= unvMax) { corrT = 0; target = -1; midiIn = -1; } }
  void detect() {
    const int W = WIN, T = maxTau, L = W + T;
    double e = 0;
    for (int j = 0; j < L; j++) frame[j] = (double)dbuf[(dw - L + j + N) & (N - 1)];
    for (int j = 0; j < W; j++) e += frame[j] * frame[j];
    if (e / W < 1e-5) { unvoiced(); return; }
    double* d = dif.data(); d[0] = 1; double run = 0; int best = -1;
    for (int tau = 1; tau <= T; tau++) {
      double sum = 0;
      for (int j = 0; j < W; j++) { const double q = frame[j] - frame[j + tau]; sum += q * q; }
      run += sum; d[tau] = run > 0 ? (sum * tau) / run : 1.0;
    }
    for (int tau = minTau; tau < T; tau++) {
      if (d[tau] < 0.15) { while (tau + 1 < T && d[tau + 1] < d[tau]) tau++; best = tau; break; }
    }
    if (best < 1) { unvoiced(); return; }
    const double a = d[best - 1], b = d[best], c = d[best + 1], den = a - 2 * b + c;
    const double t = best + (std::fabs(den) > 1e-12 ? clampd((0.5 * (a - c)) / den, -1, 1) : 0.0);
    const double hz = dfs / t;
    unv = 0;
    midiIn = 69 + 12 * std::log2(hz / 440);
    target = snap(midiIn);
    corrT = clampd(target - midiIn, -2, 2);
    const double period = fs / hz;
    const double m = std::max(1.0, (double)std::floor((0.01 * fs) / period + 0.5));
    winT = std::min(maxWin, 2 * m * period);
  }
  inline double process(double x, bool on) {
    const double y = aa2.process(aa1.process(x));
    if (++dc >= D) {
      dc = 0; dbuf[dw] = (float)y; dw = (dw + 1) & (N - 1);
      if (on && ++hopC >= HOP) { hopC = 0; detect(); }
    }
    line.write(x);
    if (!on) return x;
    corr += (corrT - corr) * k;
    const double ratio = std::pow(2.0, corr / 12);
    win += (winT - win) * winSm;
    ph += (1 - ratio) / win;
    if (ph >= 1) ph -= 1; else if (ph < 0) ph += 1;
    double p2 = ph + 0.5; if (p2 >= 1) p2 -= 1;
    const double s1 = std::sin(PI * ph), g1 = s1 * s1;
    return line.read(minD + ph * win) * g1 + line.read(minD + p2 * win) * (1 - g1);
  }
};

// ---------------------------------------------------------------- Freeverb (mono)
struct Comb {
  std::vector<float> buf; size_t i = 0; double filt = 0, fb = 0.84, damp = 0.2;
  explicit Comb(int n) : buf(n, 0.f) {}
  inline double process(double x) {
    const double out = buf[i];
    filt = out * (1 - damp) + filt * damp;
    buf[i] = (float)(x + filt * fb);
    if (++i >= buf.size()) i = 0;
    return out;
  }
};
struct Allpass {
  std::vector<float> buf; size_t i = 0;
  explicit Allpass(int n) : buf(n, 0.f) {}
  inline double process(double x) {
    const double b = buf[i], out = b - x;
    buf[i] = (float)(x + b * 0.5);
    if (++i >= buf.size()) i = 0;
    return out;
  }
};
struct Reverb {
  std::vector<Comb> combs; std::vector<Allpass> aps;
  explicit Reverb(double fs) {
    const double s = fs / 44100.0;
    for (int n : {1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617}) combs.emplace_back((int)std::lround(n * s));
    for (int n : {556, 441, 341, 225}) aps.emplace_back((int)std::lround(n * s));
  }
  void set(double size, double damp) { for (auto& c : combs) { c.fb = 0.7 + 0.28 * size; c.damp = 0.4 * damp; } }
  inline double process(double x) {
    const double inp = x * 0.015;
    double y = 0;
    for (auto& c : combs) y += c.process(inp);
    for (auto& a : aps) y = a.process(y);
    return y * 3;
  }
};

// ---------------------------------------------------------------- parameters (same keys/defaults as engine.js)
#define GFX_PARAMS(X) \
  X(inputGain, 0) X(gateOn, 1) X(gateThresh, -58) \
  X(pcOn, 0) X(pcKey, 0) X(pcScale, 0) X(pcSpeed, 0.35) X(pcMix, 1) \
  X(ocOn, 0) X(ocSub, 0.5) X(ocUp, 0) X(ocDry, 0.7) X(ocTone, 0.6) \
  X(swOn, 0) X(swRise, 0.45) X(swSens, 0.5) \
  X(wahOn, 0) X(wahMode, 0) X(wahPos, 0.5) X(wahSens, 0.6) X(wahRate, 0.35) X(wahQ, 0.5) \
  X(driveOn, 0) X(drive, 0.5) X(driveTone, 0.5) X(driveLevel, 0.5) \
  X(ampOn, 1) X(ampModel, 1) X(ampGain, 0.5) X(bass, 0) X(mid, 0) X(treble, 0) X(presence, 0) X(ampVolume, 0.6) \
  X(cabOn, 1) X(cabType, 1) \
  X(flangerOn, 0) X(flRate, 0.25) X(flDepth, 0.7) X(flRegen, 0.5) X(flMix, 0.7) \
  X(chorusOn, 0) X(chorusRate, 0.8) X(chorusDepth, 0.5) X(chorusMix, 0.5) \
  X(delayOn, 0) X(delayTime, 380) X(delaySync, 0) X(delayFeedback, 0.35) X(delayTone, 0.5) X(delayMix, 0.3) \
  X(reverbOn, 1) X(reverbSize, 0.5) X(reverbDamp, 0.5) X(reverbMix, 0.18) \
  X(master, 0) X(monitor, 1) X(hush, 0) \
  X(bpm, 100) X(beatsPerBar, 4) X(metroOn, 0) X(metroVol, 0.5) X(loopSync, 1) X(loopLevel, 1) \
  X(stVol0, 0.8) X(stVol1, 0.8) X(stVol2, 0.8) X(stVol3, 0.8) X(stVol4, 0.8) X(stVol5, 0.8) X(stVol6, 0.8) X(stVol7, 0.8) \
  X(stMute, 0) X(stSolo, 0) X(stArm, 0) X(stLoop, 0) X(stLat, 0) X(songBars, 16) \
  X(drOn, 1) X(drVol, 0.7) X(swing, 0) X(swingMode, 0) X(drAud, 0) \
  X(kbSound, 0) X(kbVol, 0.8) X(recSrc, 0)

enum Param : int {
#define X(name, def) P_##name,
  GFX_PARAMS(X)
#undef X
  P_COUNT
};
inline const char* paramName(int i) {
  static const char* names[] = {
#define X(name, def) #name,
    GFX_PARAMS(X)
#undef X
  };
  return names[i];
}
inline double paramDefault(int i) {
  static const double defs[] = {
#define X(name, def) (double)(def),
    GFX_PARAMS(X)
#undef X
  };
  return defs[i];
}
inline int paramIndex(const std::string& key) {
  for (int i = 0; i < P_COUNT; i++) if (key == paramName(i)) return i;
  return -1;
}

struct AmpModel { double preMax, bias1, bias2, stage2, mix2; bool lead; };
static const AmpModel AMP_MODELS[3] = {
  {18, 0.05, 0.0, 0, 0, false},   // Clean  (Calm)
  {32, 0.20, 0.1, 6, 1, false},   // Crunch (Excited)
  {42, 0.25, 0.15, 16, 1, true},  // Lead   (Overload)
};

enum Cmd : int { CMD_LOOP_MAIN = 1, CMD_LOOP_STOP, CMD_LOOP_UNDO, CMD_LOOP_REDO, CMD_LOOP_CLEAR, CMD_REC_ON, CMD_REC_OFF, CMD_METRO_RESET };
enum LoopState : int { L_EMPTY = 0, L_REC, L_PLAY, L_ODUB, L_STOP };

// single-producer single-consumer ring buffer (lock-free)
template <typename T, size_t N>
struct SpscRing {
  std::array<T, N> data{}; std::atomic<size_t> head{0}, tail{0};
  bool push(const T& v) {
    const size_t h = head.load(std::memory_order_relaxed), n = (h + 1) % N;
    if (n == tail.load(std::memory_order_acquire)) return false;
    data[h] = v; head.store(n, std::memory_order_release); return true;
  }
  bool pop(T& v) {
    const size_t t = tail.load(std::memory_order_relaxed);
    if (t == head.load(std::memory_order_acquire)) return false;
    v = data[t]; tail.store((t + 1) % N, std::memory_order_release); return true;
  }
};

}  // namespace gfx
#include "octaver.hpp"
#include "neural.hpp"
#include "synth.hpp"
#include "sampler.hpp"
#include "studio.hpp"
namespace gfx {

struct Meters {
  float inPeak = 0, outPeak = 0, gate = 0, level = 0, bass = 0, high = 0, wah = 0.5f, pcIn = -1, pcNote = -1;
  int beat = 0, loopState = 0, pos = 0, len = 0, recLen = 0, layers = 0, redo = 0, bars = 0, target = 0, recording = 0;
  int stState = 0, stRecT = -1, stUndo = 0, stDirty = 0; int64_t stPos = 0;
};

// ---------------------------------------------------------------- engine
class Engine {
 public:
  static constexpr int MAX_LAYERS = 6;
  static constexpr double MAX_LOOP_SEC = 45.0;

  explicit Engine(double fs)
      : st(fs), kb(fs), fs(fs), pc(fs), oc(fs), flLine((int)std::ceil(0.012 * fs)), chLine((int)std::ceil(0.03 * fs)), dlLine((int)std::ceil(2.1 * fs)), rev(fs) {
    for (int i = 0; i < P_COUNT; i++) { p[i] = paramDefault(i); pending[i].store(p[i]); }
    smooth = coefFor(0.02, fs); wCoef = coefFor(0.015, fs);
    gRel = coefFor(0.08, fs); gEnvRel = coefFor(0.05, fs); gAtk = coefFor(0.001, fs);
    swFRel = std::exp(-1 / (0.01 * fs)); swSC = 1 - std::exp(-1 / (0.1 * fs)); swHoldN = (long)std::floor(0.04 * fs);
    wahAtk = coefFor(0.004, fs); wahRel = coefFor(0.15, fs); wahSm = coefFor(0.008, fs);
    dlCur = 0.38 * fs; dlGlide = coefFor(0.12, fs);
    clickDecay = std::exp(-1.0 / (0.025 * fs));
    maxLoop = (int)std::floor(MAX_LOOP_SEC * fs);
    recBuf.assign(maxLoop, 0.f);
    for (auto& l : pool) l.assign(maxLoop, 0.f);
    for (auto& st : slotState) st.store(SLOT_FREE);
    loopClear();
    meterEvery = (int)std::floor(fs / 25);
    lvlBassLp.set(Bq::LP, fs, 250, 0.7); lvlHighHp.set(Bq::HP, fs, 2500, 0.7);
    updateParams();
  }

  // tested on the bits, so no compiler setting can remove it
  static inline bool finite(double v) { uint64_t b; std::memcpy(&b, &v, 8); return ((b >> 52) & 0x7ff) != 0x7ff; }
  std::atomic<int> heals{0};
  // One broken number (NaN) inside an echo, reverb or filter circulates for ever and mutes everything after it. Empty them all and go on.
  void heal() {
    for (Biquad* b : {&ocLp, &drHp, &drMid, &drLp, &ampHp, &ampInter, &ampInterHp, &toneB, &toneM, &toneT, &toneP, &dlLp, &dlHp, &revHp, &lvlBassLp, &lvlHighHp, &pc.aa1, &pc.aa2}) b->z1 = b->z2 = 0;
    for (Biquad& b : cab) b.z1 = b.z2 = 0;
    for (TubeStage* t : {&drStage, &ampStage1, &ampStage2}) t->xp = 0;
    for (DelayLine* d : {&flLine, &chLine, &dlLine, &pc.line}) std::fill(d->buf.begin(), d->buf.end(), 0.f);
    for (auto& c : rev.combs) { std::fill(c.buf.begin(), c.buf.end(), 0.f); c.filt = 0; }
    for (auto& a : rev.aps) std::fill(a.buf.begin(), a.buf.end(), 0.f);
    std::fill(pc.dbuf, pc.dbuf + PitchCorrector::N, 0.f); pc.corr = pc.corrT = 0; pc.win = pc.winT = 0.02 * fs; pc.ph = 0.25; pc.target = pc.midiIn = -1;
    oc.reset(); wahIc1 = wahIc2 = wahEnv = 0; wahU = 0.5; swEf = swEs = 0; swG = 1; gEnv = 0; gGain = 1; gOpen = false;
    sIn = tIn; sPre = tPre; sAmpVol = tAmpVol; sMaster = tMaster; dlCur = dlTarget; lvlRms = lvlBass = lvlHigh = 0;
    inPeak = 0; outPeak = 0; clickEnv = 0;
    heals.fetch_add(1);
  }

  // ---- UI-thread API (lock-free)
  void setParam(int id, double v) {
    if (id < 0 || id >= P_COUNT || !finite(v)) return;   // a broken value would stay in the smoothing for good
    pending[id].store(v, std::memory_order_relaxed);
    paramVersion.fetch_add(1, std::memory_order_release);
  }
  double getParam(int id) const { return pending[id].load(); }
  void command(int c) { cmds.push(c); }
  Meters meters() const { // seqlock read
    for (;;) {
      const uint32_t s1 = mSeq.load(std::memory_order_acquire);
      if (s1 & 1) continue;
      Meters m = mData;
      std::atomic_thread_fence(std::memory_order_acquire);
      if (mSeq.load(std::memory_order_relaxed) == s1) return m;
    }
  }
  // Housekeeping, called from a non-audio thread every ~50 ms: zero freed loop layers so the
  // audio thread never has to clear megabytes of memory when an overdub starts.
  void housekeeping() {
    for (int sl = 0; sl < MAX_LAYERS; sl++) {
      int expected = SLOT_DIRTY;
      if (slotState[sl].compare_exchange_strong(expected, SLOT_ZEROING)) {
        std::memset(pool[sl].data(), 0, sizeof(float) * pool[sl].size());
        slotState[sl].store(SLOT_FREE, std::memory_order_release);
      }
    }
  }
  // recorder output (consumed by a non-audio thread)
  SpscRing<float, (1 << 19)> recRing;
  std::atomic<int> recDropped{0};
  // tuner: latest dry input (racy copy is fine for pitch detection)
  static constexpr int TUNER_N = 4096;
  float tunerBuf[TUNER_N] = {0}; std::atomic<int> tunerW{0};
  void copyTuner(float* out) const {
    const int w = tunerW.load(std::memory_order_acquire);
    for (int i = 0; i < TUNER_N; i++) out[i] = tunerBuf[(w + i) % TUNER_N];
  }
  // loop export (called off the audio thread; reads buffers while they play)
  std::vector<float> exportLoop(int* barsOut) const {
    const int len = lLen; const int n = nLayers;
    std::vector<float> out(len > 0 ? len : 0, 0.f);
    for (int k = 0; k < n; k++) { const float* L = layerPtr(layerIdx[k]); for (int i = 0; i < len; i++) out[i] += L[i]; }
    if (barsOut) *barsOut = loopBars;
    return out;
  }
  double sampleRate() const { return fs; }

  // ---- audio thread
  void process(const float* input, float* out, int n) {
    // apply pending parameter changes
    const uint32_t v = paramVersion.load(std::memory_order_acquire);
    if (v != seenVersion) { seenVersion = v; for (int i = 0; i < P_COUNT; i++) p[i] = pending[i].load(std::memory_order_relaxed); updateParams(); }
    int c; while (cmds.pop(c)) handleCommand(c);
    st.beginBlock();
    NeuralAmp* const nam = namA.load(std::memory_order_acquire);

    const double sm = smooth, wc = wCoef;
    const double tgt[13] = { p[P_gateOn] ? 1.0 : 0.0, p[P_driveOn] ? 1.0 : 0.0, p[P_ampOn] ? 1.0 : 0.0, p[P_cabOn] ? 1.0 : 0.0,
                             p[P_chorusOn] ? 1.0 : 0.0, p[P_delayOn] ? 1.0 : 0.0, p[P_reverbOn] ? 1.0 : 0.0, p[P_monitor] ? 1.0 : 0.0,
                             p[P_wahOn] ? 1.0 : 0.0, p[P_flangerOn] ? 1.0 : 0.0, p[P_pcOn] ? 1.0 : 0.0, p[P_swOn] ? 1.0 : 0.0, p[P_ocOn] ? 1.0 : 0.0 };
    double& Wgate = W[0]; double& Wdrive = W[1]; double& Wamp = W[2]; double& Wcab = W[3];
    double& Wchorus = W[4]; double& Wdelay = W[5]; double& Wreverb = W[6]; double& Wmon = W[7];
    double& Wwah = W[8]; double& Wfl = W[9]; double& Wpc = W[10]; double& Wsw = W[11]; double& Woc = W[12];
    const int bpb = (int)clampd((double)((int)p[P_beatsPerBar]), 1, 12);

    bool sick = false;
    for (int i = 0; i < n; i++) {
      for (int k = 0; k < 13; k++) W[k] += (tgt[k] - W[k]) * wc;
      sIn += (tIn - sIn) * sm;
      sPre += (tPre - sPre) * sm;
      sAmpVol += (tAmpVol - sAmpVol) * sm;
      sMaster += (tMaster - sMaster) * sm;
      sLoopLvl += (p[P_loopLevel] - sLoopLvl) * sm;

      double x = testN > 0 ? testRiff() : input ? input[i] : 0.0;
      tunerBuf[tunerWLocal] = (float)x; tunerWLocal = (tunerWLocal + 1) % TUNER_N;
      const double ax = std::fabs(x); if (ax > inPeak) inPeak = ax;
      x *= sIn;

      // gate
      const double a = std::fabs(x);
      gEnv = a > gEnv ? a : gEnv + (a - gEnv) * gEnvRel;
      if (!gOpen && gEnv > gThr) gOpen = true;
      else if (gOpen && gEnv < gThr * 0.5) gOpen = false;
      gGain += ((gOpen ? 1.0 : 0.0) - gGain) * (gOpen ? gAtk : gRel);
      x *= 1 - Wgate + Wgate * gGain;

      // vocal pitch correction
      { const bool on = Wpc > 1e-4; const double y = pc.process(x, on); if (on) x += (y - x) * clampd(p[P_pcMix], 0, 1) * Wpc; }

      // octave pedal: sub + upper octave, tone filters the added octaves only
      if (Woc > 1e-4) {
        if (!ocWas) { oc.reset(); ocWas = true; }
        sOcS += (p[P_ocSub] * 2.2 - sOcS) * sm; sOcU += (p[P_ocUp] - sOcU) * sm; sOcD += (p[P_ocDry] - sOcD) * sm;
        oc.process(x);
        const double y = x * sOcD + ocLp.process(oc.down * sOcS + oc.up * sOcU);
        x += (y - x) * Woc;
      } else ocWas = false;

      // wah: resonant band-pass swept 380 Hz .. 2.4 kHz by envelope (auto), LFO (sweep) or treadle (foot)
      const double aw = std::fabs(x);
      wahEnv += (aw - wahEnv) * (aw > wahEnv ? wahAtk : wahRel);
      if (Wwah > 1e-4) {
        const int mode = (int)p[P_wahMode];
        double u;
        if (mode == 0) u = std::min(1.0, wahEnv * wahSensMul);
        else if (mode == 1) { wahPhase += wahInc; if (wahPhase > TWO_PI) wahPhase -= TWO_PI; u = 0.5 - 0.5 * std::cos(wahPhase); }
        else u = clampd(p[P_wahPos], 0, 1);
        wahU += (u - wahU) * wahSm;
        const double fc = 380 * std::pow(6.315789, wahU);
        const double g = std::tan(PI * fc / fs), k = wahK;
        const double a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
        const double v3 = x - wahIc2, v1 = a1 * wahIc1 + a2 * v3, v2 = wahIc2 + a2 * wahIc1 + a3 * v3;
        wahIc1 = 2 * v1 - wahIc1; wahIc2 = 2 * v2 - wahIc2;
        const double y = v1 * k * 3.2 + v2 * 0.35;
        x += (y - x) * Wwah;
      }

      // swell: a new note (a jump above the recent level) restarts a fade-in from silence
      {
        const double as = std::fabs(x);
        swEf = as > swEf ? as : swEf * swFRel;
        swEs += (swEf - swEs) * swSC;
        swHold++;
        if (swEf > swTh && swEf > swEs * 1.6 + 1e-5 && swHold > swHoldN) { swG = 0; swHold = 0; }
        else if (swEf < swTh * 0.5) swG = 0;
        else if (swG < 1) swG = std::min(1.0, swG + swInc);
        if (Wsw > 1e-4) { const double c = swG * swG * (3 - 2 * swG); x *= 1 - Wsw + Wsw * c; }
      }

      // drive
      if (Wdrive > 1e-4) {
        double y = drMid.process(drHp.process(x));
        y = drStage.process(y * drGain);
        y = drLp.process(y) * drLevel;
        x += (y - x) * Wdrive;
      }
      // amp
      if (Wamp > 1e-4) {
        double y = 0;
        wNam += ((nam ? tNam : 0) - wNam) * wc; sNamIn += (tNamIn - sNamIn) * sm;
        if (wNam < 0.9999) {
          y = ampHp.process(x) * sPre * 3;
          y = ampStage1.process(y);
          y = ampInterHp.process(ampInter.process(y));
          if (mix2 > 0) y = ampStage2.process(y * tStage2);
        }
        if (nam && wNam > 1e-4) y += (nam->tick((float)(x * sNamIn)) * nam->gain - y) * wNam;
        y = toneP.process(toneT.process(toneM.process(toneB.process(y))));
        y *= sAmpVol;
        x += (y - x) * Wamp;
      }
      // cab
      if (Wcab > 1e-4) {
        double y = x; for (auto& f : cab) y = f.process(y);
        y *= 1.2;
        x += (y - x) * Wcab;
      }
      // flanger: short swept delay (0.25..5 ms) with regeneration
      flPhase += flInc; if (flPhase > TWO_PI) flPhase -= TWO_PI;
      const double flMs = 0.25 + (0.15 + 4.6 * p[P_flDepth]) * 0.5 * (1 - std::cos(flPhase));
      const double flWet = flLine.read(flMs * fs / 1000);
      flLine.write(x + flWet * flFb * Wfl);
      if (Wfl > 1e-4) {
        const double m = p[P_flMix] * Wfl;
        x = x * (1 - 0.5 * m) + flWet * 0.5 * m * (1 - 0.35 * flFb);
      }
      // chorus
      chLine.write(x);
      if (Wchorus > 1e-4) {
        chPhase += chInc; if (chPhase > TWO_PI) chPhase -= TWO_PI;
        const double dMs = 7 + 6 * p[P_chorusDepth] * 0.5 * (1 + std::sin(chPhase));
        const double wet = chLine.read(dMs * fs / 1000);
        const double mix = p[P_chorusMix] * Wchorus;
        x = x * (1 - 0.5 * mix) + wet * 0.5 * mix * 1.4;
      }
      // delay
      dlCur += (dlTarget - dlCur) * dlGlide;
      const double echo = dlLine.read(dlCur);
      const double fb = dlHp.process(dlLp.process(echo));
      dlLine.write(x + fb * p[P_delayFeedback] * Wdelay);
      x += echo * p[P_delayMix] * Wdelay;
      // reverb
      if (Wreverb > 1e-4) {
        const double wet = rev.process(revHp.process(x));
        x += wet * p[P_reverbMix] * Wreverb;
      }
      x *= sMaster;
      if (!finite(x)) { x = 0; sick = true; }   // before it can get into a loop or a take
      const double live = x * Wmon;

      // looper
      double loopOut = 0;
      const int st = lState;
      if (st == L_REC) {
        recBuf[recLen++] = (float)x;
        if (targetLen && recLen >= targetLen) finishFirstTake(false);
        else if (recLen >= maxLoop) finishFirstTake(false);
      } else if (st == L_PLAY || st == L_ODUB) {
        const int pos = lPos;
        if (pos == 0 && loopBars > 0 && p[P_loopSync] != 0) this->st.jamSnap();
        for (int k = 0; k < nLayers; k++) loopOut += layerPtr(layerIdx[k])[pos];
        if (st == L_ODUB) curLayer[pos] = (float)(curLayer[pos] + x);
        lPos = pos + 1 >= lLen ? 0 : pos + 1;
      }
      double y = live + loopOut * sLoopLvl;

      // studio (tracks + drums)
      const int64_t stPos = this->st.posNow(); const bool stOn = this->st.stateNow() != 0;
      sKb += (p[P_kbVol] - sKb) * sm;
      const double kbOut = kb.process() * sKb;
      y += this->st.tick(p[P_recSrc] != 0 ? kbOut : x) + kbOut;

      // recorder tap (no click)
      if (recOn) { if (!recRing.push((float)y)) recDropped.fetch_add(1, std::memory_order_relaxed); }

      // hologram levels (post effects, pre click)
      lvlRms += (y * y - lvlRms) * lvlCoef;
      const double bl = lvlBassLp.process(y), hh = lvlHighHp.process(y);
      lvlBass += (bl * bl - lvlBass) * lvlCoef; lvlHigh += (hh * hh - lvlHigh) * lvlCoef;

      // singing into the phone's own mic: recorded above, but kept out of the speaker so it can't howl
      sHush += (p[P_hush] - sHush) * sm;
      y -= live * sHush;

      // metronome
      const bool jam = this->st.jamming();
      if (p[P_metroOn] != 0 || jam || (stOn && stPos < 0)) {
        double beatPos;
        if (stOn) beatPos = (double)stPos / beatLen;
        else if (syncing() && loopBars > 0 && (st == L_PLAY || st == L_ODUB)) {
          const double loopBeats = (double)loopBars * bpb;
          beatPos = lPos / ((double)lLen / loopBeats);
        } else { beatPos = mSample / beatLen; mSample++; }
        const int64_t b = (int64_t)std::floor(beatPos);
        if (b != mLastBeat) {
          mLastBeat = b; beat = (int)(((b % bpb) + bpb) % bpb);
          if (p[P_metroOn] != 0 || !jam) { clickEnv = 1; clickPhase = 0; }
          clickInc = TWO_PI * (beat == 0 ? 1600 : 1000) / fs;
        }
      } else { mSample = 0; mLastBeat = -1; }
      if (clickEnv > 1e-4) {
        y += std::sin(clickPhase) * clickEnv * p[P_metroVol] * 0.5;
        clickPhase += clickInc; clickEnv *= clickDecay;
      }
      // safety limiter
      const double ay = std::fabs(y);
      if (ay > 0.8) y = (y > 0 ? 1 : -1) * (0.8 + 0.2 * std::tanh((ay - 0.8) / 0.2));
      if (!finite(y)) { y = 0; sick = true; }
      if (ay > outPeak) outPeak = std::min(ay, 1.0);
      out[i] = (float)y;
    }
    tunerW.store(tunerWLocal, std::memory_order_release);
    st.endBlock();
    if (sick) heal();

    meterCount += n;
    if (meterCount >= meterEvery) {
      meterCount = 0;
      Meters m;
      m.inPeak = (float)inPeak; m.outPeak = (float)outPeak; m.gate = (float)gGain; m.beat = beat; m.wah = (float)wahU; m.pcIn = (float)pc.midiIn; m.pcNote = (float)pc.target;
      m.loopState = lState; m.pos = lPos; m.len = lLen; m.recLen = recLen; m.layers = nLayers; m.redo = nRedo;
      m.bars = loopBars; m.target = targetLen; m.recording = recOn ? 1 : 0;
      m.stState = st.stateNow(); m.stPos = st.posNow(); m.stRecT = st.recTA.load(); m.stUndo = st.undoT.load() >= 0 ? 1 : 0; m.stDirty = st.dirty.load();
      m.level = (float)std::sqrt(lvlRms); m.bass = (float)std::sqrt(lvlBass); m.high = (float)std::sqrt(lvlHigh);
      mSeq.fetch_add(1, std::memory_order_acq_rel); mData = m; mSeq.fetch_add(1, std::memory_order_release);
      inPeak = 0; outPeak = 0;
    }
  }

  // test access
  int loopState() const { return lState; }
  int loopLen() const { return lLen; }
  int loopPos() const { return lPos; }
  int layerCount() const { return nLayers; }
  int redoCount() const { return nRedo; }
  int bars() const { return loopBars; }
  int targetLength() const { return targetLen; }
  int recordedLength() const { return recLen; }

 public:
  Studio st;
  // neural amp (channel 4). UI thread: swap in a new capture, then free the old one once no callback can hold it
  void setNeural(std::unique_ptr<NeuralAmp> n) { NeuralAmp* old = namA.exchange(n.release()); if (old) { st.waitCallbacks(); delete old; } }
  NeuralAmp* neural() const { return namA.load(); }
  ~Engine() { delete namA.load(); }
  Sampler kb;
  // keyboard note: CMD_KB_NOTE + note * 128 + velocity (0 = off); CMD_KB_ALLOFF releases every key
  static constexpr int CMD_KB_NOTE = 0x10000, CMD_KB_ALLOFF = 0x20000, CMD_TEST_RIFF = 0x30000;
 private:
  double fs;
  double p[P_COUNT];
  std::array<std::atomic<double>, P_COUNT> pending;
  std::atomic<uint32_t> paramVersion{0}; uint32_t seenVersion = 0xffffffff;
  SpscRing<int, 256> cmds;
  std::atomic<uint32_t> mSeq{0}; Meters mData{};
  enum { SLOT_FREE = 0, SLOT_USED = 1, SLOT_DIRTY = 2, SLOT_ZEROING = 3 };
  std::array<std::atomic<int>, MAX_LAYERS> slotState{};

  double sKb = 0.8, sHush = 0;
  double sIn = 1, sPre = 1, sAmpVol = 1, sMaster = 1, sLoopLvl = 1, smooth = 0;
  double W[13] = {1, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0};
  Biquad ocLp; bool ocWas = false; double sOcS = 0, sOcU = 0, sOcD = 1; double wCoef = 0;
  double tIn = 1, gThr = 0, drGain = 1, drLevel = 1, tPre = 1, tStage2 = 1, mix2 = 0, tAmpVol = 1, tMaster = 1;
  double gEnv = 0, gGain = 1; bool gOpen = false; double gRel = 0, gEnvRel = 0, gAtk = 0;
  Biquad drHp, drMid, drLp; TubeStage drStage{0.05};
  Biquad ampHp, ampInter, ampInterHp, toneB, toneM, toneT, toneP; TubeStage ampStage1{0.2}, ampStage2{0.1};
  Biquad cab[7];
  PitchCorrector pc;
  Octaver oc; int64_t testN = 0;
  // a plucked riff used in place of the guitar, to try sounds without playing
  double testRiff() {
    static const double F[8] = {82.41, 98.0, 110.0, 82.41, 164.81, 146.83, 110.0, 98.0};
    const double t = 8 - (double)testN / fs, q = std::fmod(t, 0.5), f = F[(int)(t * 2) & 7]; testN--;
    double v = 0; for (int h = 1; h < 7; h++) v += std::sin(TWO_PI * f * h * q) / h * std::exp(-q * (2 + h));
    return 0.12 * v * std::min(1.0, q * 500) * std::min(1.0, (0.5 - q) * 200);
  }
  std::atomic<NeuralAmp*> namA{nullptr}; double wNam = 0, tNam = 0, sNamIn = 1, tNamIn = 1;
  double swEf = 0, swEs = 0, swG = 1, swTh = 0.003, swInc = 0.0001, swFRel = 0, swSC = 0; long swHold = 0, swHoldN = 1920;
  double wahIc1 = 0, wahIc2 = 0, wahEnv = 0, wahPhase = 0, wahU = 0.5, wahAtk = 0, wahRel = 0, wahSm = 0, wahInc = 0, wahK = 0.1, wahSensMul = 1;
  DelayLine flLine; double flPhase = 0, flInc = 0, flFb = 0;
  DelayLine chLine; double chPhase = 0, chInc = 0;
  DelayLine dlLine; Biquad dlLp, dlHp; double dlCur = 0, dlTarget = 0, dlGlide = 0;
  Reverb rev; Biquad revHp;
  double beatLen = 1;
  int64_t mSample = 0, mLastBeat = -1; double clickEnv = 0, clickPhase = 0, clickInc = 0, clickDecay = 0; int beat = 0;
  // looper
  int maxLoop = 0; std::vector<float> recBuf; std::array<std::vector<float>, MAX_LAYERS> pool;
  int lState = L_EMPTY, lLen = 0, lPos = 0, recLen = 0, targetLen = 0, loopBars = 0;
  int layerIdx[MAX_LAYERS + 1] = {0}; int nLayers = 0;  // index -1 means recBuf (base layer)
  int redoIdx[MAX_LAYERS + 1] = {0}; int nRedo = 0;
  float* curLayer = nullptr;
  bool recOn = false;
  // meters
  double inPeak = 0, outPeak = 0; int meterCount = 0, meterEvery = 1;
  double lvlRms = 0, lvlBass = 0, lvlHigh = 0, lvlCoef = 0.0005; Biquad lvlBassLp, lvlHighHp;
  int tunerWLocal = 0;

  const float* layerPtr(int idx) const { return idx < 0 ? recBuf.data() : pool[idx].data(); }
  bool syncing() const { return p[P_loopSync] != 0 && (p[P_metroOn] != 0 || this->st.jamming()); }
  double barLen() const { return beatLen * clampd((double)((int)p[P_beatsPerBar]), 1, 12); }

  void updateParams() {
    const AmpModel& m = AMP_MODELS[(int)p[P_ampModel] == 3 ? 1 : (int)clampd((double)((int)p[P_ampModel]), 0, 2)];
    tIn = dbToLin(p[P_inputGain]);
    gThr = dbToLin(p[P_gateThresh]);
    drHp.set(Bq::HP, fs, 180, 0.7);
    drMid.set(Bq::PEAK, fs, 720, 0.8, 6);
    drLp.set(Bq::LP, fs, 800 * std::pow(10.0, p[P_driveTone]), 0.7);
    drGain = dbToLin(6 + 34 * p[P_drive]);
    drLevel = dbToLin(-24 + 30 * p[P_driveLevel]);
    ampStage1.setBias(m.bias1); ampStage2.setBias(m.bias2);
    ampHp.set(Bq::HP, fs, m.lead ? 120 : 80, 0.7);
    ampInter.set(Bq::LP, fs, 6500, 0.7);
    ampInterHp.set(Bq::HP, fs, 60, 0.7);
    tNam = (int)p[P_ampModel] == 3 ? 1 : 0; tNamIn = dbToLin(36 * (p[P_ampGain] - 0.5));
    tPre = dbToLin(m.preMax * p[P_ampGain]);
    tStage2 = dbToLin(m.stage2);
    mix2 = m.mix2;
    toneB.set(Bq::LSHELF, fs, 110, 0.7071, p[P_bass]);
    toneM.set(Bq::PEAK, fs, 750, 0.7, p[P_mid]);
    toneT.set(Bq::HSHELF, fs, 2800, 0.7071, p[P_treble]);
    toneP.set(Bq::HSHELF, fs, 5500, 0.7071, p[P_presence]);
    tAmpVol = dbToLin(-38 + 32 * p[P_ampVolume]);
    if ((int)p[P_cabType] == 0) {
      cab[0].set(Bq::HP, fs, 75, 0.7); cab[1].set(Bq::HP, fs, 75, 0.9);
      cab[2].set(Bq::PEAK, fs, 130, 1.4, 3); cab[3].set(Bq::PEAK, fs, 500, 1.0, -2);
      cab[4].set(Bq::PEAK, fs, 2200, 1.2, 3); cab[5].set(Bq::LP, fs, 5800, 0.8); cab[6].set(Bq::LP, fs, 6500, 0.6);
    } else {
      cab[0].set(Bq::HP, fs, 70, 0.7); cab[1].set(Bq::HP, fs, 85, 1.1);
      cab[2].set(Bq::PEAK, fs, 110, 1.6, 5); cab[3].set(Bq::PEAK, fs, 400, 1.0, -3);
      cab[4].set(Bq::PEAK, fs, 2600, 1.4, 4); cab[5].set(Bq::LP, fs, 4600, 0.9); cab[6].set(Bq::LP, fs, 5200, 0.6);
    }
    ocLp.set(Bq::LP, fs, 180 * std::pow(22.0, clampd(p[P_ocTone], 0, 1)), 0.7);
    pc.set(p[P_pcKey], p[P_pcScale], p[P_pcSpeed]);
    swTh = std::pow(10.0, (-20 - 40 * clampd(p[P_swSens], 0, 1)) / 20);
    swInc = 1 / ((0.05 + 1.95 * p[P_swRise] * p[P_swRise]) * fs);
    wahInc = TWO_PI * (0.1 + 5.9 * p[P_wahRate] * p[P_wahRate]) / fs;
    wahK = 1 / (1.5 + 8 * p[P_wahQ]);
    wahSensMul = 2 + 40 * p[P_wahSens] * p[P_wahSens];
    flInc = TWO_PI * (0.05 + 4.95 * p[P_flRate] * p[P_flRate]) / fs;
    flFb = 0.9 * p[P_flRegen];
    chInc = TWO_PI * (0.1 + 4.9 * p[P_chorusRate] * p[P_chorusRate]) / fs;
    const double beatSec = 60.0 / clampd(p[P_bpm], 30, 300);
    const double dSec = p[P_delaySync] > 0 ? beatSec * p[P_delaySync] : p[P_delayTime] / 1000.0;
    dlTarget = clampd(dSec, 0.01, 2.0) * fs;
    dlLp.set(Bq::LP, fs, 1200 * std::pow(10.0, p[P_delayTone]), 0.6);
    dlHp.set(Bq::HP, fs, 120, 0.6);
    rev.set(p[P_reverbSize], p[P_reverbDamp]);
    revHp.set(Bq::HP, fs, 200, 0.6);
    tMaster = dbToLin(p[P_master]);
    beatLen = fs * beatSec;
    const double v8[8] = {p[P_stVol0], p[P_stVol1], p[P_stVol2], p[P_stVol3], p[P_stVol4], p[P_stVol5], p[P_stVol6], p[P_stVol7]};
    kb.setSound((int)p[P_kbSound]);
    st.update(v8, p[P_drVol], p[P_drOn], p[P_swing], (int)p[P_swingMode], (int)p[P_drAud], p[P_stLat], (int)p[P_songBars],
              p[P_stLoop] != 0, (int)p[P_stMute], (int)p[P_stSolo], beatLen, (int)clampd((double)((int)p[P_beatsPerBar]), 1, 12));
  }

  void handleCommand(int c) {
    if (c == CMD_TEST_RIFF) { testN = testN > 0 ? 0 : (int64_t)(8 * fs); return; }
    if (c >= CMD_KB_ALLOFF) { if (p[P_recSrc] != 0) st.logNote(-1, 0, kb.current()); kb.allOff(); return; }
    if (c >= CMD_KB_NOTE) { const int k = c - CMD_KB_NOTE; if (p[P_recSrc] != 0) st.logNote(k / 128, k % 128, kb.current()); kb.note(k / 128, k % 128); return; }
    switch (c) {
      case CMD_LOOP_MAIN: case CMD_LOOP_STOP: case CMD_LOOP_UNDO: case CMD_LOOP_REDO: case CMD_LOOP_CLEAR: loopCommand(c); break;
      case CMD_REC_ON: recOn = true; break;
      case CMD_REC_OFF: recOn = false; break;
      case CMD_METRO_RESET: mSample = 0; mLastBeat = -1; break;
    }
  }

  void releaseSlot(int idx) { if (idx >= 0) slotState[idx].store(SLOT_DIRTY, std::memory_order_release); }
  void loopClear() {
    for (int k = 0; k < nLayers; k++) releaseSlot(layerIdx[k]);
    for (int k = 0; k < nRedo; k++) releaseSlot(redoIdx[k]);
    lState = L_EMPTY; nLayers = 0; nRedo = 0; curLayer = nullptr;
    lLen = 0; lPos = 0; recLen = 0; targetLen = 0; loopBars = 0;
  }
  int claimCleanSlot() {
    for (int sl = 0; sl < MAX_LAYERS; sl++) {
      int expected = SLOT_FREE;
      if (slotState[sl].compare_exchange_strong(expected, SLOT_USED)) return sl;
    }
    return -2;
  }
  void loopCommand(int cmd) {
    const int s = lState;
    if (cmd == CMD_LOOP_MAIN) {
      if (s == L_EMPTY) {
        recLen = 0; targetLen = 0; lState = L_REC;
        if (syncing()) { mSample = 0; mLastBeat = -1; this->st.jamRestart(); }
      } else if (s == L_REC) finishFirstTake(false);
      else if (s == L_PLAY) startOverdub();
      else if (s == L_ODUB) endOverdub();
      else if (s == L_STOP) { lPos = 0; lState = L_PLAY; }
    } else if (cmd == CMD_LOOP_STOP) {
      if (s == L_REC) finishFirstTake(true);
      else if (s == L_PLAY || s == L_ODUB) { if (s == L_ODUB) endOverdub(); lState = L_STOP; }
      else if (s == L_STOP) { lPos = 0; lState = L_PLAY; }
    } else if (cmd == CMD_LOOP_UNDO) {
      if (s == L_ODUB) endOverdub();
      if (nLayers > 1) redoIdx[nRedo++] = layerIdx[--nLayers];
      else if (nLayers == 1 && lState != L_REC) loopClear();
    } else if (cmd == CMD_LOOP_REDO) {
      if (nRedo && lState != L_REC && lState != L_EMPTY) layerIdx[nLayers++] = redoIdx[--nRedo];
    } else if (cmd == CMD_LOOP_CLEAR) {
      loopClear();
    }
  }
  void finishFirstTake(bool immediate) {
    const int rec = recLen;
    if (rec < fs * 0.25) { loopClear(); return; }
    int len = rec;
    if (syncing()) {
      const double bar = barLen();
      const int barsN = std::max(1, (int)std::lround(rec / bar));
      len = (int)std::lround(barsN * bar);
      loopBars = barsN;
      if (len > rec && !immediate) { targetLen = len; return; }
      len = std::min(len, rec);
    } else loopBars = 0;
    lLen = len;
    float* base = recBuf.data();
    const int f = std::min((int)std::floor(fs * 0.004), len >> 2);
    for (int i = 0; i < f; i++) { const double g = (double)i / f; base[i] = (float)(base[i] * g); base[len - 1 - i] = (float)(base[len - 1 - i] * g); }
    nLayers = 1; layerIdx[0] = -1; nRedo = 0;
    lPos = (rec - len) % len;
    targetLen = 0;
    lState = immediate ? L_STOP : L_PLAY;
    if (immediate) lPos = 0;
  }
  void startOverdub() {
    for (int k = 0; k < nRedo; k++) releaseSlot(redoIdx[k]);
    nRedo = 0; // a new overdub discards redo history
    if (nLayers >= MAX_LAYERS) return;  // out of layers: keep playing
    const int slot = claimCleanSlot();  // pre-zeroed by housekeeping()
    if (slot < 0) return;
    curLayer = pool[slot].data();
    layerIdx[nLayers++] = slot;
    lState = L_ODUB;
  }
  void endOverdub() { curLayer = nullptr; lState = L_PLAY; }
};

}  // namespace gfx
