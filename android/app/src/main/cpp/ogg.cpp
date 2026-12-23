#include "ogg.hpp"
#define STB_VORBIS_NO_STDIO
#define STB_VORBIS_NO_PUSHDATA_API
#include "stb_vorbis.c"
namespace gfx {
bool oggDecode(const uint8_t* b, int n, std::vector<int16_t>& out, int& sr) {
  int err = 0; stb_vorbis* v = stb_vorbis_open_memory(b, n, &err, nullptr);
  if (!v) return false;
  sr = (int)stb_vorbis_get_info(v).sample_rate;
  out.resize(stb_vorbis_stream_length_in_samples(v));
  size_t at = 0;
  while (at < out.size()) { short* p = out.data() + at; const int k = stb_vorbis_get_frame_short(v, 1, &p, (int)(out.size() - at)); if (k <= 0) break; at += (size_t)k; }
  stb_vorbis_close(v); out.resize(at); return at > 0;
}
}  // namespace gfx
