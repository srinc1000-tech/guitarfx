// Loboto-Tone keyboard sampler: recorded instrument notes every few keys, pitched to the keys in between,
// at up to three playing strengths and sometimes with alternating takes; held instruments loop seamlessly.  Falls back to the synth while loading.
// Mirrors class Sampler in engine.js (parity-tested).
// Threading: the UI thread loads an instrument once and publishes it with an atomic pointer; it is never freed
// while the engine lives, so voices can keep raw pointers into it.
#pragma once
#include <atomic>
#include <cmath>
#include <cstdint>
#include <vector>

namespace gfx {

constexpr int SMP_VOICES = 16, SMP_NSOUNDS = 6;
static const double SMP_REL[SMP_NSOUNDS] = {0.3, 0.06, 0.35, 0.15, 0.12, 0.45};
static const double SMP_TRIM[SMP_NSOUNDS] = {1.1, 0.26, 0.9, 0.85, 1.4, 1.05};
static const double SMP_VCURVE[SMP_NSOUNDS] = {1.4, 0.3, 1.4, 1.4, 1.2, 1.2};
constexpr double SMP_GAIN = 0.75;

struct SmpNote { int m, v, s, n, ls, le; };   // key, hardest velocity it covers, start, length, loop start, loop end
struct SmpInst { std::vector<int16_t> d; double sr; std::vector<SmpNote> notes; bool multi = false; };

class Sampler {
 public:
  explicit Sampler(double fs_) : fs(fs_), synth(fs_) {
    for (auto& p : inst) p.store(nullptr);
    atkInc = 1 / (0.002 * fs);
  }
  ~Sampler() { if (!borrowed) for (auto& p : inst) delete p.load(); }
  // use the instruments another sampler owns (for replaying keys offline)
  void borrow(const Sampler& o) { borrowed = true; for (int i = 0; i < SMP_NSOUNDS; i++) inst[i].store(o.inst[i].load()); }
  int current() const { return sound; }
  Sampler(const Sampler&) = delete;

  // UI thread: returns false if that sound was already loaded
  bool load(int i, std::vector<int16_t>&& d, double sr, std::vector<SmpNote>&& notes) {
    if (i < 0 || i >= SMP_NSOUNDS || inst[i].load() || notes.empty()) return false;
    auto* I = new SmpInst{std::move(d), sr, std::move(notes)};
    for (const auto& s : I->notes) if (s.v < 127) I->multi = true;
    inst[i].store(I, std::memory_order_release);
    return true;
  }
  bool loaded(int i) const { return i >= 0 && i < SMP_NSOUNDS && inst[i].load() != nullptr; }

  // audio thread
  void setSound(int s) {
    s = s < 0 ? 0 : s > 5 ? 5 : s;
    if (s == sound) return;
    sound = s; for (auto& v : V) v.on = false;
    synth.setSound(s);
  }
  void note(int n, int vel) {
    if (vel <= 0) { noteOff(n); return; }
    const SmpInst* I = inst[sound].load(std::memory_order_acquire);
    if (!I) { synth.note(n, vel); return; }
    const SmpNote* best = &I->notes[0];
    for (const auto& s : I->notes) if (std::abs(s.m - n) < std::abs(best->m - n)) best = &s;
    const int m = best->m; int takes = 0;   // sorted by key, then strength: the softest layer that still covers this velocity
    for (const auto& s : I->notes) if (s.m == m) { best = &s; if (s.v >= vel) break; }
    const int lay = best->v;
    for (const auto& s : I->notes) if (s.m == m && s.v == lay) takes++;
    if (takes > 1) { int k = (int)(rr++ % takes); for (const auto& s : I->notes) if (s.m == m && s.v == lay && k-- == 0) { best = &s; break; } }
    Voice* v = nullptr;
    for (auto& x : V) if (x.on && x.note == n) { v = &x; break; }
    if (!v) for (auto& x : V) if (!x.on) { v = &x; break; }
    if (!v) { v = &V[0]; for (auto& x : V) if (x.age < v->age) v = &x; }
    const double vv = vel / 127.0, fc = I->multi || sound == 1 ? 9000 + 12000 * vv : 1500 + 18000 * vv * vv;
    v->on = true; v->note = n; v->stage = 1; v->env = 0; v->age = ++age;
    v->d = I->d.data(); v->base = best->s; v->n = best->n; v->ls = best->ls; v->le = best->le;
    v->pos = 0; v->step = std::pow(2.0, (n - best->m) / 12.0) * I->sr / fs;
    v->g = std::pow(vv, SMP_VCURVE[sound]) * SMP_GAIN * SMP_TRIM[sound]; v->lpA = std::min(1.0, 1 - std::exp(-TWO_PI * fc / fs)); v->lp = 0;
    v->relC = std::exp(-1 / (SMP_REL[sound] * fs));
  }
  void noteOff(int n) { for (auto& v : V) if (v.on && v.note == n && v.stage < 3) v.stage = 3; synth.noteOff(n); }
  void allOff() { for (auto& v : V) if (v.on) v.stage = 3; synth.allOff(); }

  double process() {
    double out = 0;
    for (int i = 0; i < SMP_VOICES; i++) {
      Voice& v = V[i];
      if (!v.on) continue;
      if (v.stage == 1) { v.env += atkInc; if (v.env >= 1) { v.env = 1; v.stage = 2; } }
      else if (v.stage == 3) { v.env *= v.relC; if (v.env < 1e-4) { v.on = false; continue; } }
      const long j = (long)std::floor(v.pos); const double f = v.pos - j;
      const double xm1 = at(v, j - 1), x0 = at(v, j), x1 = at(v, j + 1), x2 = at(v, j + 2);
      const double c = (x1 - xm1) * 0.5, w = c + (x0 - x1), a = w + (x0 - x1) + (x2 - x0) * 0.5, b = w + a;
      const double y = (((a * f - b) * f + c) * f + x0) * (1.0 / 32768);
      v.lp += (y - v.lp) * v.lpA;
      out += v.lp * v.env * v.g;
      v.pos += v.step;
      if (v.le > 0) { if (v.pos >= v.le) v.pos -= v.le - v.ls; }
      else if (v.pos >= v.n - 2) v.on = false;
    }
    return out + synth.process();
  }

 private:
  bool borrowed = false;
  struct Voice { bool on = false; int note = 0, stage = 0; double env = 0; long age = 0; const int16_t* d = nullptr; int base = 0, n = 0, ls = 0, le = 0; double pos = 0, step = 1, g = 0, lpA = 1, lp = 0, relC = 0; };
  static double at(const Voice& v, long j) {
    if (v.le > 0 && j >= v.le) j -= v.le - v.ls;
    if (j < 0) j = 0; else if (j > v.n - 1) j = v.n - 1;
    return v.d[v.base + j];
  }
  double fs; Synth synth;
  std::atomic<SmpInst*> inst[SMP_NSOUNDS];
  Voice V[SMP_VOICES];
  int sound = 0; long age = 0; unsigned rr = 0; double atkInc;
};

}  // namespace gfx
