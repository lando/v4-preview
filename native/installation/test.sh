#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
source_root=$(realpath "${1:?pinned source checkout}")
reference=$(realpath "${2:?compiled reference binary}")
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
blood check --offline
blood test --offline --release
mkdir "$stage/installation" "$stage/ui" "$stage/probe"
cp ./*.blood "$stage/installation/"
cp ../ui/*.blood "$stage/ui/"
cp fixture/main.blood.in "$stage/probe/main.blood"
cd "$stage"
echo 'Workspace { toolchain: "0.0.26", members: ["installation", "ui", "probe"] }' > workspace.blood
echo 'Package { name: "probe", entry: "probe.main", deps: [Dep { name: "installation", caps: [] }, Dep { name: "ui", caps: [.Env, .Stdio] }] }' > probe/package.blood
blood check --offline
blood build probe.main --offline --release -o "$stage/observer"
python3 -B "$root/fixture/compare.py" "$source_root" "$reference" "$stage/observer"
