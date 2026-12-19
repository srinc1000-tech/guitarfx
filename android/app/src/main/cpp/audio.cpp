// Brain Jar FX — Oboe full-duplex audio + JNI bridge.
// Input and output run in one callback on the output stream: each callback reads whatever input
// is ready (non-blocking), runs the engine, and writes the result, so latency stays at a couple of
// hardware bursts instead of Chrome's large buffers.
#include <android/log.h>
#include <jni.h>
#include <cstring>
#include <oboe/Oboe.h>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <mutex>
#include <thread>

#include "engine.hpp"

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "BrainJarFX", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "BrainJarFX", __VA_ARGS__)

namespace {

constexpr int kMaxFrames = 8192;

class Duplex : public oboe::AudioStreamDataCallback, public oboe::AudioStreamErrorCallback {
 public:
  std::shared_ptr<oboe::AudioStream> in, out;
  std::unique_ptr<gfx::Engine> engine;
  std::atomic<bool> running{false}, needsRestart{false};
  float inBuf[kMaxFrames] = {0}, scratch[kMaxFrames] = {0};
  int drainCallbacks = 0;
  std::atomic<int> underruns{0};

  oboe::DataCallbackResult onAudioReady(oboe::AudioStream*, void* data, int32_t n) override {
    float* o = static_cast<float*>(data);
    if (n > kMaxFrames) n = kMaxFrames;
    int got = 0;
    if (in) {
      if (drainCallbacks > 0) {  // at start-up, throw away whatever piled up in the input
        drainCallbacks--;
        for (int k = 0; k < 8; k++) { auto r = in->read(scratch, kMaxFrames, 0); if (!r || r.value() == 0) break; }
      }
      // if input has fallen behind (more than two callbacks queued), skip ahead to stay tight
      auto avail = in->getAvailableFrames();
      if (avail && avail.value() > 2 * n) {
        int skip = avail.value() - n;
        while (skip > 0) { auto r = in->read(scratch, std::min(skip, kMaxFrames), 0); if (!r || r.value() <= 0) break; skip -= r.value(); }
      }
      auto r = in->read(inBuf, n, 0);
      got = r ? r.value() : 0;
    }
    if (got < n) { std::memset(inBuf + got, 0, sizeof(float) * (size_t)(n - got)); if (running) underruns++; }
    engine->process(inBuf, o, n);
    return oboe::DataCallbackResult::Continue;
  }
  void onErrorAfterClose(oboe::AudioStream*, oboe::Result err) override {
    LOGE("stream closed: %s", oboe::convertToText(err));
    needsRestart = true;  // e.g. headphones unplugged; the UI thread reopens
  }
};

Duplex g;
std::mutex gLock;
std::thread gWorker;
std::atomic<bool> gWorkerRun{false};
std::vector<float> gRecording;  // filled by the worker thread
std::mutex gRecLock;
std::atomic<bool> gRecActive{false};

void workerLoop() {
  float tmp[4096];
  while (gWorkerRun) {
    {
    std::lock_guard<std::mutex> lk(gLock);  // the engine can be rebuilt by start/restart
    if (g.engine) {
      g.engine->housekeeping();
      int n = 0; float v;
      while (n < 4096 && g.engine->recRing.pop(v)) tmp[n++] = v;
      while (n > 0) {
        if (gRecActive) { std::lock_guard<std::mutex> lk(gRecLock); gRecording.insert(gRecording.end(), tmp, tmp + n); }
        n = 0;
        while (n < 4096 && g.engine->recRing.pop(v)) tmp[n++] = v;
      }
    }
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
  }
}

void closeStreams() {
  g.running = false;
  if (g.out) { g.out->stop(); g.out->close(); g.out.reset(); }
  if (g.in) { g.in->stop(); g.in->close(); g.in.reset(); }
}

bool openStreams() {
  // output first (its callback drives everything), mono float, lowest latency
  oboe::AudioStreamBuilder ob;
  ob.setDirection(oboe::Direction::Output)
      ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
      ->setSharingMode(oboe::SharingMode::Exclusive)
      ->setFormat(oboe::AudioFormat::Float)
      ->setChannelCount(oboe::ChannelCount::Mono)
      ->setUsage(oboe::Usage::Game)
      ->setDataCallback(&g)
      ->setErrorCallback(&g);
  oboe::Result r = ob.openStream(g.out);
  if (r != oboe::Result::OK) { LOGE("output open failed: %s", oboe::convertToText(r)); return false; }
  const int sr = g.out->getSampleRate();

  oboe::AudioStreamBuilder ib;
  ib.setDirection(oboe::Direction::Input)
      ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
      ->setSharingMode(oboe::SharingMode::Exclusive)
      ->setFormat(oboe::AudioFormat::Float)
      ->setChannelCount(oboe::ChannelCount::Mono)
      ->setSampleRate(sr)
      ->setSampleRateConversionQuality(oboe::SampleRateConversionQuality::Medium)
      ->setInputPreset(oboe::InputPreset::VoicePerformance);  // live-performance path: no echo cancel / AGC
  r = ib.openStream(g.in);
  if (r != oboe::Result::OK) {
    LOGE("input open failed: %s", oboe::convertToText(r));
    g.out->close(); g.out.reset();
    return false;
  }
  // smallest safe output buffer: two bursts
  g.out->setBufferSizeInFrames(g.out->getFramesPerBurst() * 2);

  if (!g.engine || (int)g.engine->sampleRate() != sr) {
    // keep current knob settings if the engine is rebuilt at a new rate
    std::unique_ptr<gfx::Engine> e(new gfx::Engine(sr));
    if (g.engine) for (int i = 0; i < gfx::P_COUNT; i++) e->setParam(i, g.engine->getParam(i));
    g.engine = std::move(e);
  }
  g.drainCallbacks = 4;
  g.needsRestart = false;
  if (g.in->requestStart() != oboe::Result::OK || g.out->requestStart() != oboe::Result::OK) {
    LOGE("start failed"); closeStreams(); return false;
  }
  g.running = true;
  LOGI("running at %d Hz, burst %d, out buffer %d", sr, g.out->getFramesPerBurst(), g.out->getBufferSizeInFrames());
  return true;
}

// YIN pitch detection on the latest dry input (same algorithm as the web tuner)
float detectPitch() {
  if (!g.engine) return 0;
  static float x[gfx::Engine::TUNER_N];
  static float d[2048];
  g.engine->copyTuner(x);
  const double fs = g.engine->sampleRate();
  const int Wn = gfx::Engine::TUNER_N / 2;
  const int tauMin = (int)(fs / 1100), tauMax = std::min(Wn - 1, std::min(2047, (int)(fs / 60)));
  double energy = 0; for (int i = 0; i < gfx::Engine::TUNER_N; i++) energy += x[i] * x[i];
  if (std::sqrt(energy / gfx::Engine::TUNER_N) < 0.003) return 0;
  d[0] = 1; double run = 0;
  for (int tau = 1; tau <= tauMax; tau++) {
    double s = 0; for (int i = 0; i < Wn; i++) { const double df = x[i] - x[i + tau]; s += df * df; }
    run += s; d[tau] = run ? (float)(s * tau / run) : 1.f;
  }
  int tau = -1;
  for (int t = tauMin; t <= tauMax; t++) if (d[t] < 0.15f) { while (t + 1 <= tauMax && d[t + 1] < d[t]) t++; tau = t; break; }
  if (tau < 1) return 0;
  const double a = d[tau - 1], b = d[tau], c = tau + 1 <= tauMax ? d[tau + 1] : b;
  const double den = 2 * (a - 2 * b + c);
  const double shift = den != 0 ? (a - c) / den : 0;
  return (float)(fs / (tau + (std::fabs(shift) < 1 ? shift : 0)));
}

bool writeWav(const char* path, const std::vector<float>& data, int sr) {
  FILE* f = std::fopen(path, "wb"); if (!f) return false;
  const uint32_t n = (uint32_t)data.size(), bytes = n * 2;
  auto w32 = [&](uint32_t v) { std::fwrite(&v, 4, 1, f); };
  auto w16 = [&](uint16_t v) { std::fwrite(&v, 2, 1, f); };
  std::fwrite("RIFF", 1, 4, f); w32(36 + bytes); std::fwrite("WAVEfmt ", 1, 8, f);
  w32(16); w16(1); w16(1); w32(sr); w32(sr * 2); w16(2); w16(16);
  std::fwrite("data", 1, 4, f); w32(bytes);
  std::vector<int16_t> pcm(n);
  for (uint32_t i = 0; i < n; i++) { const float s = std::max(-1.f, std::min(1.f, data[i])); pcm[i] = (int16_t)(s < 0 ? s * 32768.f : s * 32767.f); }
  std::fwrite(pcm.data(), 2, n, f);
  std::fclose(f);
  return true;
}

std::string jstr(JNIEnv* env, jstring s) {
  const char* c = env->GetStringUTFChars(s, nullptr); std::string r(c); env->ReleaseStringUTFChars(s, c); return r;
}

}  // namespace

extern "C" {

JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_start(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  if (g.running) return JNI_TRUE;
  const bool ok = openStreams();
  if (ok && !gWorkerRun) { gWorkerRun = true; gWorker = std::thread(workerLoop); }
  return ok ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL Java_com_brainjar_fx_NativeEngine_stop(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  closeStreams();
}

JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_restartIfNeeded(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.needsRestart) return JNI_FALSE;
  closeStreams();
  return openStreams() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL Java_com_brainjar_fx_NativeEngine_setParam(JNIEnv* env, jclass, jstring key, jdouble value) {
  // params are remembered even before the engine exists: create a 48 kHz engine as the holder
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) g.engine.reset(new gfx::Engine(48000));
  g.engine->setParam(gfx::paramIndex(jstr(env, key)), value);
}

JNIEXPORT void JNICALL Java_com_brainjar_fx_NativeEngine_command(JNIEnv*, jclass, jint cmd) {
  std::lock_guard<std::mutex> lk(gLock);
  if (g.engine) g.engine->command(cmd);
}

// [inPeak, outPeak, gate, level, bass, high, beat, loopState, pos, len, recLen, layers, redo, bars, target, recording,
//  sampleRate, latencyMs, running, underruns, wah, pcIn, pcNote]
JNIEXPORT jfloatArray JNICALL Java_com_brainjar_fx_NativeEngine_meters(JNIEnv* env, jclass) {
  float v[23] = {0};
  std::lock_guard<std::mutex> lk(gLock);
  if (g.engine) {
    const gfx::Meters m = g.engine->meters();
    float vals[] = {m.inPeak, m.outPeak, m.gate, m.level, m.bass, m.high, (float)m.beat, (float)m.loopState, (float)m.pos, (float)m.len,
                    (float)m.recLen, (float)m.layers, (float)m.redo, (float)m.bars, (float)m.target, (float)m.recording};
    std::memcpy(v, vals, sizeof(vals));
    v[16] = (float)g.engine->sampleRate();
    v[20] = m.wah; v[21] = m.pcIn; v[22] = m.pcNote;
  }
  if (g.running && g.out && g.in) {
    double lat = 0;
    auto lo = g.out->calculateLatencyMillis(); if (lo) lat += lo.value();
    auto li = g.in->calculateLatencyMillis(); if (li) lat += li.value();
    v[17] = (float)lat;
  }
  v[18] = g.running ? 1.f : 0.f;
  v[19] = (float)g.underruns.load();
  jfloatArray arr = env->NewFloatArray(23);
  env->SetFloatArrayRegion(arr, 0, 23, v);
  return arr;
}

JNIEXPORT jfloat JNICALL Java_com_brainjar_fx_NativeEngine_pitch(JNIEnv*, jclass) { std::lock_guard<std::mutex> lk(gLock); return detectPitch(); }

JNIEXPORT void JNICALL Java_com_brainjar_fx_NativeEngine_startRecording(JNIEnv*, jclass) {
  { std::lock_guard<std::mutex> lk(gRecLock); gRecording.clear(); gRecording.reserve(48000 * 60); }
  gRecActive = true;
  std::lock_guard<std::mutex> lk(gLock);
  if (g.engine) g.engine->command(gfx::CMD_REC_ON);
}

// returns seconds written, or -1
JNIEXPORT jfloat JNICALL Java_com_brainjar_fx_NativeEngine_stopRecording(JNIEnv* env, jclass, jstring path) {
  { std::lock_guard<std::mutex> lk(gLock); if (g.engine) g.engine->command(gfx::CMD_REC_OFF); }
  std::this_thread::sleep_for(std::chrono::milliseconds(80));  // let the worker drain the ring
  gRecActive = false;
  std::vector<float> data;
  { std::lock_guard<std::mutex> lk(gRecLock); data.swap(gRecording); }
  std::lock_guard<std::mutex> lk(gLock);
  if (data.empty() || !g.engine) return -1;
  const int sr = (int)g.engine->sampleRate();
  if (!writeWav(jstr(env, path).c_str(), data, sr)) return -1;
  return (float)data.size() / sr;
}

// returns number of bars (0 = free time), or -1 if the looper is empty
JNIEXPORT jint JNICALL Java_com_brainjar_fx_NativeEngine_exportLoop(JNIEnv* env, jclass, jstring path) {
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) return -1;
  int bars = 0;
  std::vector<float> data = g.engine->exportLoop(&bars);
  if (data.empty()) return -1;
  if (!writeWav(jstr(env, path).c_str(), data, (int)g.engine->sampleRate())) return -1;
  return bars;
}

}  // extern "C"
