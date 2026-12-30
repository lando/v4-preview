#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
./build.sh
.local/blood/blood --frozen lint
BLOOD_NO_VERDICT_CACHE=1 .local/blood/blood --frozen test --release
python3 smoke.py "$@"
python3 test-authored.py "$@"
python3 test-lint.py "$@"
python3 test-recipes.py "$@"
if [[ $(uname -s) == Linux ]]; then
    python3 -B test-create-hugo.py
    python3 -B test-init-empty.py
else
    printf "%s\n" "Skipped Hugo and empty init publication fixtures on non-Linux host (Linux publisher required)."
fi
python3 test-routing.py
