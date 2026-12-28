#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
blood --frozen check
blood lint
blood test --release
blood --frozen build acceptance.main --offline --release -o "$stage/acceptance"
python3 -B test.py "$stage/acceptance"
