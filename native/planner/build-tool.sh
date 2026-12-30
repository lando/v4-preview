#!/usr/bin/env bash
# Build the planner oracle CLI.
set -euo pipefail
output=$(realpath -m "${1:?Supply an output path}")
cd -- "$(dirname -- "$0")/.."
python3 configure.py
.local/blood/blood --frozen build planner_cli.main --release -o "$output"
