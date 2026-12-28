// Neural amp slot: the engine calls tick() per sample; blocks of 32 run through the model (0.67 ms delay).
// The model itself (Neural Amp Modeler Core) lives in nam_amp.cpp behind this interface.
#pragma once
#include <atomic>
#include <chrono>
#include <cmath>
#include <memory>
#include <string>

namespace gfx {

class NeuralAmp {
 public:
  static constexpr int B = 32;
  virtual ~NeuralAmp() = default;
  float tick(float x) {
    in_[k_] = x; const float y = out_[k_];
    if (++k_ == B) {
      k_ = 0;
      const auto t0 = std::chrono::steady_clock::now();
      run(in_, out_);
      const double s = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
      cpu_ += (s * fs_ / B - cpu_) * 0.004;
      load.store((float)cpu_, std::memory_order_relaxed);
      bool bad = false;
      for (float& v : out_) if (!(std::fabs(v) < 1000.f)) { v = 0; bad = true; }   // a broken model can't blow up the output
      sick_ = bad ? sick_ + 1 : 0; if (sick_ == 200) broken.store(true);           // and if it stays broken, the page loads it afresh
    }
    return y;
  }
  virtual bool canSlim() const = 0;
  std::atomic<float> load{0};           // share of one core, 1 = all of it
  std::atomic<bool> broken{false};
  double modelRate = 48000;
  float gain = 1;                       // evens out the loudness of different captures

 protected:
  explicit NeuralAmp(double fs) : fs_(fs) {}
  virtual void run(float* in, float* out) = 0;

 private:
  double fs_, cpu_ = 0; int k_ = 0, sick_ = 0;
  float in_[B] = {0}, out_[B] = {0};
};

// throws std::exception when the file can't be used
std::unique_ptr<NeuralAmp> loadNeuralAmp(const std::string& path, double fs, bool light);

}  // namespace gfx
