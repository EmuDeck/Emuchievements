#!/bin/sh
set -e

echo "Container's IP address: $(awk 'END{print $1}' /etc/hosts)"

cd /backend

mkdir -p build && cd build
cmake -DCMAKE_POLICY_VERSION_MINIMUM=3.5 ..
make
cp hash ../out/hash
cd .. && rm -rf build

cd /plugin

mkdir -p defaults 

cd src/py

find . -name "*.py" -print0 | xargs -0 cp --parents -t /plugin/defaults

cd /plugin

mv defaults/main.py .