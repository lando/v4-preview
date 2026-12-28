#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26." >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
bun shape.ts --audit > "$tmp/shape.blood"
cmp shape.blood "$tmp/shape.blood"
blood --frozen check
blood --frozen test
blood --frozen build config.main --release -o "$tmp/config"
wc -c "$tmp/config"
bun compare.ts "$tmp/config"
