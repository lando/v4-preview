#!/bin/sh
# The parent workspace doesn't include config and discovery yet. Stage the
# two packages unchanged except for moving config's toolchain pin to the root.
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
mkdir "$out/config" "$out/discovery"
cp ../config/*.blood "$out/config/"
sed '/^[[:space:]]*toolchain:/d' ../config/package.blood > "$out/config/package.blood"
cp ./*.blood "$out/discovery/"
cp ../config/package.lock "$out/"
echo 'Workspace { toolchain: "0.0.26", members: ["config", "discovery"] }' > "$out/workspace.blood"
if [ "$1" = workflow ]; then
    cp workflow/*.blood "$2/driver.blood" "$out/discovery/"
    cd "$out"
    blood --frozen check
    blood --frozen lint discovery
    blood --frozen build discovery.driver.main --release -o "$2/adapter"
    exit
fi
if [ "$1" = host ]; then
    mkdir "$out/discoveryhost"
    cp host/*.blood host/names.c "$out/discoveryhost/"
    echo 'Workspace { toolchain: "0.0.26", members: ["config", "discovery", "discoveryhost"] }' > "$out/workspace.blood"
    cd "$out"
    blood --frozen check
    blood --frozen lint discoveryhost
    blood --frozen build discoveryhost.main --release -o "$2"
    exit
fi
cd "$out"
if [ "$1" = fetch ]; then blood pkg fetch; exit; fi
if [ "$1" = verify ]; then
    blood --frozen check
    blood --frozen lint discovery
    blood --frozen test discovery
    blood --frozen build discovery.main --release -o "$2"
    blood --frozen build discovery.fixture.main --release -o "$2-fixture"
else
    blood --frozen "$@"
fi
