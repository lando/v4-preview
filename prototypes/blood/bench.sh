#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if (( $# != 2 )); then
  echo "Usage: ./bench.sh /absolute/path/to/reference-lando EXPECTED_SHA256" >&2
  exit 2
fi
[[ "$1" == /* && -x "$1" && -f "$1" && "$2" =~ ^[0-9a-f]{64}$ ]] || exit 2
digest=$(sha256sum < "$1")
[[ ${digest%% *} == "$2" ]] || { echo 'Reference checksum mismatch.' >&2; exit 1; }
./test.sh "$1"

# Only these contracts are shared verbatim. Keep the projected cache measurements separate.
report=$(mktemp dist/compare.XXXXXXXX)
trap 'rm -f -- "$report"' EXIT
bun bench/compare.ts --baseline "$1" --source-sha256 "$2" --candidate dist/lando-blood \
  --case completion --case missing --samples 50 > "$report"
mv -T -- "$report" dist/comparison.json
echo 'Independent comparison saved to dist/comparison.json'
python3 completion/bench.py dist/lando-blood "$1" --time "${GNU_TIME:-/usr/bin/time}"
