// Loboto-Tone octave pedal: polyphonic octave down / up.  Mirrors class Octaver in engine.js (parity-tested).
// The signal is split into 80 narrow complex bands at ~8 kHz; halving or doubling each band's phase moves
// every string's note an octave separately, so chords stay in tune.
#pragma once
#include <cmath>

namespace gfx {

constexpr int OC_N = 80;
constexpr double OC_DN = 0.2, OC_UP = 0.3;

class Octaver {
 public:
  explicit Octaver(double fs) {
    D = (int)std::floor(fs / 8000 + 0.5); if (D < 1) D = 1;
    const double lo = fs / D;
    a1.set(Bq::LP, fs, 2600, 0.541); a2.set(Bq::LP, fs, 2600, 1.307);
    for (int k = 0; k < 2; k++) { i1[k].set(Bq::LP, fs, 3400, 0.541); i2[k].set(Bq::LP, fs, 3400, 1.307); }
    for (int n = 0; n < OC_N; n++) {
      const double f = 480 * std::pow(2.0, 0.027 * n) - 420, f0 = 480 * std::pow(2.0, 0.027 * (n - 1)) - 420, f2 = 480 * std::pow(2.0, 0.027 * (n + 1)) - 420;
      const double r = std::exp(-M_PI * (f2 - f0) * 0.5 * 1.35 / lo), w = TWO_PI * f / lo;
      cr[n] = r * std::cos(w); ci[n] = r * std::sin(w); g[n] = (1 - r) * 2; re[n] = 0; im[n] = 0; s[n] = 1;
    }
  }
  void reset() { for (int n = 0; n < OC_N; n++) { re[n] = 0; im[n] = 0; s[n] = 1; } dn0 = dn1 = up0 = up1 = 0; cnt = 0; for (Biquad* b : {&a1, &a2, &i1[0], &i1[1], &i2[0], &i2[1]}) b->z1 = b->z2 = 0; }
  // writes the octave-down and octave-up signals for this sample
  void process(double x) {
    const double v = a2.process(a1.process(x));
    if (++cnt >= D) {
      cnt = 0;
      double sd = 0, su = 0;
      for (int n = 0; n < OC_N; n++) {
        const double pr = re[n], pi = im[n];
        const double yr = cr[n] * pr - ci[n] * pi + g[n] * v, yi = cr[n] * pi + ci[n] * pr;
        if (yr < 0 && (yi < 0) != (pi < 0)) s[n] = -s[n];   // crossed the branch cut: keep the half angle continuous
        re[n] = yr; im[n] = yi;
        const double a = std::sqrt(yr * yr + yi * yi) + 1e-12;
        sd += s[n] * std::sqrt(a * (a + yr) * 0.5);
        su += (yr * yr - yi * yi) / a;
      }
      dn0 = dn1; dn1 = sd * OC_DN; up0 = up1; up1 = su * OC_UP;
    }
    const double t = (double)cnt / D;
    down = i2[0].process(i1[0].process(dn0 + (dn1 - dn0) * t));
    up = i2[1].process(i1[1].process(up0 + (up1 - up0) * t));
  }
  double down = 0, up = 0;

 private:
  int D = 6, cnt = 0;
  Biquad a1, a2, i1[2], i2[2];
  double cr[OC_N], ci[OC_N], g[OC_N], re[OC_N], im[OC_N], s[OC_N];
  double dn0 = 0, dn1 = 0, up0 = 0, up1 = 0;
};

}  // namespace gfx
