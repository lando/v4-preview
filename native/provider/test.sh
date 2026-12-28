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
