// Ogg Vorbis decoding with stb_vorbis (Sean Barrett, public domain): takes a fraction of a second where
// Android's MediaCodec needed many seconds for the same file.
#pragma once
#include <cstdint>
#include <vector>
namespace gfx { bool oggDecode(const uint8_t* b, int n, std::vector<int16_t>& out, int& sr); }
