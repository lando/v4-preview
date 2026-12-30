#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
# Use the same staged App/config as the product and compile the exact
# provider descriptor without any network or transport source in the caller.
python3 configure.py
cp package.lock "$stage/"
cp -R .local/app .local/config "$stage/"
mkdir "$stage/provider" "$stage/descriptorcheck" "$stage/home"
cp provider/lib/static_descriptor{,_assets}.blood "$stage/provider/"
cp provider/static-descriptor/caller.blood.in "$stage/descriptorcheck/main.blood"
cat >"$stage/workspace.blood" <<'MANIFEST'
Workspace { toolchain: "0.0.26", members: ["app", "config", "provider", "descriptorcheck"] }
MANIFEST
cat >"$stage/provider/package.blood" <<'MANIFEST'
Package { name: "provider", caps: [] }
MANIFEST
cat >"$stage/descriptorcheck/package.blood" <<'MANIFEST'
Package { name: "descriptorcheck", entry: "descriptorcheck.main", caps: [.Stdio], deps: [Dep { name: "app" }, Dep { name: "provider" }] }
MANIFEST
(cd "$stage" && blood --frozen build descriptorcheck.main --release --offline -o "$stage/native")
bun provider/static-descriptor-assets.mjs >"$stage/generated"
cmp "$stage/generated" provider/lib/static_descriptor_assets.blood
bun build --compile --external @typescript/typescript6 provider/static-descriptor/reference.mjs --outfile "$stage/reference"
env -i PATH=/usr/bin:/bin HOME="$stage/home" "$stage/reference" "$stage/native"
