#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work"/{app,apptrial,caller,cyclecaller,joint,lib,projection,observation}
# disposable needs the pure ordering function only. Exclude the entire transport.
cp ../lib/lifecycle.blood "$work/lib/"
echo 'Package { name: "provider", caps: [] }' > "$work/lib/package.blood"
cp -R ../disposable pair handoff "$work/"
cp ../../app/*.blood "$work/app/"
mv "$work/app/main.blood" "$work/omitted"
sed '/entry:/d; s/caps: \[.Stdio\]/caps: []/' ../../app/package.blood > "$work/app/package.blood"
grep -Fq 'caps: []' "$work/app/package.blood"
cp ../../app/trial/*.blood "$work/apptrial/"
for name in joint caller; do cp "joint/$name.blood.in" "$work/$name/main.blood"; done
cat > "$work/joint/package.blood" <<'BLOOD'
Package {
    name: "joint"
    caps: []
    deps: [Dep { name: "apptrial" }, Dep { name: "disposable" }, Dep { name: "handoff" }, Dep { name: "pair" }]
}
BLOOD
echo 'Package { name: "caller", caps: [.Stdio], deps: [Dep { name: "apptrial" }, Dep { name: "joint" }], entry: "caller.main" }' > "$work/caller/package.blood"
echo 'Workspace { toolchain: "0.0.26", members: ["app", "apptrial", "lib", "disposable", "pair", "handoff", "joint", "caller", "cyclecaller", "projection", "observation"] }' > "$work/workspace.blood"
cp inspection/projection.blood.in "$work/projection/main.blood"
echo 'Package { name: "projection", caps: [], deps: [Dep { name: "app" }] }' > "$work/projection/package.blood"
cp inspection/main.blood.in "$work/observation/main.blood"
echo 'Package { name: "observation", caps: [.Stdio], deps: [Dep { name: "projection" }], entry: "observation.main" }' > "$work/observation/package.blood"
cp joint/cycle.blood.in "$work/cyclecaller/main.blood"
echo 'Package { name: "cyclecaller", caps: [.Stdio], deps: [Dep { name: "disposable" }], entry: "cyclecaller.main" }' > "$work/cyclecaller/package.blood"
cd "$work"
blood --frozen check
blood --frozen lint
blood --frozen build caller.main --offline --release -o "$1"
blood --frozen build observation.main --offline --release -o "$1-inspect"
blood --frozen build cyclecaller.main --offline --release -o "$1-cycle"
readelf -dW "$1-cycle" "$1" "$1-inspect" > elf
if grep -q 'NEEDED.*libcurl' elf; then
    echo "Unexpected transport dependency in synthetic caller" >&2
    exit 1
fi
