#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26." >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
bun shape.ts --audit > "$tmp/shape.blood"
cmp shape.blood "$tmp/shape.blood"
# Stage only the pure package for config and the zero-capability consumer.
# Workspace members inherit the pinned toolchain from the workspace.
mkdir "$tmp"/{config,configconsumer,configcli}
cp ./*.blood "$tmp/config/"
cp consumer/*.blood "$tmp/configconsumer/"
cp configcli/*.blood "$tmp/configcli/"
cp package.lock "$tmp/"
grep -Fxq '    toolchain: "0.0.26"' package.blood
sed '/^    toolchain: "0.0.26"$/d' package.blood > "$tmp/config/package.blood"
echo 'Workspace { toolchain: "0.0.26", members: ["config", "configconsumer", "configcli"] }' > "$tmp/workspace.blood"
(
    cd "$tmp"
    blood --frozen check
    blood --frozen lint
    blood --frozen test
    blood --frozen build configcli.main --release -o "$tmp/strict"
)
wc -c "$tmp/strict"
# Only the temporary oracle build accepts approximate SDK predicates.
bun shape.ts --experimental-characterization > "$tmp/config/shape.blood"
(cd "$tmp" && blood --frozen build configcli.main -o "$tmp/experimental")
bun compare.ts "$tmp/strict" "$tmp/experimental"
