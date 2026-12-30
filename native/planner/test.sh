#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
blood --frozen check
blood --frozen lint
blood --frozen test --engine native
blood --frozen build planner.main --release -o "$work/inspect"
wc -c "$work/inspect"
# Only synthetic differential fixtures use a driver that serializes full plans.
cp ./*.blood "$work/"
cp fixture.blood.in "$work/main.blood"
(cd "$work" && blood --frozen build planner.main --release -o "$work/plan")
bun generate.mjs
bun compare.mjs "$work/plan"
# Compile the reference entry points as well as the native target. Neither
# oracle inherits host recipe variables, private paths or provider settings.
mkdir "$work/home"
bun build --compile plans.mjs --outfile "$work/plans"
bun build --compile metadata.mjs --outfile "$work/metadata"
env -i PATH=/usr/bin:/bin HOME="$work/home" "$work/plans" "$work/plan" "$work/inspect"
env -i PATH=/usr/bin:/bin HOME="$work/home" "$work/metadata" "$work/inspect"
./build-linked.sh "$work/linked" --test
wc -c "$work/linked"
bun strict.mjs "$work/inspect" "$work/linked"
# In-memory Node observations only. The reference helpers receive no files.
for oracle in node-env node-facts; do
    bun build --compile "$oracle.mjs" --outfile "$work/$oracle"
    env -i "$work/$oracle" "$work/inspect"
done
./trial/test.sh
bun build --compile wordpress.mjs --outfile "$work/wordpress"
env -i "$work/wordpress" "$work/plan" "$work/inspect"
