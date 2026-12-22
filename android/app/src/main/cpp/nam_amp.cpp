// Neural Amp Modeler playback (NeuralAmpModelerCore, MIT, (c) Steven Atkinson)
#include "neural.hpp"

#include <cstring>
#include <filesystem>
#include <stdexcept>

#include "NAM/get_dsp.h"
#include "NAM/slimmable.h"

namespace gfx {
namespace {
class NamAmp : public NeuralAmp {
 public:
  NamAmp(std::unique_ptr<nam::DSP> m, double fs, bool light) : NeuralAmp(fs), m_(std::move(m)) {
    if (m_->NumInputChannels() != 1 || m_->NumOutputChannels() != 1) throw std::runtime_error("only mono captures are supported");
    slim_ = dynamic_cast<nam::SlimmableModel*>(m_.get());
    if (slim_ && light) slim_->SetSlimmableSize(0.0);
    const double r = m_->GetExpectedSampleRate();
    modelRate = r > 0 ? r : 48000;
    m_->Reset(modelRate, B);   // also settles the model
    // play it a short plucked-string test and even out the level (many files carry no loudness figure)
    float in[B], out[B]; double e = 0; long n = 0; const long N = (long)(modelRate * 0.5);
    for (long s = 0; s + B <= N; s += B) {
      for (int i = 0; i < B; i++) {
        const double t = (s + i) / modelRate, q = std::fmod(t, 0.25), f = t < 0.25 ? 110 : 196; double v = 0;
        for (int h = 1; h < 6; h++) v += std::sin(6.283185307179586 * f * h * q) / h * std::exp(-q * (3 + h));
        in[i] = (float)(0.05 * v * std::min(1.0, q * 500));
      }
      run(in, out);
      for (float v : out) { e += (double)v * v; n++; }
    }
    const double rms = std::sqrt(e / (double)std::max(1L, n));
    gain = (float)std::min(16.0, std::max(0.06, LEVEL / std::max(rms, 1e-6)));
    m_->Reset(modelRate, B);
  }
  bool canSlim() const override { return slim_ != nullptr; }

 protected:
  void run(float* in, float* out) override { NAM_SAMPLE *i = in, *o = out; m_->process(&i, &o, B); }

 private:
  static constexpr double LEVEL = 0.7;   // about as loud as the built-in amps
  std::unique_ptr<nam::DSP> m_; nam::SlimmableModel* slim_ = nullptr;
};
}  // namespace

std::unique_ptr<NeuralAmp> loadNeuralAmp(const std::string& path, double fs, bool light) {
  auto m = nam::get_dsp(std::filesystem::path(path));
  if (!m) throw std::runtime_error("not a NAM capture");
  return std::make_unique<NamAmp>(std::move(m), fs, light);
}
}  // namespace gfx
