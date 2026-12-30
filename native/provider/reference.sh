#!/usr/bin/env bash
# Usage: ./reference.sh [--offline] [absolute-path-to-release-probe | --native-info]
# Requires Bun as pinned by .bun-version. Only this differential test needs Bun.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(bun --version) == "$(cat ../../.bun-version)" ]] || { echo 'Check .bun-version' >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
install_args=(--cache-dir "$stage/cache")
if [[ ${1:-} == --offline ]]; then install_args=(--offline); shift; fi
native_info=false
if [[ ${1:-} == --native-info ]]; then
    [[ $# == 1 ]]
    native_info=true
    python3 -B -c 'from pathlib import Path; import runpy, sys
root = Path.cwd().parent
runpy.run_path(str(root / "doctor_source.py"))["stage_observation"](root, Path(sys.argv[1]))' "$stage/lib"
    cp -R probe "$stage/"
    mkdir "$stage/engineapi"
    cp ../engineapi/*.blood "$stage/engineapi/"
    cp test_appread.py labels.mjs "$stage/"
else
    probe=${1:-"$stage/provider"}
    if [[ $# == 0 ]]; then
        blood --frozen build probe.main --release -o "$probe"
    fi
    fixture=$stage/fixture
    schedule=$stage/schedule
    blood --frozen build schedule.main --release -o "$schedule"
    blood --frozen build fixture.main --release -o "$fixture"
    cp -R lib "$stage/"
fi

# Resolve the two external dependencies from the repository lock without
# installing the rest of the monorepo or writing to the source checkout.
mkdir -p "$stage/native/provider" "$stage/core/src/cli/commands"
cp ../../core/src/cli/commands/doctor-{contract,provider,report-model,runtime-service,self}.ts "$stage/core/src/cli/commands/"
cp diagnosis.mjs test_transport.py "$stage/native/provider/"
mkdir -p "$stage/native/provider/doctorread" "$stage/doctorreadoracle"
cp doctorread/{reference.mjs,test_read.py} "$stage/native/provider/doctorread/"
cp doctorread/caller.blood.in "$stage/doctorreadoracle/main.blood"
cp -R identity selection "$stage/"
mkdir "$stage/doctorread"
cp doctorread/*.blood "$stage/doctorread/"
cat >"$stage/workspace.blood" <<'EOF'
Workspace { toolchain: "0.0.26", members: ["lib", "identity", "selection", "doctorread", "doctorreadoracle"] }
EOF
if $native_info; then
    sed -i 's/"doctorreadoracle"]/"doctorreadoracle", "probe", "engineapi"]/' "$stage/workspace.blood"
fi
cat >"$stage/doctorreadoracle/package.blood" <<'EOF'
Package {
    name: "doctorreadoracle"
    entry: "doctorreadoracle.main"
    caps: [.Env, .Stdio]
    deps: [Dep { name: "doctorread" }, Dep { name: "selection" }, Dep { name: "provider", allow_ffi: true }]
}
EOF
if $native_info; then
    for caller in probe doctorreadoracle; do
        sed "s/^namespace lando$/namespace $caller/" ../cli/provider_transport.blood > "$stage/$caller/transport.blood"
        sed -i 's/provide { provider.Transport }/provide { std.sys.Host, std.os.Libc, engineapi.UnixConnector.Live, NativeObservation }/' "$stage/$caller/main.blood"
        sed -i 's/caps: \[.Env, .Stdio\]/caps: [.Env, .Stdio, .Net, .Fs]\n    ffi: Ffi {}/;s/deps: \[/deps: [Dep { name: "engineapi", caps: [.Net] }, /' "$stage/$caller/package.blood"
    done
fi
cp reference.ts lifecycle-reference.ts "$stage/native/provider/"
cp ../../bun.lock "$stage/source.lock"
for package in sdk paths state-store redaction container-runtime engine git; do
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
for package in sdk paths state-store redaction container-runtime engine git; do
    ln -s "../../$package" "node_modules/@lando/$package"
done
if ! $native_info; then
    bun --no-install native/provider/reference.ts "$probe"
    bun --no-install native/provider/lifecycle-reference.ts "$fixture" "$schedule"
    bun build --compile --external @typescript/typescript6 native/provider/diagnosis.mjs --outfile "$stage/diagnose"
    python3 -B native/provider/test_transport.py "$probe" --oracle "$stage/diagnose" -v \
        Transport.test_missing_then_refused Transport.test_access_denied
fi
blood --frozen build doctorreadoracle.main --release --offline -o "$stage/doctorread-bin"
bun build --compile --external @typescript/typescript6 native/provider/doctorread/reference.mjs --outfile "$stage/doctorread-reference"
readelf -dW "$stage/doctorread-bin" > "$stage/needed"
grep '(NEEDED)' "$stage/needed"
wc -c "$stage/doctorread-bin"
sha256sum "$stage/doctorread-bin"
if $native_info; then
    needed=$(awk '/\(NEEDED\)/ { gsub(/[\[\]]/, "", $NF); print $NF }' "$stage/needed")
    if [[ $needed != libc.so.6 ]]; then
        echo "Unexpected runtime libraries: $needed" >&2
        exit 1
    fi
    export LANDO_TEST_UNIX_INFO=1
fi
python3 -B native/provider/doctorread/test_read.py "$stage/doctorread-bin" "$stage/doctorread-reference" -v
if $native_info; then
    blood --frozen build probe.main --release --offline -o "$stage/appread-probe"
    readelf -dW "$stage/appread-probe" > "$stage/appread-needed"
    grep '(NEEDED)' "$stage/appread-needed"
    needed=$(awk '/\(NEEDED\)/ { gsub(/[\[\]]/, "", $NF); print $NF }' "$stage/appread-needed")
    [[ $needed == libc.so.6 ]]
    bun build --compile --external @typescript/typescript6 labels.mjs --outfile "$stage/labels-reference"
    LANDO_TEST_SERVICE_LABELS=$(env -i "$stage/labels-reference") \
        LANDO_TEST_PODMAN_APP=$(env -i "$stage/labels-reference" podman) \
        PYTHONPATH="$stage/native/provider" python3 -B "$stage/test_appread.py" "$stage/appread-probe" -v
fi
