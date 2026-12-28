#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || exit 1
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work"/{app,apptrial,caller}
cp ../*.blood "$work/app/"
mv "$work/app/main.blood" "$work/omitted"
sed '/entry:/d; s/caps: \[.Stdio\]/caps: []/' ../package.blood > "$work/app/package.blood"
grep -Fq 'caps: []' "$work/app/package.blood"
cp ./*.blood "$work/apptrial/"
cp caller.blood.in "$work/caller/main.blood"
echo 'Package { name: "caller", caps: [.Stdio], deps: [Dep { name: "apptrial", caps: [] }], entry: "caller.main" }' > "$work/caller/package.blood"
echo 'Workspace { toolchain: "0.0.26", members: ["app", "apptrial", "caller"] }' > "$work/workspace.blood"
(
    cd "$work"
    blood --frozen check
    blood --frozen lint
    blood --frozen build caller.main --release -o "$work/inspect"
)
bun build --compile reference.mjs --outfile "$work/reference"
env -i "$work/reference" "$work/inspect"
