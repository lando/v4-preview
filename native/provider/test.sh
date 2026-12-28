#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
blood --frozen check
blood lint
blood test --release
blood --frozen build probe.main --release -o "$stage/provider"
wc -c "$stage/provider"
python3 test_transport.py "$stage/provider"
blood --frozen build fixture.main --release -o "$stage/fixture"
# A test-only pipe adapter must never link the libcurl transport.
readelf -dW "$stage/fixture" >"$stage/elf"
if grep -q 'NEEDED.*libcurl' "$stage/elf"; then
    echo "The synthetic fixture unexpectedly links libcurl" >&2
    exit 1
fi
python3 test_fixture.py "$stage/fixture"
