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
for app in fixture schedule; do
    blood --frozen build "$app.main" --release -o "$stage/$app"
    readelf -dW "$stage/$app" >"$stage/elf"
    if grep -q 'NEEDED.*libcurl' "$stage/elf"; then
        echo "Synthetic $app unexpectedly links libcurl" >&2
        exit 1
    fi
done
python3 test_fixture.py "$stage/fixture"
expected='{"failed":["db"],"retry":["db","web"],"stopFailure":["web"],"stop":["web","db"]}'
[[ $(env -i "$stage/schedule") == "$expected" ]]
