#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/ui" "$stage/probe"
cp ./*.blood "$stage/ui/"
cp fixture/main.blood.in "$stage/probe/main.blood"
cp fixture/machine.blood.in "$stage/probe/machine.blood"
cp fixture/redact.blood.in "$stage/probe/redact.blood"
cp fixture/tasks.blood.in "$stage/probe/tasks.blood"
cp fixture/viewport.blood.in "$stage/probe/viewport.blood"
cp fixture/minimal.blood.in "$stage/probe/minimal.blood"
cd "$stage"
echo 'Workspace { toolchain: "0.0.26", members: ["ui", "probe"] }' > workspace.blood
echo 'Package { name: "probe", entry: "probe.main", deps: [Dep { name: "ui", caps: [.Env, .Stdio] }] }' > probe/package.blood
blood check --offline
python3 "$root/fixture/ownership.py"
blood test --offline --release
blood build probe.minimal.main --offline --release --opt z -o "$stage/minimal"
blood build probe.main --offline --release --opt z -o "$stage/ui-probe"
strip minimal ui-probe
wc -c minimal ui-probe
readelf -d ui-probe | grep NEEDED
python3 "$root/fixture/snapshots.py" "$stage/ui-probe"
python3 "$root/fixture/terminal.py" "$stage/ui-probe"
python3 "$root/fixture/machine.py" "$stage/ui-probe"
