#!/usr/bin/env bash
# Build the planner oracle CLI with the typed plan package in a disposable workspace.
set -euo pipefail
output=$(realpath -m "${1:?Supply an output path}")
cd -- "$(dirname -- "$0")"
root=$(cd .. && pwd)
blood="$root/.local/blood/blood"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/planner" "$work/plan" "$work/config"
cp ./*.blood "$work/planner/"
sed 's/caps: \[.Stdio\]/caps: [.Stdio]/' package.blood | sed '/entry:/d' | sed 's/caps: \[.Stdio\]/caps: [.Stdio]\n    deps: [Dep { name: "plan", caps: [] }, Dep { name: "config", caps: [] }]/' > "$work/planner/package.blood"
cp "$root"/plan/*.blood "$work/plan/"
cp "$root"/plan/package.blood "$work/plan/"
for file in "$root"/config/*.blood; do
  case "$file" in */main.blood|*/package.blood) continue ;; esac
  cp "$file" "$work/config/"
done
printf 'Package { name: "config", caps: [] }\n' > "$work/config/package.blood"
cfg_lock="$root/package.lock"
if [ -f "$cfg_lock" ]; then cp "$cfg_lock" "$work/"; fi
printf 'Workspace { toolchain: "0.0.26", members: ["planner", "plan", "config"] }\n' > "$work/workspace.blood"
cd "$work"
"$blood" --frozen build planner.main --release -o "$output"
