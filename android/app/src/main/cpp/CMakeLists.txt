cmake_minimum_required(VERSION 3.22.1)
project(brainjar CXX)
set(CMAKE_CXX_STANDARD 20)
find_package(oboe REQUIRED CONFIG)

# Neural Amp Modeler Core (MIT) + Eigen (MPL2): fetched by third_party/fetch.sh at pinned versions
set(TP "${CMAKE_CURRENT_SOURCE_DIR}/../../../../third_party")
file(GLOB_RECURSE NAM_SRC "${TP}/nam/NAM/*.cpp")
if(NOT NAM_SRC)
  message(FATAL_ERROR "Run android/third_party/fetch.sh first")
endif()
add_library(nam STATIC ${NAM_SRC} nam_amp.cpp)
set_target_properties(nam PROPERTIES POSITION_INDEPENDENT_CODE ON)
target_include_directories(nam SYSTEM PUBLIC "${TP}/nam" "${TP}/eigen" "${TP}/nam/Dependencies/nlohmann")
target_compile_definitions(nam PUBLIC NAM_SAMPLE_FLOAT NAM_ENABLE_A2_FAST)
target_compile_options(nam PRIVATE -O3 -ffast-math -fno-finite-math-only -w)

set_source_files_properties(ogg.cpp PROPERTIES COMPILE_OPTIONS "-O3;-w")
add_library(brainjar SHARED audio.cpp ogg.cpp)
target_compile_options(brainjar PRIVATE -O2 -Wall)
# whole archive: the model types register themselves in static initialisers
target_link_libraries(brainjar oboe::oboe log -Wl,--whole-archive nam -Wl,--no-whole-archive)
