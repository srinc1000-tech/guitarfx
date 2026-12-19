// Loboto-Tone keyboard synth: 6 sounds, 10 voices.  Mirrors class Synth in engine.js (parity-tested).
#pragma once
#include <cmath>

namespace gfx {

constexpr int KB_VOICES = 10, KB_NSOUNDS = 6;
static const double KB_GAIN[KB_NSOUNDS] = {0.19, 0.1, 0.2, 0.12, 0.26, 0.09};
static const double ORG_R[6] = {0.5, 1, 1.5, 2, 3, 4}, ORG_A[6] = {0.55, 1, 0.45, 0.5, 0.3, 0.2};

inline double blepSaw(double ph, double dt) {
  double y = 2 * ph - 1;
  if (ph < dt) { const double t = ph / dt; y -= t + t - t * t - 1; }
  else if (ph > 1 - dt) { const double t = (ph - 1) / dt; y -= t * t + t + t + 1; }
  return y;
}

class Synth {
 public:
  struct Voice { bool on = false; int note = 0; double f = 0, vel = 0; int stage = 0; double env = 0; long age = 0; double ph[6] = {0}, pe[3] = {0}, pd[3] = {0}; double ic1 = 0, ic2 = 0; };

  explicit Synth(double fs_) : fs(fs_) { setSound(0, true); }

  void setSound(int s, bool force = false) {
    s = s < 0 ? 0 : s > KB_NSOUNDS - 1 ? KB_NSOUNDS - 1 : s;
    if (s == sound && !force) return;
    sound = s;
    for (auto& v : V) v.on = false;
    const double A[] = {0.002, 0.005, 0.002, 0.008, 0.003, 0.35}, S[] = {1, 1, 1, 0.75, 0.55, 1};
    const double D[] = {1, 1, 1, 0.4, 0.6, 1}, R[] = {0.12, 0.04, 0.15, 0.3, 0.07, 0.5};
    atkInc = 1 / (A[s] * fs); sus = S[s]; decC = d(D[s]); relC = d(R[s]);
  }
  void note(int n, int vel) { if (vel > 0) noteOn(n, vel / 127.0); else noteOff(n); }
  void noteOn(int n, double vel) {
    Voice* v = nullptr;
    for (auto& x : V) if (x.on && x.note == n) { v = &x; break; }
    if (!v) for (auto& x : V) if (!x.on) { v = &x; break; }
    if (!v) { v = &V[0]; for (auto& x : V) if (x.age < v->age) v = &x; }
    const bool fresh = !v->on || v->note != n;
    const double f = 440 * std::pow(2.0, (n - 69) / 12.0);
    v->on = true; v->note = n; v->f = f; v->vel = vel; v->stage = 1; v->age = ++age;
    if (fresh) { v->env = 0; for (double& p : v->ph) p = 0; v->ic1 = 0; v->ic2 = 0; }
    const int s = sound; const double low = std::pow(261.6 / f, 0.5);
    auto set = [&](double a, double b, double c, double e0, double e1, double e2) { v->pd[0] = a; v->pd[1] = b; v->pd[2] = c; v->pe[0] = e0; v->pe[1] = e1; v->pe[2] = e2; };
    if (s == 0) { const double tau = clampd(2.6 * low, 0.35, 7); set(d(tau), d(tau / 2.2), d(tau / 4), 1, 1, 1); }
    else if (s == 1) set(d(0.25), 0, 0, 1, 0, 0);
    else if (s == 2) set(d(0.5), d(0.06), d(clampd(2.2 * std::pow(261.6 / f, 0.4), 0.4, 5)), 1, 1, 1);
    else if (s == 3) set(d(0.4), 0, 0, 1, 0, 0);
    else if (s == 4) set(d(0.15), 0, 0, 1, 0, 0);
    else set(0, 0, 0, 0, 0, 0);
  }
  void noteOff(int n) { for (auto& v : V) if (v.on && v.note == n && v.stage < 3) v.stage = 3; }
  void allOff() { for (auto& v : V) if (v.on) v.stage = 3; }

  double process() {
    const int s = sound;
    lfo += 5.8 / fs; if (lfo >= 1) lfo -= 1;
    const double lfoS = std::sin(TWO_PI * lfo);
    double out = 0;
    for (int i = 0; i < KB_VOICES; i++) {
      Voice& v = V[i];
      if (!v.on) continue;
      if (v.stage == 1) { v.env += atkInc; if (v.env >= 1) { v.env = 1; v.stage = 2; } }
      else if (v.stage == 2) v.env = sus + (v.env - sus) * decC;
      else { v.env *= relC; if (v.env < 1e-4) { v.on = false; continue; } }
      const double f = v.f; double* ph = v.ph; double* pe = v.pe;
      double y = 0;
      if (s == 0) {
        for (int k = 0; k < 6; k++) {
          const int n = k + 1;
          ph[k] += f * n * std::sqrt(1 + 0.0004 * n * n) / fs; if (ph[k] >= 1) ph[k] -= 1;
          const double a = (k == 0 ? 1 : (0.35 + 0.65 * v.vel) / std::pow((double)n, 1.4)) * pe[k < 2 ? 0 : k < 4 ? 1 : 2];
          y += std::sin(TWO_PI * ph[k]) * a;
        }
        pe[0] *= v.pd[0]; pe[1] *= v.pd[1]; pe[2] *= v.pd[2];
        y *= 0.5 + 0.5 * v.vel;
      } else if (s == 1) {
        for (int k = 0; k < 6; k++) { ph[k] += f * ORG_R[k] / fs; if (ph[k] >= 1) ph[k] -= 1; y += std::sin(TWO_PI * ph[k]) * (ORG_A[k] + (k == 4 ? 0.6 * pe[0] : 0)); }
        pe[0] *= v.pd[0];
        y *= 1 + 0.12 * lfoS;
      } else if (s == 2) {
        ph[0] += f / fs; if (ph[0] >= 1) ph[0] -= 1;
        const double idx = (0.4 + 2.2 * v.vel) * pe[0];
        y = std::sin(TWO_PI * ph[0] + idx * std::sin(TWO_PI * ph[0]));
        if (f * 14 < fs * 0.4) { ph[1] += f * 14 / fs; if (ph[1] >= 1) ph[1] -= 1; y += 0.12 * v.vel * pe[1] * std::sin(TWO_PI * ph[1]); }
        y *= pe[2] * (0.4 + 0.6 * v.vel);
        pe[0] *= v.pd[0]; pe[1] *= v.pd[1]; pe[2] *= v.pd[2];
      } else if (s == 3) {
        const double f1 = f * 1.004, f2 = f * 0.996;
        ph[0] += f1 / fs; if (ph[0] >= 1) ph[0] -= 1; ph[1] += f2 / fs; if (ph[1] >= 1) ph[1] -= 1;
        const double x = blepSaw(ph[0], f1 / fs) + blepSaw(ph[1], f2 / fs);
        y = svf(v, x, 200 + f * (1.5 + 10 * v.vel * (0.25 + 0.75 * pe[0])), 1.6);
        pe[0] *= v.pd[0];
      } else if (s == 4) {
        ph[0] += f / fs; if (ph[0] >= 1) ph[0] -= 1; ph[1] += f * 0.5 / fs; if (ph[1] >= 1) ph[1] -= 1;
        double p2 = ph[1] + 0.5; if (p2 >= 1) p2 -= 1;
        const double sq = blepSaw(ph[1], f * 0.5 / fs) - blepSaw(p2, f * 0.5 / fs);
        y = svf(v, blepSaw(ph[0], f / fs) + 0.5 * sq, 60 + f * (1 + 7 * v.vel * pe[0]), 1.2);
        pe[0] *= v.pd[0];
      } else {
        const double vib = 1 + 0.003 * lfoS;
        const double fr[3] = {f * 0.994 * vib, f * vib, f * 1.006 * vib};
        double x = 0;
        for (int k = 0; k < 3; k++) { ph[k] += fr[k] / fs; if (ph[k] >= 1) ph[k] -= 1; x += blepSaw(ph[k], fr[k] / fs); }
        y = svf(v, x, std::min(f * 5 + 300, 7000.0), 0.8);
      }
      out += y * v.env;
    }
    return out * KB_GAIN[s];
  }

 private:
  double d(double t) const { return std::exp(-1 / (t * fs)); }
  static double clampd(double x, double a, double b) { return x < a ? a : x > b ? b : x; }
  double svf(Voice& v, double x, double fc, double q) const {
    const double g = std::tan(M_PI * std::min(fc, fs * 0.42) / fs), k = 1 / q;
    const double a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
    const double v3 = x - v.ic2, v1 = a1 * v.ic1 + a2 * v3, v2 = v.ic2 + a2 * v.ic1 + a3 * v3;
    v.ic1 = 2 * v1 - v.ic1; v.ic2 = 2 * v2 - v.ic2;
    return v2;
  }
  double fs; int sound = -1; long age = 0; double lfo = 0;
  double atkInc = 0, sus = 1, decC = 0, relC = 0;
  Voice V[KB_VOICES];
};

}  // namespace gfx
