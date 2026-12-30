#!/usr/bin/env bash
# Build the planner oracle CLI in a disposable workspace.
set -euo pipefail
output=$(realpath -m "${1:?Supply an output path}")
cd -- "$(dirname -- "$0")/.."
blood="$PWD/.local/blood/blood"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
for member in planner landofile plan config; do
  mkdir "$work/$member"
  cp "$member"/*.blood "$work/$member/"
done
# Workspace members inherit the root toolchain pin.
sed -i '/toolchain:/d' "$work/config/package.blood"
cp package.lock "$work/"
printf 'Workspace { toolchain: "0.0.26", members: ["planner", "landofile", "plan", "config"] }\n' > "$work/workspace.blood"
cd "$work"
"$blood" --frozen build planner.main --release -o "$output"
