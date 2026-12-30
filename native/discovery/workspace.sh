#!/bin/sh
# Stage discovery and its pure dependencies for the standalone check.
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
mkdir "$out/config" "$out/discovery" "$out/support" "$out/cache" "$out/state"
cp ../support/*.blood "$out/support/"
cp ../cache/*.blood "$out/cache/"
cp ../state/*.blood "$out/state/"
cp ../state/host.c "$out/state/"
cp ../config/*.blood "$out/config/"
sed '/^[[:space:]]*toolchain:/d' ../config/package.blood > "$out/config/package.blood"
cp ./*.blood "$out/discovery/"
cp ../package.lock "$out/"
echo 'Workspace { toolchain: "0.0.26", members: ["config", "cache", "discovery", "support", "state"] }' > "$out/workspace.blood"
if [ "$1" = workflow ] || [ "$1" = installed ]; then
    cp "$1"/*.blood "$2/driver.blood" "$out/discovery/"
    cd "$out"
    blood --frozen check
    blood --frozen lint discovery
    blood --frozen build discovery.driver.main --release -o "$2/adapter"
    exit
fi
if [ "$1" = host ]; then
    mkdir "$out/discoveryhost"
    cp host/*.blood host/names.c "$out/discoveryhost/"
    echo 'Workspace { toolchain: "0.0.26", members: ["config", "cache", "discovery", "support", "state", "discoveryhost"] }' > "$out/workspace.blood"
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
