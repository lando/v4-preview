#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/ui" "$stage/hostprobe"
cp ../*.blood "$stage/ui/"
cp host.blood.in "$stage/hostprobe/main.blood"
cd "$stage"
echo 'Workspace { toolchain: "0.0.26", members: ["ui", "hostprobe"] }' > workspace.blood
echo 'Package { name: "hostprobe", entry: "hostprobe.main", ffi: Ffi {}, caps: [.Stdio, .Env], deps: [Dep { name: "ui", caps: [.Env, .Stdio] }] }' > hostprobe/package.blood
blood build hostprobe.main --offline --release --opt z -o "$stage/hostprobe-bin"
strip hostprobe-bin
wc -c hostprobe-bin
python3 "$root/host.py" "$stage/hostprobe-bin"
