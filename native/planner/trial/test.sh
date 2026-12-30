#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || exit 1
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work"/{planner,plannertrial,caller}
cp ../*.blood "$work/planner/"
mv "$work/planner/main.blood" "$work/omitted"
sed '/entry:/d; s/caps: \[.Stdio\]/caps: []/' ../package.blood > "$work/planner/package.blood"
grep -Fq 'caps: []' "$work/planner/package.blood"
cp ./*.blood "$work/plannertrial/"
cp caller.blood.in "$work/caller/main.blood"
echo 'Package { name: "caller", caps: [.Stdio], deps: [Dep { name: "plannertrial", caps: [] }], entry: "caller.main" }' > "$work/caller/package.blood"
echo 'Workspace { toolchain: "0.0.26", members: ["planner", "plannertrial", "caller"] }' > "$work/workspace.blood"
(
    cd "$work"
    blood --frozen check
    blood --frozen lint
    blood --frozen build caller.main --release -o "$work/inspect"
)
bun build --compile reference.mjs --outfile "$work/reference"
env -i "$work/reference" "$work/inspect"
