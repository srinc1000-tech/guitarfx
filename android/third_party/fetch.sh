#!/bin/bash
# Pinned sources for the neural amp: NeuralAmpModelerCore (MIT) and Eigen (MPL2)
set -e
cd "$(dirname "$0")"
get() { # dir url commit
  [ -d "$1/.git" ] && [ "$(git -C "$1" rev-parse HEAD)" = "$3" ] && return
  rm -rf "$1"; git init -q "$1"; git -C "$1" fetch -q --depth 1 "$2" "$3"; git -C "$1" checkout -q FETCH_HEAD
}
get nam https://github.com/sdatkinson/NeuralAmpModelerCore 98e6836298529c130241c3a54fc990a2c841f3ec
get eigen https://github.com/eigen-mirror/eigen bc3b39870ecb690a623a3f49149a358b95c5781d
