#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(bun --version) == "$(cat ../../../.bun-version)" ]]
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
blood --frozen build traces.main --release --offline -o "$stage/traces"
bash joint/build.sh "$stage/joint"
bash ../serviceinfo/build-test.sh "$stage/infooracle"
mkdir -p "$stage/native/provider/serviceinfo" "$stage/core/src/cli/commands"
cp ../serviceinfo/{reference,stops}.mjs "$stage/native/provider/serviceinfo/"
cp ../../../core/src/cli/commands/info-{probes,restart}-render.ts "$stage/core/src/cli/commands/"
mkdir -p "$stage/native/provider/graph/inspection" "$stage/native/app/trial"
cp ../../app/trial/reference.mjs "$stage/native/app/trial/"
mkdir -p "$stage/native/provider/graph/relaunch"
cp relaunch/reference.mjs "$stage/native/provider/graph/relaunch/"
cp reference.ts "$stage/native/provider/graph/"
cp inspection/reference.mjs "$stage/native/provider/graph/inspection/reference.mjs"
readelf -dW "$stage/traces" > "$stage/elf"
if grep -q 'NEEDED.*libcurl' "$stage/elf"; then
    echo "Unexpected transport dependency" >&2
    exit 1
fi
mkdir -p "$stage/native/provider/selection" "$stage/core/src/runtime" "$stage/doctororacle" "$stage/selection"
mkdir -p "$stage/native/provider/identity" "$stage/identity" "$stage/identityoracle"
cp ../identity/reference.mjs "$stage/native/provider/identity/"
cp ../identity/*.blood "$stage/identity/"
cp ../identity/caller.blood.in "$stage/identityoracle/main.blood"
cp ../selection/reference.mjs "$stage/native/provider/selection/"
cp ../selection/*.blood "$stage/selection/"
cp ../selection/caller.blood.in "$stage/doctororacle/main.blood"
cp ../../../core/src/runtime/invocation-context.ts "$stage/core/src/runtime/"
cp ../../../core/src/cli/commands/doctor-{selection,render-metadata,contract}.ts "$stage/core/src/cli/commands/"
cp ../../../bun.lock "$stage/source.lock"
packages=(sdk paths state-store redaction container-runtime engine renderer landofile)
for package in "${packages[@]}"; do
    mkdir -p "$stage/$package"
    cp -R "../../../$package/src" "../../../$package/package.json" "$stage/$package/"
done
cd "$stage"
bun -e '
    const lock = Bun.JSONC.parse(await Bun.file("source.lock").text())
    const { effect, semver } = lock.packages
    const dependencies = { effect: effect[0].split("@")[1], semver: semver[0].split("@")[1] }
    await Bun.write("package.json", JSON.stringify({ private: true, dependencies }))
    await Bun.write("bun.lock", JSON.stringify({
        lockfileVersion: lock.lockfileVersion, configVersion: lock.configVersion,
        workspaces: { "": { dependencies } }, packages: { effect, semver },
    }))
'
bun install --ignore-scripts --frozen-lockfile --offline
mkdir -p node_modules/@lando
for package in "${packages[@]}"; do
    ln -s "../../$package" "node_modules/@lando/$package"
done
echo 'Workspace { toolchain: "0.0.26", members: ["selection", "doctororacle", "identity", "identityoracle"] }' >workspace.blood
echo 'Package { name: "doctororacle", entry: "doctororacle.main", caps: [.Stdio], deps: [Dep { name: "selection" }] }' >doctororacle/package.blood
echo 'Package { name: "identityoracle", entry: "identityoracle.main", caps: [.Stdio], deps: [Dep { name: "identity" }] }' >identityoracle/package.blood
blood --frozen build identityoracle.main --release --offline -o "$stage/identity-bin"
bun build --compile --external @typescript/typescript6 native/provider/identity/reference.mjs --outfile "$stage/identity-reference"
env -i "$stage/identity-reference" "$stage/identity-bin"
blood --frozen build doctororacle.main --release --offline -o "$stage/doctor"
bun build --compile --external @typescript/typescript6 native/provider/selection/reference.mjs --outfile "$stage/doctor-reference"
env -i "$stage/doctor-reference" "$stage/doctor"
# Only the unused SDK import-boundary helper needs TypeScript.
bun build --compile --external @typescript/typescript6 native/app/trial/reference.mjs --outfile "$stage/lowering"
bun build --compile --external @typescript/typescript6 native/provider/graph/reference.ts --outfile "$stage/scheduler"
env -i "$stage/lowering" "$stage/joint"
env -i "$stage/scheduler" "$stage/traces" "$stage/joint"
bun build --compile native/provider/graph/inspection/reference.mjs --outfile "$stage/inspect-reference"
env -i "$stage/inspect-reference" "$stage/joint-inspect"
bun build --compile --external @typescript/typescript6 native/provider/serviceinfo/reference.mjs --outfile "$stage/info-reference"
env -i "$stage/info-reference" "$stage/infooracle"
bun build --compile --external @typescript/typescript6 native/provider/serviceinfo/stops.mjs --outfile "$stage/stops"
env -i "$stage/stops" "$stage/infooracle" "$stage/joint-cycle"
