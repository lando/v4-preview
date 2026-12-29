#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage"/{serviceinfo,infooracle}
cp ./*.blood "$stage/serviceinfo/"
cp caller.blood.in "$stage/infooracle/main.blood"
cd "$stage"
echo 'Workspace { toolchain: "0.0.26", members: ["serviceinfo", "infooracle"] }' >workspace.blood
echo 'Package { name: "infooracle", entry: "infooracle.main", caps: [.Stdio], deps: [Dep { name: "serviceinfo" }] }' >infooracle/package.blood
blood --frozen check
blood --frozen lint
blood --frozen build infooracle.main --release --offline -o "$1"
