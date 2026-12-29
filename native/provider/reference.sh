#!/usr/bin/env bash
# Usage: ./reference.sh [--offline] [absolute-path-to-release-probe]
# Requires Bun as pinned by .bun-version. Only this differential test needs Bun.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(bun --version) == "$(cat ../../.bun-version)" ]] || { echo 'Check .bun-version' >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
install_args=(--cache-dir "$stage/cache")
if [[ ${1:-} == --offline ]]; then install_args=(--offline); shift; fi
probe=${1:-"$stage/provider"}
if [[ $# == 0 ]]; then
    blood --frozen build probe.main --release -o "$probe"
fi

fixture=$stage/fixture
schedule=$stage/schedule
blood --frozen build schedule.main --release -o "$schedule"
blood --frozen build fixture.main --release -o "$fixture"

# Resolve the two external dependencies from the repository lock without
# installing the rest of the monorepo or writing to the source checkout.
mkdir -p "$stage/native/provider" "$stage/core/src/cli/commands"
cp ../../core/src/cli/commands/doctor-{contract,provider,runtime-service,self}.ts "$stage/core/src/cli/commands/"
cp diagnosis.mjs test_transport.py "$stage/native/provider/"
cp reference.ts lifecycle-reference.ts "$stage/native/provider/"
cp ../../bun.lock "$stage/source.lock"
for package in sdk paths state-store redaction container-runtime; do
    mkdir -p "$stage/$package"
    cp -R "../../$package/src" "../../$package/package.json" "$stage/$package/"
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
bun install --ignore-scripts --frozen-lockfile "${install_args[@]}"
mkdir -p node_modules/@lando
for package in sdk paths state-store redaction container-runtime; do
    ln -s "../../$package" "node_modules/@lando/$package"
done
bun --no-install native/provider/reference.ts "$probe"
bun --no-install native/provider/lifecycle-reference.ts "$fixture" "$schedule"
bun build --compile --external @typescript/typescript6 native/provider/diagnosis.mjs --outfile "$stage/diagnose"
python3 -B native/provider/test_transport.py "$probe" --oracle "$stage/diagnose" -v \
    Transport.test_missing_then_refused Transport.test_access_denied
