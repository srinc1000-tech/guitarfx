// Loboto-Tone studio: synthesized drum machine + 8-track recorder.
// Mirrors class DrumKit / Studio in engine.js line for line (parity-tested).
// Threading: the audio thread runs tick(); the UI thread allocates and frees track memory,
// swaps drum data (double buffered) and reads buffers for peaks / save / export.
#pragma once
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

namespace gfx {

constexpr int ST_MAX_EV = 8192;   // key presses and releases in one take
struct KeyEv { int w, n, v, s; };  // sample, note (-1 = all off), velocity, sound
struct KeyRegion { int a, b; double vol; std::vector<KeyEv> ev; };
constexpr int ST_TRACKS = 8, DR_INST = 8, DR_STEPS = 16, DR_PATS = 4, DR_MAXBARS = 512, PEAK_BLOCK = 1024;
constexpr double ST_MAX_SEC = 300;
static const char* PEAK_ALPH = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

inline int16_t q16(double v) { v = v > 1 ? 1 : v < -1 ? -1 : v; return (int16_t)std::floor(v * 32767 + 0.5); }

inline double swungStep(int64_t k, double swing, int mode) {
  if (swing <= 0) return (double)k;
  const double r = 0.5 + swing / 6;
  const int64_t span = mode ? 4 : 2;
  const int64_t base = (int64_t)std::floor((double)k / span) * span;
  const double u = (double)(k - base) / span;
  const double v = u < 0.5 ? u * 2 * r : r + (u - 0.5) * 2 * (1 - r);
  return (double)base + v * span;
}

constexpr int DR_VOICES = 14, DR_JAM = 5;   // aud 5: jam beat for the pedal screen, main x3 + fill
static const double DR_SGAIN[DR_INST] = {0.7, 0.62, 0.6, 0.42, 0.42, 0.6, 0.6, 0.55};
static const int JAM_ARR[4] = {0, 0, 0, 1};
struct DrumHit { int i, v, s, n; };
// recorded hits (Virtuosity Drums, CC0): published once by the UI thread, never freed while the studio lives
struct DrumBank { std::vector<int16_t> d; double sr; std::vector<DrumHit> hits[DR_INST * 2]; };

struct DrumKit {
  struct SVoice { bool on = false; int inst = 0, base = 0, n = 0; double pos = 0, step = 1, g = 0, env = 1; bool rel = false; long age = 0; };
  std::atomic<DrumBank*> bankA{nullptr}; const DrumBank* bank = nullptr;
  int rr[DR_INST * 2] = {0}; long vAge = 0; double vRel = 0; SVoice sv[DR_VOICES];
  bool playHit(int inst, double v) {
    const int k = inst * 2 + (v >= 0.99 ? 1 : 0); const auto& list = bank->hits[k];
    if (list.empty()) return false;
    const DrumHit& h = list[(size_t)(rr[k]++) % list.size()];
    for (auto& o : sv) if (o.on && (o.inst == inst || (inst == 3 && o.inst == 4))) o.rel = true;
    SVoice* s = nullptr;
    for (auto& o : sv) if (!o.on) { s = &o; break; }
    if (!s) { s = &sv[0]; for (auto& o : sv) if (o.age < s->age) s = &o; }
    s->on = true; s->inst = inst; s->base = h.s; s->n = h.n; s->pos = 0; s->step = bank->sr / fs; s->g = v * DR_SGAIN[inst] / 32768; s->env = 1; s->rel = false; s->age = ++vAge;
    return true;
  }
  double sampled() {
    double out = 0;
    for (auto& s : sv) {
      if (!s.on) continue;
      if (s.rel) { s.env *= vRel; if (s.env < 1e-3) { s.on = false; continue; } }
      const int j = (int)std::floor(s.pos); const double f = s.pos - j; const int16_t* D = bank->d.data() + s.base + j;
      const double xm = j > 0 ? D[-1] : 0, x0 = D[0], x1 = D[1], x2 = D[2];
      const double c = (x1 - xm) * 0.5, w = c + (x0 - x1), a = w + (x0 - x1) + (x2 - x0) * 0.5, b = w + a;
      out += (((a * f - b) * f + c) * f + x0) * s.g * s.env;
      s.pos += s.step; if (s.pos >= s.n - 3) s.on = false;
    }
    return out;
  }
  double fs; uint32_t seed = 22222;
  double dkA, dkP, dkC, dsT, dsN, dcB, dcT, dhC, dhO, dtA, dtP, dcr;
  Biquad sHp, sLp, cHp, cLp, hHp1, hHp2, crHp;
  double mInc[6], mPh[6] = {0, 0, 0, 0, 0, 0};
  double kA = 0, kP = 0, kC = 0, kPh = 0, sT = 0, sN = 0, sPh1 = 0, sPh2 = 0;
  bool cOn = false; int cCnt = 0; double cV = 0, cB = 0, cT = 0; int c1, c2;
  double hC = 0, hO = 0, cr = 0, tLA = 0, tLP = 0, tLPh = 0, tHA = 0, tHP = 0, tHPh = 0;

  explicit DrumKit(double fs_) : fs(fs_) {
    auto d = [&](double s) { return std::exp(-1.0 / (s * fs)); };
    dkA = d(0.17); dkP = d(0.03); dkC = d(0.0025);
    dsT = d(0.07); dsN = d(0.14); dcB = d(0.007); dcT = d(0.16);
    dhC = d(0.04); dhO = d(0.32); dtA = d(0.2); dtP = d(0.09); dcr = d(1.1);
    sHp.set(Bq::HP, fs, 1500, 0.7); sLp.set(Bq::LP, fs, 9000, 0.7);
    cHp.set(Bq::HP, fs, 900, 1.0); cLp.set(Bq::LP, fs, 2400, 1.0);
    hHp1.set(Bq::HP, fs, 7000, 0.8); hHp2.set(Bq::HP, fs, 7000, 0.8);
    crHp.set(Bq::HP, fs, 4200, 0.7);
    const double mf[6] = {205.3, 304.4, 369.6, 522.7, 540.0, 800.0};
    for (int j = 0; j < 6; j++) mInc[j] = mf[j] * 1.6 / fs;
    vRel = d(0.012);
    c1 = (int)std::floor(0.011 * fs); c2 = (int)std::floor(0.022 * fs);
  }
  double noise() {
    uint32_t x = seed;
    x ^= x << 13; x ^= x >> 17; x ^= x << 5;
    seed = x; return (double)x / 2147483648.0 - 1.0;
  }
  void trigger(int inst, double v) {
    if (bank && playHit(inst, v)) return;
    switch (inst) {
      case 0: kA = v; kP = 1; kC = v; kPh = 0; break;
      case 1: sT = v; sN = v; sPh1 = 0; sPh2 = 0; break;
      case 2: cOn = true; cCnt = 0; cV = v; cT = 0; break;
      case 3: hC = v; hO = 0; break;
      case 4: hO = v; break;
      case 5: tLA = v; tLP = 1; tLPh = 0; break;
      case 6: tHA = v; tHP = 1; tHPh = 0; break;
      case 7: cr = v; break;
    }
  }
  double process() {
    double out = 0;
    if (kA > 1e-4) {
      kPh += (48 + 130 * kP) / fs; if (kPh >= 1) kPh -= 1;
      const double k = std::sin(TWO_PI * kPh) * kA + noise() * kC * 0.25;
      out += std::tanh(1.5 * k) * 0.85;
      kA *= dkA; kP *= dkP; kC *= dkC;
    }
    if (sT > 1e-4 || sN > 1e-4) {
      sPh1 += 185 / fs; if (sPh1 >= 1) sPh1 -= 1;
      sPh2 += 330 / fs; if (sPh2 >= 1) sPh2 -= 1;
      const double tone = (std::sin(TWO_PI * sPh1) * 0.6 + std::sin(TWO_PI * sPh2) * 0.4) * sT;
      const double n = sLp.process(sHp.process(noise())) * sN;
      out += tone * 0.5 + n * 0.9;
      sT *= dsT; sN *= dsN;
    }
    if (cOn) {
      const int t = cCnt;
      if (t == 0 || t == c1 || t == c2) cB = cV;
      if (t == c2) cT = cV * 0.8;
      const double n = cLp.process(cHp.process(noise()));
      out += n * (cB + cT) * 1.6;
      cB *= dcB; cT *= dcT; cCnt = t + 1;
      if (t > c2 && cT < 1e-4) cOn = false;
    }
    if (hC > 1e-4 || hO > 1e-4 || cr > 1e-4) {
      double m = 0;
      for (int j = 0; j < 6; j++) { double ph = mPh[j] + mInc[j]; if (ph >= 1) ph -= 1; mPh[j] = ph; m += ph < 0.5 ? 1 : -1; }
      m /= 6;
      if (hC > 1e-4 || hO > 1e-4) {
        const double h = hHp2.process(hHp1.process(0.6 * m + 0.4 * noise()));
        out += h * (hC + hO) * 1.5;
        hC *= dhC; hO *= dhO;
      }
      if (cr > 1e-4) {
        out += crHp.process(0.5 * m + 0.5 * noise()) * cr * 0.6;
        cr *= dcr;
      }
    }
    if (tLA > 1e-4) {
      tLPh += (92 + 40 * tLP) / fs; if (tLPh >= 1) tLPh -= 1;
      out += std::sin(TWO_PI * tLPh) * tLA * 0.9;
      tLA *= dtA; tLP *= dtP;
    }
    if (tHA > 1e-4) {
      tHPh += (150 + 50 * tHP) / fs; if (tHPh >= 1) tHPh -= 1;
      out += std::sin(TWO_PI * tHPh) * tHA * 0.8;
      tHA *= dtA; tHP *= dtP;
    }
    out *= 0.7;
    return bank ? out + sampled() : out;
  }
};

struct DrumData { uint8_t pat[DR_PATS * DR_INST * DR_STEPS] = {0}; uint8_t arr[DR_MAXBARS]; int nArr = 0; DrumData() { std::memset(arr, 255, sizeof(arr)); } };

enum StCmd : int { ST_PLAY = 1, ST_STOP, ST_REC, ST_SEEK };

class Studio {
 public:
  explicit Studio(double fs_, bool owner = true) : fs(fs_), kit(fs_), owns(owner) {
    maxLen = (int)std::floor(ST_MAX_SEC * fs);
    for (int t = 0; t < ST_TRACKS; t++) { buf[t].store(nullptr); len[t].store(0); g[t] = 0; tg[t] = 0; trk[t] = nullptr; }
    sm = 1 - std::exp(-1 / (0.02 * fs));
    fadeN = (int)std::floor(0.004 * fs);
    dd = &drums[0];
  }
  ~Studio() {
    if (!owns) return;
    delete kit.bankA.load();
    for (int t = 0; t < ST_TRACKS; t++) std::free(buf[t].load());
    std::free(undo.load());
  }
  Studio(const Studio&) = delete;

  // ---------------------------------------------------------------- audio thread
  void update(const double* v8, double drVol, double drOnP, double swingP, int swingModeP, int audP, double latMs,
              int songBars, bool loopP, int muteP, int soloP, double beatLen, int bpb) {
    const double stepLen_ = beatLen / 4;
    if (aud == DR_JAM && stepLen > 1 && stepLen_ != stepLen) pos = (int64_t)std::floor((double)pos * stepLen_ / stepLen);
    if (stepLen_ != stepLen || bpb * 4 != spb || swingP != swing || swingModeP != swingMode || audP != aud) needSync = true;
    stepLen = stepLen_; spb = bpb * 4; barLen = beatLen * bpb;
    swing = swingP; swingMode = swingModeP; aud = audP;
    L = (int)std::floor(std::max(0.0, std::min(500.0, latMs)) * fs / 1000 + 0.5);
    songEnd = std::max(1, std::min(songBars, DR_MAXBARS)) * barLen;
    loop = loopP; mute = muteP; solo = soloP; drOn = drOnP != 0;
    for (int t = 0; t < ST_TRACKS; t++) {
      const bool on = !((mute >> t) & 1) && (!solo || ((solo >> t) & 1));
      tg[t] = on ? v8[t] / 32768 : 0; vols[t] = v8[t];
    }
    drT = (drOn || aud) ? drVol : 0;
  }
  // once per callback: pick up commands, the current drum data and track pointers
  void beginBlock() {
    kit.bank = kit.bankA.load(std::memory_order_acquire);
    dd = &drums[ddActive.load(std::memory_order_acquire)];
    for (int t = 0; t < ST_TRACKS; t++) trk[t] = buf[t].load(std::memory_order_acquire);
    undoP = undo.load(std::memory_order_acquire);
    Cmd2 c; while (cmds.pop(c)) command(c.c, c.a);
  }
  void endBlock() { cbCount.fetch_add(1, std::memory_order_release); stateA.store(state, std::memory_order_relaxed); posA.store(pos, std::memory_order_relaxed); recTA.store(recT, std::memory_order_relaxed); }

  double tick(double x) {
    double out = 0;
    const int st = state;
    if (st != 0) {
      int64_t p = pos;
      if (aud) {
        if ((double)p >= barLen * (aud == DR_JAM ? 4 : 1)) { p = 0; needSync = true; }
      } else if (st == 1 && (double)p >= songEnd) {
        if (loop) { p = 0; needSync = true; } else { state = 0; p = startPos; needSync = true; }
      }
      if (state != 0) {
        if (needSync) sync(p);
        if (p >= 0 && (drOn || aud)) {
          while ((double)p >= nextT) {
            const int64_t k = nextStep, bar = (int64_t)std::floor((double)k / spb);
            const int col = (int)((k - bar * spb) % DR_STEPS);
            const int pi = aud == DR_JAM ? JAM_ARR[bar & 3] : aud ? aud - 1 : (bar < dd->nArr ? dd->arr[bar] : 0);
            if (pi < DR_PATS) {
              const int o = pi * DR_INST * DR_STEPS + col;
              for (int inst = 0; inst < DR_INST; inst++) { const int v = dd->pat[o + inst * DR_STEPS]; if (v) kit.trigger(inst, v == 2 ? 1 : 0.7); }
            }
            nextStep = k + 1; nextT = stepTime(k + 1);
          }
        }
        if (p >= 0 && !aud) {
          for (int t = 0; t < ST_TRACKS; t++) {
            const double tgt = (st == 2 && t == recT && p >= recStart) ? 0 : tg[t];
            g[t] += (tgt - g[t]) * sm;
            const int16_t* B = trk[t];
            if (B && p < len[t].load(std::memory_order_relaxed) && g[t] > 1e-9) out += B[p] * g[t];
          }
        }
        if (st == 2) {
          const int64_t w = p - L;
          if (w >= recStart) {
            if (w >= maxLen) { finishTake(); state = 1; }
            else {
              int16_t* B = trk[recT];
              if (B && undoP) {
                const int16_t old = B[w];
                if (recA < 0) recA = w;
                undoP[w] = old;
                const int64_t i = w - recA;
                const double v = i < fadeN ? old / 32768.0 * (1 - (double)i / fadeN) + x * ((double)i / fadeN) : x;
                B[w] = q16(v); recB = w + 1;
              }
            }
          }
        }
        pos = p + 1;
      } else pos = p;
    }
    drG += (drT - drG) * sm;
    out += kit.process() * drG;
    return out;
  }

  void logNote(int n, int vel, int sound) { if (state == 2 && evN < ST_MAX_EV) evs[evN++] = KeyEv{(int)(pos - L), n, vel, sound}; }
  bool jamming() const { return aud == DR_JAM && state == 1; }
  void jamRestart() { if (jamming()) { pos = 0; needSync = true; } }
  void jamSnap() {   // the looper is at its start: put the beat on the nearest bar line
    if (!jamming()) return;
    const int64_t np = (int64_t)std::floor(std::floor((double)pos / barLen + 0.5) * barLen + 0.5);
    if (std::fabs((double)(np - pos)) > stepLen * 0.5) needSync = true;
    pos = np;
  }

  // ---------------------------------------------------------------- UI thread
  bool drumsLoaded() const { return kit.bankA.load() != nullptr; }
  bool loadDrums(std::vector<int16_t>&& d, double sr, const std::vector<DrumHit>& hits) {
    if (drumsLoaded() || hits.empty()) return false;
    auto* b = new DrumBank(); b->d = std::move(d); b->sr = sr;
    for (const auto& h : hits)
      if (h.i >= 0 && h.i < DR_INST && h.s >= 0 && h.n > 4 && (size_t)h.s + (size_t)h.n <= b->d.size()) b->hits[h.i * 2 + (h.v == 2 ? 1 : 0)].push_back(h);
    kit.bankA.store(b, std::memory_order_release);
    return true;
  }
  struct Cmd2 { int c; int a; };
  void post(int c, int a = 0) { cmds.push(Cmd2{c, a}); }
  void alloc(int t) {
    if (t < 0 || t >= ST_TRACKS) return;
    if (!buf[t].load()) buf[t].store((int16_t*)std::calloc((size_t)maxLen, 2), std::memory_order_release);
    if (!undo.load()) undo.store((int16_t*)std::calloc((size_t)maxLen, 2), std::memory_order_release);
  }
  void waitCallbacks() {   // returns once any callback that might hold old pointers has finished
    const uint32_t c0 = cbCount.load(std::memory_order_acquire);
    for (int i = 0; i < 40; i++) {
      if (cbCount.load(std::memory_order_acquire) - c0 >= 2) return;
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
  }
  bool clearTrack(int t) {
    if (t < 0 || t >= ST_TRACKS) return false;
    if (stateA.load() == 2 && recTA.load() == t) return false;
    int16_t* old = buf[t].exchange(nullptr);
    len[t].store(0);
    if (undoT.load() == t) undoT.store(-1);
    if (old) { waitCallbacks(); std::free(old); }
    return true;
  }
  bool undoTake() {
    const int t = undoT.load();
    if (stateA.load() != 0 || t < 0) return false;
    int16_t* B = buf[t].load(); int16_t* U = undo.load();
    if (!B || !U) return false;
    std::memcpy(B + undoA, U + undoA, sizeof(int16_t) * (size_t)(undoB - undoA));
    len[t].store(undoLen); dirty.fetch_or(1 << t); undoT.store(-1);
    return true;
  }
  void setDrums(const uint8_t* pat, int patN, const uint8_t* arr, int n) {
    const int idx = 1 - ddActive.load();
    DrumData& d = drums[idx];
    std::memcpy(d.pat, pat, std::min(patN, (int)sizeof(d.pat)));
    std::memset(d.arr, 255, sizeof(d.arr));
    d.nArr = std::min(n, DR_MAXBARS);
    std::memcpy(d.arr, arr, (size_t)d.nArr);
    ddActive.store(idx, std::memory_order_release);
    waitCallbacks();   // the old copy is now free to overwrite next time
  }
  std::string peaks(int t, int from) const {
    std::string s;
    if (t < 0 || t >= ST_TRACKS) return s;
    const int16_t* B = buf[t].load(); const int L_ = len[t].load();
    if (!B) return s;
    const int n = (L_ + PEAK_BLOCK - 1) / PEAK_BLOCK;
    for (int b = std::max(0, from); b < n; b++) {
      int m = 0; const int e = std::min(L_, (b + 1) * PEAK_BLOCK);
      for (int i = b * PEAK_BLOCK; i < e; i++) { const int a = B[i] < 0 ? -B[i] : B[i]; if (a > m) m = a; }
      s += PEAK_ALPH[std::min(63, (int)std::floor(std::sqrt(m / 32768.0) * 64))];
    }
    return s;
  }
  // replace the tracks with loaded data (call while stopped)
  void loadTrack(int t, const int16_t* src, int n, int sr) {
    int16_t* B = nullptr; int outN = 0;
    if (src && n > 0) {
      B = (int16_t*)std::calloc((size_t)maxLen, 2);
      if ((double)sr == fs) { outN = std::min(n, maxLen); std::memcpy(B, src, sizeof(int16_t) * (size_t)outN); }
      else {
        const double ratio = sr / fs; outN = std::min(maxLen, (int)std::floor((n - 1) / ratio));
        for (int i = 0; i < outN; i++) { const double x = i * ratio; const int j = (int)std::floor(x); const double f = x - j; B[i] = (int16_t)std::floor(src[j] * (1 - f) + src[j + 1] * f + 0.5); }
      }
    }
    len[t].store(0);
    int16_t* old = buf[t].exchange(B);
    len[t].store(outN);
    if (old) { waitCallbacks(); std::free(old); }
  }
  void resetAfterLoad() { undoT.store(-1); dirty.store(0); post(ST_SEEK, 0); }
  // the keys played during the last take
  std::string takeNotes() const {
    const int t = takeT.load(std::memory_order_acquire);
    if (t < 0) return "null";
    std::string o = "{\"t\":" + std::to_string(t) + ",\"a\":" + std::to_string(takeA) + ",\"b\":" + std::to_string(takeB) + ",\"ev\":[";
    for (int i = 0; i < takeN; i++) o += (i ? ",[" : "[") + std::to_string(evs[i].w) + "," + std::to_string(evs[i].n) + "," + std::to_string(evs[i].v) + "," + std::to_string(evs[i].s) + "]";
    return o + "]}";
  }
  // Play noted-down keys again onto a track; one undo step for all regions
  bool playKeys(int t, const std::vector<KeyRegion>& regions, const Sampler& live, bool keep = false) {   // keep: part of the take just recorded, so Undo takes back both
    if (t < 0 || t >= ST_TRACKS || stateA.load() == 2 || regions.empty()) return false;
    int16_t* B = buf[t].load(); if (!B) return false;
    alloc(t); int16_t* U = undo.load(); if (!U) return false;
    int A = maxLen, Z = 0;
    for (const auto& r : regions) { A = std::min(A, std::max(0, r.a)); Z = std::max(Z, std::min(maxLen, r.b)); }
    if (Z <= A) return false;
    const int curLen = len[t].load(); int oldLen = curLen;
    auto save = [&](int a, int b) { std::memcpy(U + a, B + a, sizeof(int16_t) * (size_t)(b - a)); };
    if (keep && undoT.load() == t) {
      oldLen = undoLen;
      if (A < undoA) save(A, undoA); else A = undoA;
      if (Z > undoB) save(undoB, Z); else Z = undoB;
    } else save(A, Z);
    undoT.store(-1);
    for (const auto& r : regions) {
      Sampler kb(fs); kb.borrow(live);
      const int a = std::max(0, r.a), b = std::min(maxLen, r.b), f = std::min(fadeN, (b - a) >> 1); size_t k = 0;
      for (int i = r.ev.empty() ? a : std::min(a, r.ev[0].w); i < b; i++) {
        while (k < r.ev.size() && r.ev[k].w <= i) { const KeyEv& e = r.ev[k++]; kb.setSound(e.s); if (e.n < 0) kb.allOff(); else kb.note(e.n, e.v); }
        const double y = kb.process() * r.vol; if (i < a) continue;
        const double gm = f > 0 ? std::min(1.0, std::min((double)(i - a) / f, (double)(b - i) / f)) : 1;
        B[i] = q16(gm < 1 ? U[i] / 32768.0 * (1 - gm) + y * gm : y);
      }
    }
    if (Z > curLen) len[t].store(Z);
    undoA = A; undoB = Z; undoLen = oldLen; dirty.fetch_or(1 << t); undoT.store(t, std::memory_order_release);
    return true;
  }
  // offline mixdown of the whole song plus a 2 s tail; only: one track alone (0..7) or the drums alone (8), at the level it has in the mix
  std::vector<float> render(int only = -1) const {
    Studio r(fs, false);
    for (int t = 0; t < ST_TRACKS; t++) { r.buf[t].store(buf[t].load()); r.len[t].store(len[t].load()); r.tg[t] = tg[t]; r.g[t] = tg[t]; }
    r.drums[0] = drums[ddActive.load()]; r.ddActive.store(0);
    r.stepLen = stepLen; r.barLen = barLen; r.spb = spb; r.songEnd = songEnd; r.swing = swing; r.swingMode = swingMode;
    r.drOn = drOn; r.mute = mute; r.solo = solo; r.drT = drT; r.drG = drT; r.aud = 0; r.loop = false; r.L = 0;
    r.kit.bankA.store(kit.bankA.load());   // borrowed: r does not own it
    if (only >= 0) {
      r.mute = r.solo = 0;
      for (int t = 0; t < ST_TRACKS; t++) r.tg[t] = r.g[t] = t == only ? vols[t] / 32768 : 0;
      r.drOn = only == ST_TRACKS && drOn; r.drT = r.drG = r.drOn ? drT : 0;
    }
    r.beginBlock();
    r.state = 1; r.pos = 0; r.startPos = 0; r.needSync = true;
    const int n = (int)std::floor(songEnd) + (int)std::floor(2 * fs);
    std::vector<float> out((size_t)n);
    for (int i = 0; i < n; i++) {
      double y = r.tick(0); const double ay = std::fabs(y);
      if (ay > 0.8 && only < 0) y = (y > 0 ? 1 : -1) * (0.8 + 0.2 * std::tanh((ay - 0.8) / 0.2));
      out[(size_t)i] = (float)y;
    }
    return out;
  }

  // shared state
  std::atomic<int16_t*> buf[ST_TRACKS]; std::atomic<int> len[ST_TRACKS];
  std::atomic<int16_t*> undo{nullptr};
  std::atomic<int> undoT{-1}, dirty{0}, stateA{0}, recTA{-1};
  std::atomic<int64_t> posA{0};
  std::atomic<uint32_t> cbCount{0};
  int undoA = 0, undoB = 0, undoLen = 0;   // written by the audio thread before undoT is published
  int maxLen;

  // test access
  int stateNow() const { return state; }
  int64_t posNow() const { return pos; }

 private:
  double stepTime(int64_t k) const { return swungStep(k, swing, swingMode) * stepLen; }
  void sync(int64_t p) {
    int64_t k = p <= 0 ? 0 : (int64_t)std::floor((double)p / stepLen);
    while (k > 0 && stepTime(k - 1) >= (double)p) k--;
    while (stepTime(k) < (double)p) k++;
    nextStep = k; nextT = stepTime(k); needSync = false;
  }
  void command(int c, int a) {
    const int s = state;
    if (c == ST_PLAY) {
      if (s == 0) { startPos = pos; state = 1; needSync = true; }
    } else if (c == ST_STOP) {
      if (s == 2) finishTake();
      if (s != 0) { state = 0; pos = startPos; } else { pos = 0; startPos = 0; }
      needSync = true;
    } else if (c == ST_REC) {
      if (s == 2) { finishTake(); state = 1; return; }
      const int t = a;
      if (t < 0 || t >= ST_TRACKS || !trk[t] || !undoP) return;
      evN = 0; takeT.store(-1); recT = t; recA = -1; recB = 0; recOldLen = len[t].load();
      undoT.store(-1);
      if (s == 0) {
        startPos = pos; recStart = pos;
        pos = pos - (int64_t)std::floor(barLen + 0.5);
        needSync = true;
      } else recStart = pos;
      state = 2;
    } else if (c == ST_SEEK) {
      if (s != 2) { pos = std::max(0, a); if (s == 0) startPos = pos; needSync = true; }
    }
  }
  void finishTake() {
    const int t = recT;
    if (t >= 0 && recA >= 0 && trk[t] && undoP) {
      int16_t* B = trk[t]; const int16_t* U = undoP;
      const int f = (int)std::min<int64_t>(fadeN, recB - recA);
      for (int i = 0; i < f; i++) {
        const int64_t idx = recB - f + i; const double gm = (double)(i + 1) / f;
        B[idx] = q16(B[idx] / 32768.0 * (1 - gm) + U[idx] / 32768.0 * gm);
      }
      undoA = (int)recA; undoB = (int)recB; undoLen = recOldLen;
      if (recB > len[t].load()) len[t].store((int)recB);
      dirty.fetch_or(1 << t);
      undoT.store(t, std::memory_order_release);
      takeA = (int)recA; takeB = (int)recB; takeN = evN; takeT.store(t, std::memory_order_release);
    }
    recT = -1; recA = -1;
  }

  double fs;
  DrumKit kit;
  bool owns;
  DrumData drums[2]; std::atomic<int> ddActive{0}; const DrumData* dd;
  SpscRing<Cmd2, 64> cmds;
  int16_t* trk[ST_TRACKS]; int16_t* undoP = nullptr;
  int state = 0; int64_t pos = 0, startPos = 0;
  KeyEv evs[ST_MAX_EV]; int evN = 0; int takeA = 0, takeB = 0, takeN = 0; std::atomic<int> takeT{-1}; double vols[ST_TRACKS] = {0};
  int recT = -1; int64_t recStart = 0, recA = -1, recB = 0; int recOldLen = 0;
  double g[ST_TRACKS], tg[ST_TRACKS], drG = 0, drT = 0, sm;
  int64_t nextStep = 0; double nextT = 0; bool needSync = true;
  int fadeN;
  double stepLen = 1, barLen = 1, songEnd = 1, swing = 0; int spb = 16, L = 0, swingMode = 0, aud = 0, mute = 0, solo = 0;
  bool loop = false, drOn = true;
};

}  // namespace gfx
