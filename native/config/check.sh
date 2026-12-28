#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26." >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
bun shape.ts --audit > "$tmp/shape.blood"
cmp shape.blood "$tmp/shape.blood"
# Compile as the pinned standalone package while the parent workspace has an
# explicit membership list. Keep package resolution and caches outside the tree.
cp ./*.blood package.lock "$tmp/"
(
    cd "$tmp"
    blood --frozen check
    blood --frozen lint
    blood --frozen test
    blood --frozen build config.main --release -o "$tmp/config"
)
wc -c "$tmp/config"
# Only the temporary oracle build accepts approximate SDK predicates.
bun shape.ts --experimental-characterization > "$tmp/shape.blood"
(cd "$tmp" && blood --frozen build config.main -o "$tmp/experimental")
bun compare.ts "$tmp/config" "$tmp/experimental"
