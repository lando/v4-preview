#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
./build.sh
blood --frozen test --release
python3 -B -m unittest discover -v
