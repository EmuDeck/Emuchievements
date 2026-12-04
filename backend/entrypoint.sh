#!/bin/sh
set -e

echo "Container's IP address: $(awk 'END{print $1}' /etc/hosts)"

cd /backend

# Build nod-ffi as a static library (reuses libchdr's static zstd and system zlib/lzma; static bzip2)
cargo rustc \
  --manifest-path /backend/src/nod/Cargo.toml \
  -p nod-ffi \
  --profile release-lto \
  --target-dir /tmp/nod-target \
  --no-default-features \
  --features "compress-bzip2-static,compress-lzma,compress-zlib,compress-zstd" \
  --lib --crate-type staticlib

mkdir -p build && cd build
cmake -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -DNOD_STATIC_LIB=/tmp/nod-target/release-lto/libnod.a ..
make -j"$(nproc)"
cp hash ../out/hash
cd .. && rm -rf build /tmp/nod-target

cd /plugin

mkdir -p defaults 

cd src/py

find . -name "*.py" -print0 | xargs -0 cp --parents -t /plugin/defaults

cd /plugin

mv defaults/main.py .
