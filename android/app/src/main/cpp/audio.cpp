// Brain Jar FX — Oboe full-duplex audio + JNI bridge.
// Input and output run in one callback on the output stream: each callback reads whatever input
// is ready (non-blocking), runs the engine, and writes the result, so latency stays at a couple of
// hardware bursts instead of Chrome's large buffers.
#include <sched.h>
#include <unistd.h>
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
#include "ogg.hpp"

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "BrainJarFX", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "BrainJarFX", __VA_ARGS__)

namespace {

constexpr int kMaxFrames = 8192;

int64_t nowMs() { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count(); }
// numbers too small to hear (fading echoes) are slow to calculate with: treat them as zero on the audio thread
void flushTiny() {
#if defined(__aarch64__)
  uint64_t v; __asm__ __volatile__("mrs %0, fpcr" : "=r"(v)); v |= (1ull << 24); __asm__ __volatile__("msr fpcr, %0" : : "r"(v));
#elif defined(__arm__)
  uint32_t v; __asm__ __volatile__("vmrs %0, fpscr" : "=r"(v)); v |= (1u << 24); __asm__ __volatile__("vmsr fpscr, %0" : : "r"(v));
#endif
}

// Phones pair a few fast cores with many slow ones and tend to park light audio work on the slow ones,
// where a neural amp can take ten times as long.  Ask for the fast ones; harmless if refused.
void preferFastCores() {
  long best = 0, freq[CPU_SETSIZE] = {0}; const int n = std::min((int)sysconf(_SC_NPROCESSORS_CONF), (int)CPU_SETSIZE);
  for (int i = 0; i < n; i++) {
    char p[96]; std::snprintf(p, sizeof p, "/sys/devices/system/cpu/cpu%d/cpufreq/cpuinfo_max_freq", i);
    if (FILE* f = std::fopen(p, "r")) { if (std::fscanf(f, "%ld", &freq[i]) != 1) freq[i] = 0; std::fclose(f); best = std::max(best, freq[i]); }
  }
  cpu_set_t set; CPU_ZERO(&set); int c = 0;
  for (int i = 0; i < n; i++) if (best > 0 && freq[i] >= best * 0.95) { CPU_SET(i, &set); c++; }
  if (c > 0 && c < n) { const int r = sched_setaffinity(0, sizeof set, &set); LOGI("audio on %d fast cores of %d: %s", c, n, r ? "refused" : "ok"); }
}

class Duplex : public oboe::AudioStreamDataCallback, public oboe::AudioStreamErrorCallback {
 public:
  std::shared_ptr<oboe::AudioStream> in, out;
  std::unique_ptr<gfx::Engine> engine;
  std::atomic<bool> running{false}, needsRestart{false};
  float inBuf[kMaxFrames] = {0}, scratch[kMaxFrames] = {0};
  int drainCallbacks = 0;
  std::atomic<int> underruns{0};
  std::atomic<int64_t> beatMs{0}, inMs{0};   // when the sound last ran, and when the guitar input last delivered

  std::atomic<int> tid{0};
  oboe::DataCallbackResult onAudioReady(oboe::AudioStream*, void* data, int32_t n) override {
    const int me = gettid();
    if (tid.load(std::memory_order_relaxed) != me) { tid = me; preferFastCores(); flushTiny(); }
    const int64_t now = nowMs(); beatMs.store(now, std::memory_order_relaxed);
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
      if (got > 0) inMs.store(now, std::memory_order_relaxed);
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
// the external input to use (wired jack, USB audio). 0 = none. The phone's own microphone is only opened when the user picks it
int gInId = 0;
// where the sound comes out: 0 = wherever Android sends it (headphones or adapter when plugged in), else a device (the phone's speaker)
int gOutId = 0;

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
  if (gOutId > 0) ob.setDeviceId(gOutId);
  oboe::Result r = ob.openStream(g.out);
  if (r != oboe::Result::OK && gOutId > 0) {   // the speaker may refuse the exclusive path, or be refused altogether
    LOGE("speaker open failed: %s", oboe::convertToText(r));
    ob.setSharingMode(oboe::SharingMode::Shared); r = ob.openStream(g.out);
    if (r != oboe::Result::OK) { ob.setDeviceId(oboe::kUnspecified); r = ob.openStream(g.out); }
  }
  if (r != oboe::Result::OK) { LOGE("output open failed: %s", oboe::convertToText(r)); return false; }
  const int sr = g.out->getSampleRate();

  // input: only an external device the app picked by id; without one, run output-only (silence in)
  if (gInId > 0) {
  oboe::AudioStreamBuilder ib;
  ib.setDirection(oboe::Direction::Input)
      ->setDeviceId(gInId)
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
    g.in.reset();
  } else if (g.in->getDeviceId() != gInId) {   // routed somewhere else (e.g. the built-in mic): refuse it
    LOGE("input routed to device %d instead of %d; not using it", g.in->getDeviceId(), gInId);
    g.in->close(); g.in.reset();
  }
  }
  // smallest safe output buffer: two bursts
  g.out->setBufferSizeInFrames(g.out->getFramesPerBurst() * 2);
  g.out->setPerformanceHintEnabled(true);   // lets Android raise the clock when the audio needs it

  if (!g.engine || (int)g.engine->sampleRate() != sr) {
    // keep current knob settings if the engine is rebuilt at a new rate
    std::unique_ptr<gfx::Engine> e(new gfx::Engine(sr));
    if (g.engine) for (int i = 0; i < gfx::P_COUNT; i++) e->setParam(i, g.engine->getParam(i));
    g.engine = std::move(e);
  }
  g.drainCallbacks = 4;
  g.needsRestart = false;
  if ((g.in && g.in->requestStart() != oboe::Result::OK) || g.out->requestStart() != oboe::Result::OK) {
    LOGE("start failed"); closeStreams(); return false;
  }
  g.beatMs = g.inMs = nowMs();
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

JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_start(JNIEnv*, jclass, jint inputId, jint outputId) {
  std::lock_guard<std::mutex> lk(gLock);
  if (g.running && inputId == gInId && outputId == gOutId) return JNI_TRUE;
  if (g.running) closeStreams();   // the input or output device changed
  gInId = inputId; gOutId = outputId;
  const bool ok = openStreams();
  if (ok && !gWorkerRun) { gWorkerRun = true; gWorker = std::thread(workerLoop); }
  return ok ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_hasInput(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  return g.running && g.in ? JNI_TRUE : JNI_FALSE;
}

// the device the sound really goes to right now (0 = not running)
JNIEXPORT jint JNICALL Java_com_brainjar_fx_NativeEngine_outputId(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  return g.running && g.out ? g.out->getDeviceId() : 0;
}

JNIEXPORT void JNICALL Java_com_brainjar_fx_NativeEngine_stop(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  closeStreams();
}

// 0 fine, 1 the sound stopped, 2 the guitar input stopped delivering, 3 Android closed the stream, 4 not open
JNIEXPORT jint JNICALL Java_com_brainjar_fx_NativeEngine_health(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  if (g.needsRestart) return 3;
  if (!g.running) return 4;
  const int64_t t = nowMs();
  if (t - g.beatMs.load() > 1500) return 1;
  if (g.in && t - g.inMs.load() > 2500) return 2;
  return 0;
}

// close and open again (loops, songs and knobs stay)
JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_reopen(JNIEnv*, jclass, jint inputId, jint outputId) {
  std::lock_guard<std::mutex> lk(gLock);
  closeStreams(); gInId = inputId; gOutId = outputId;
  const bool ok = openStreams();
  if (ok && !gWorkerRun) { gWorkerRun = true; gWorker = std::thread(workerLoop); }
  return ok ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL Java_com_brainjar_fx_NativeEngine_heals(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  return g.engine ? g.engine->heals.load() : 0;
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
  float v[36] = {0};
  std::lock_guard<std::mutex> lk(gLock);
  if (g.engine) {
    const gfx::Meters m = g.engine->meters();
    float vals[] = {m.inPeak, m.outPeak, m.gate, m.level, m.bass, m.high, (float)m.beat, (float)m.loopState, (float)m.pos, (float)m.len,
                    (float)m.recLen, (float)m.layers, (float)m.redo, (float)m.bars, (float)m.target, (float)m.recording};
    std::memcpy(v, vals, sizeof(vals));
    v[16] = (float)g.engine->sampleRate();
    v[20] = m.wah; v[21] = m.pcIn; v[22] = m.pcNote;
    // studio: [23] state, [24] pos, [25..32] track lengths, [33] undo, [34] recT, [35] dirty
    v[23] = (float)m.stState; v[24] = (float)m.stPos;
    for (int t = 0; t < gfx::ST_TRACKS; t++) v[25 + t] = (float)g.engine->st.len[t].load();
    v[33] = (float)m.stUndo; v[34] = (float)m.stRecT; v[35] = (float)m.stDirty;
  }
  if (g.running && g.out && g.in) {
    double lat = 0;
    auto lo = g.out->calculateLatencyMillis(); if (lo) lat += lo.value();
    auto li = g.in->calculateLatencyMillis(); if (li) lat += li.value();
    v[17] = (float)lat;
  }
  v[18] = g.running ? 1.f : 0.f;
  v[19] = (float)g.underruns.load();
  jfloatArray arr = env->NewFloatArray(36);
  env->SetFloatArrayRegion(arr, 0, 36, v);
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

// ---------------------------------------------------------------- studio
// cmd: 1 play, 2 stop, 3 rec (arg = track), 4 seek (arg = sample), 5 clear (arg = track), 6 undo
JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_studioCmd(JNIEnv*, jclass, jint cmd, jint arg) {
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) return JNI_FALSE;
  gfx::Studio& st = g.engine->st;
  switch (cmd) {
    case 1: st.post(gfx::ST_PLAY); return JNI_TRUE;
    case 2: st.post(gfx::ST_STOP); return JNI_TRUE;
    case 3: if (st.stateA.load() != 2) st.alloc(arg); st.post(gfx::ST_REC, arg); return JNI_TRUE;
    case 4: st.post(gfx::ST_SEEK, arg); return JNI_TRUE;
    case 5: return st.clearTrack(arg) ? JNI_TRUE : JNI_FALSE;
    case 6: return st.undoTake() ? JNI_TRUE : JNI_FALSE;
  }
  return JNI_FALSE;
}

JNIEXPORT void JNICALL Java_com_brainjar_fx_NativeEngine_studioDrums(JNIEnv* env, jclass, jbyteArray pat, jbyteArray arr) {
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) g.engine.reset(new gfx::Engine(48000));
  const int pn = env->GetArrayLength(pat), an = env->GetArrayLength(arr);
  std::vector<uint8_t> P((size_t)pn), A((size_t)std::max(an, 1));
  env->GetByteArrayRegion(pat, 0, pn, (jbyte*)P.data());
  if (an) env->GetByteArrayRegion(arr, 0, an, (jbyte*)A.data());
  g.engine->st.setDrums(P.data(), pn, A.data(), an);
}

JNIEXPORT jstring JNICALL Java_com_brainjar_fx_NativeEngine_studioPeaks(JNIEnv* env, jclass, jint t, jint from) {
  std::lock_guard<std::mutex> lk(gLock);
  return env->NewStringUTF(g.engine ? g.engine->st.peaks(t, from).c_str() : "");
}

// writes t0.pcm..t7.pcm (16-bit mono, native byte order) into dir; returns the sample rate
JNIEXPORT jint JNICALL Java_com_brainjar_fx_NativeEngine_studioSave(JNIEnv* env, jclass, jstring dirJ, jboolean all) {
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) return -1;
  gfx::Studio& st = g.engine->st;
  const std::string dir = jstr(env, dirJ);
  const int dirty = st.dirty.exchange(0);
  for (int t = 0; t < gfx::ST_TRACKS; t++) {
    const std::string path = dir + "/t" + std::to_string(t) + ".pcm";
    const int n = st.len[t].load(); const int16_t* B = st.buf[t].load();
    if (!B || n <= 0) { std::remove(path.c_str()); continue; }
    if (!all && !((dirty >> t) & 1)) continue;
    FILE* f = std::fopen(path.c_str(), "wb"); if (!f) { st.dirty.fetch_or(1 << t); continue; }
    std::fwrite(B, 2, (size_t)n, f); std::fclose(f);
  }
  return (jint)g.engine->sampleRate();
}

// loads t0.pcm..t7.pcm recorded at rate sr (stop the transport first); returns tracks loaded
JNIEXPORT jint JNICALL Java_com_brainjar_fx_NativeEngine_studioLoad(JNIEnv* env, jclass, jstring dirJ, jint sr) {
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) return -1;
  gfx::Studio& st = g.engine->st;
  const std::string dir = jstr(env, dirJ);
  int loaded = 0;
  for (int t = 0; t < gfx::ST_TRACKS; t++) {
    const std::string path = dir + "/t" + std::to_string(t) + ".pcm";
    std::vector<int16_t> data;
    if (FILE* f = std::fopen(path.c_str(), "rb")) {
      std::fseek(f, 0, SEEK_END); const long bytes = std::ftell(f); std::fseek(f, 0, SEEK_SET);
      data.resize((size_t)std::max(0L, bytes / 2));
      if (!data.empty() && std::fread(data.data(), 2, data.size(), f) != data.size()) data.clear();
      std::fclose(f);
    }
    st.loadTrack(t, data.empty() ? nullptr : data.data(), (int)data.size(), sr);
    if (!data.empty()) loaded++;
  }
  st.resetAfterLoad();
  return loaded;
}

// mixdown of the whole song to a WAV file; returns seconds, or -1
JNIEXPORT jstring JNICALL Java_com_brainjar_fx_NativeEngine_studioNotes(JNIEnv* env, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  return env->NewStringUTF(g.engine ? g.engine->st.takeNotes().c_str() : "null");
}

// data: for each region a, b, number of events, then 4 numbers per event; vols: one per region
JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_studioPlayKeys(JNIEnv* env, jclass, jint t, jintArray data, jfloatArray vols, jboolean keep) {
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) return JNI_FALSE;
  std::vector<jint> d((size_t)env->GetArrayLength(data)); if (!d.empty()) env->GetIntArrayRegion(data, 0, (jsize)d.size(), d.data());
  std::vector<jfloat> v((size_t)env->GetArrayLength(vols)); if (!v.empty()) env->GetFloatArrayRegion(vols, 0, (jsize)v.size(), v.data());
  std::vector<gfx::KeyRegion> R; size_t i = 0;
  for (float vol : v) {
    if (i + 3 > d.size()) return JNI_FALSE;
    gfx::KeyRegion r; r.a = d[i]; r.b = d[i + 1]; r.vol = vol; const int n = d[i + 2]; i += 3;
    if (n < 0 || i + (size_t)n * 4 > d.size()) return JNI_FALSE;
    for (int k = 0; k < n; k++, i += 4) r.ev.push_back({d[i], d[i + 1], d[i + 2], d[i + 3]});
    R.push_back(std::move(r));
  }
  return g.engine->st.playKeys(t, R, g.engine->kb, keep) ? JNI_TRUE : JNI_FALSE;
}

// one track alone (0..7) or the drums alone (8)
JNIEXPORT jfloat JNICALL Java_com_brainjar_fx_NativeEngine_studioStem(JNIEnv* env, jclass, jstring path, jint only) {
  std::vector<float> data; int sr = 48000;
  { std::lock_guard<std::mutex> lk(gLock); if (!g.engine) return -1; data = g.engine->st.render(only); sr = (int)g.engine->sampleRate(); }
  if (data.empty() || !writeWav(jstr(env, path).c_str(), data, sr)) return -1;
  return (float)data.size() / (float)sr;
}

JNIEXPORT jfloat JNICALL Java_com_brainjar_fx_NativeEngine_studioExport(JNIEnv* env, jclass, jstring path) {
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) return -1;
  std::vector<float> data = g.engine->st.render();
  if (data.empty() || !writeWav(jstr(env, path).c_str(), data, (int)g.engine->sampleRate())) return -1;
  return (float)data.size() / (float)g.engine->sampleRate();
}

// Ogg Vorbis file -> 16-bit mono
static bool decodeOgg(JNIEnv* env, jbyteArray ogg, std::vector<int16_t>& d, int& sr) {
  std::vector<uint8_t> b((size_t)env->GetArrayLength(ogg));
  env->GetByteArrayRegion(ogg, 0, (jsize)b.size(), (jbyte*)b.data());
  return gfx::oggDecode(b.data(), (int)b.size(), d, sr);
}

// keyboard instrument samples: Ogg file + notes as flat [m, v, s, n, ls, le, ...]
JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_kbLoad(JNIEnv* env, jclass, jint i, jbyteArray ogg, jintArray notes) {
  std::vector<int16_t> d; int sr = 0;
  if (!decodeOgg(env, ogg, d, sr)) return JNI_FALSE;
  const int n = (int)d.size(), k = env->GetArrayLength(notes);
  std::vector<jint> raw((size_t)k);
  env->GetIntArrayRegion(notes, 0, k, raw.data());
  std::vector<gfx::SmpNote> ns;
  for (int j = 0; j + 5 < k; j += 6) {
    gfx::SmpNote t{raw[j], raw[j + 1], raw[j + 2], raw[j + 3], raw[j + 4], raw[j + 5]};
    if (t.s < 0 || t.n < 4 || t.s + t.n > n || (t.le > 0 && (t.ls < 1 || t.le > t.n || t.ls >= t.le))) continue;
    ns.push_back(t);
  }
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) g.engine.reset(new gfx::Engine(48000));
  return g.engine->kb.load(i, std::move(d), (double)sr, std::move(ns)) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_kbLoaded(JNIEnv*, jclass, jint i) {
  std::lock_guard<std::mutex> lk(gLock);
  return g.engine && g.engine->kb.loaded(i) ? JNI_TRUE : JNI_FALSE;
}

// recorded drum hits: Ogg file + flat [drum, strength, start, length, ...]
JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_drumLoad(JNIEnv* env, jclass, jbyteArray ogg, jintArray hits) {
  std::vector<int16_t> d; int sr = 0;
  if (!decodeOgg(env, ogg, d, sr)) return JNI_FALSE;
  const int n = (int)d.size(), k = env->GetArrayLength(hits);
  std::vector<jint> raw((size_t)k);
  env->GetIntArrayRegion(hits, 0, k, raw.data());
  std::vector<gfx::DrumHit> hs;
  for (int j = 0; j + 3 < k; j += 4) if (raw[j + 2] >= 0 && raw[j + 3] > 0 && raw[j + 2] + raw[j + 3] <= n) hs.push_back({raw[j], raw[j + 1], raw[j + 2], raw[j + 3]});
  std::lock_guard<std::mutex> lk(gLock);
  if (!g.engine) g.engine.reset(new gfx::Engine(48000));
  return g.engine->st.loadDrums(std::move(d), (double)sr, hs) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jboolean JNICALL Java_com_brainjar_fx_NativeEngine_drumLoaded(JNIEnv*, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  return g.engine && g.engine->st.drumsLoaded() ? JNI_TRUE : JNI_FALSE;
}

// loads a .nam capture; returns "" or what went wrong.  Runs on a background thread: the slow part is done unlocked.
JNIEXPORT jstring JNICALL Java_com_brainjar_fx_NativeEngine_namLoad(JNIEnv* env, jclass, jstring path, jboolean light) {
  const std::string p = jstr(env, path);
  double fs;
  { std::lock_guard<std::mutex> lk(gLock); if (!g.engine) g.engine.reset(new gfx::Engine(48000)); fs = g.engine->sampleRate(); }
  std::string err;
  try {
    auto m = gfx::loadNeuralAmp(p, fs, light);
    std::lock_guard<std::mutex> lk(gLock);
    if (!g.engine || g.engine->sampleRate() != fs) err = "retry"; else g.engine->setNeural(std::move(m));
  } catch (const std::exception& e) { LOGE("nam: %s", e.what()); err = "unusable"; } catch (...) { err = "unusable"; }
  return env->NewStringUTF(err.c_str());
}

// [loaded, load %, can go light, capture sample rate]
JNIEXPORT jfloatArray JNICALL Java_com_brainjar_fx_NativeEngine_namInfo(JNIEnv* env, jclass) {
  std::lock_guard<std::mutex> lk(gLock);
  float v[4] = {0, 0, 0, 0};
  if (g.engine && g.engine->neural()) { auto* n = g.engine->neural(); v[0] = n->broken.load() ? 0.f : 1.f; v[1] = n->load.load() * 100; v[2] = n->canSlim() ? 1.f : 0.f; v[3] = (float)n->modelRate; }
  jfloatArray a = env->NewFloatArray(4); env->SetFloatArrayRegion(a, 0, 4, v); return a;
}

}  // extern "C"
