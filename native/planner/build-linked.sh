#!/usr/bin/env bash
set -euo pipefail
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26" >&2; exit 1; }
output=$(realpath -m "${1:?Supply an output binary path}")
cd -- "$(dirname -- "$0")"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/planner" "$work/config"
echo 'Workspace { toolchain: "0.0.26", members: ["config", "planner"] }' > "$work/workspace.blood"
cp ../config/package.lock "$work/"
# Only the pure config library. Do not include the directory reader or CLI.
for file in ../config/*.blood; do
  case "$file" in
    */main.blood|*/package.blood) continue ;;
  esac
  cp "$file" "$work/config/"
done
sed '/toolchain:/d; /entry:/d; s/caps: \[.Fs, .Stdio, .Env\]/caps: []/' ../config/package.blood > "$work/config/package.blood"
grep -Fxq '    caps: []' "$work/config/package.blood" || { echo "Review config capabilities" >&2; exit 1; }
cp ./*.blood "$work/planner/"
cp input.blood.in "$work/planner/input.blood"
sed '/name: "planner"/a\    deps: [Dep { name: "config", caps: [] }]' package.blood > "$work/planner/package.blood"
cd "$work"
if [[ ${2:-} == --test ]]; then
    blood --frozen test -k linked --engine native
fi
blood --frozen build planner.main --release -o "$output"
