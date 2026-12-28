#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
blood --frozen check
blood --frozen lint
blood --frozen test --engine native
blood --frozen build app.main --release -o "$work/plan"
wc -c "$work/plan"
bun generate.mjs
bun compare.mjs "$work/plan"
bun plans.mjs "$work/plan"
