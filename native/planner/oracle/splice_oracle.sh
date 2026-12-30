#!/usr/bin/env bash
# splice_oracle.sh OUT
# Reference-plan every generated app. Needs bun and this repo checkout.
set -euo pipefail
P=$(realpath -m "${1:?OUT}")
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
BUN=$(command -v bun)
mkdir -p "$P/home" "$P/o"
ls "$P/apps" | xargs -P 5 -I{} sh -c "cd '$ROOT' && env -i HOME='$P/home' PATH=/usr/bin:/bin LANDO_TELEMETRY=0 timeout 90 '$BUN' native/acceptance/oracle/plan.ts '$P/apps/{}' > '$P/o/{}.json' 2> '$P/o/{}.err'"
