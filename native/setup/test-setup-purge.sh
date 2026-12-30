#!/usr/bin/env bash
set -euo pipefail
umask 022
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh
mirror=${1:?pass a source cache mirror with smoke-base.tar}
host_runtime="/run/user/$(id -u)"
if [[ -e /var/run/docker.sock || -e $host_runtime/podman/podman.sock || -e $host_runtime/docker.sock ]]; then
    printf '%s\n' 'Refusing the purge fixture while a shared engine socket exists.' >&2
    exit 1
fi
home=$(mktemp -d /tmp/bl-setup-purge.XXXXXXXX)
# LANDO_SETUP_SCRATCH names a folder that keeps the captures.
capture=$(mktemp -d "${LANDO_SETUP_SCRATCH:-/tmp}/setup-purge.XXXXXXXX")
printf '%s\n' "$home" > "$capture/home"
mkdir -p "$home/bin" "$home/.cache/lando"
cp -a -- "$mirror/sources" "$home/.cache/lando/sources"
for tool in dirname git id systemd-run systemctl env uname newuidmap newgidmap; do
    ln -s "$(command -v "$tool")" "$home/bin/$tool"
done
for tool in sudo loginctl; do
    printf '#!/bin/sh\nprintf "unexpected host command\\n" >> "$HOME/privileged.log"\nexit 99\n' > "$home/bin/$tool"
    chmod 0700 "$home/bin/$tool"
done
runtime="$home/.local/share/lando/runtime"
socket="$runtime/run/podman.sock"
run() {
    env -i HOME="$home" PATH="$home/bin" USER="$(id -un)" TERM=dumb \
        XDG_RUNTIME_DIR="$host_runtime" LANDO_TELEMETRY=0 \
        HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1 "$@"
}
cleanup() {
    if [[ -S $socket ]]; then run "$PWD/dist/setupcaller" shutdown; fi
    remove_scratch "$home"
    if [[ -z ${LANDO_SETUP_SCRATCH:-} ]]; then remove_scratch "$capture"; fi
}
trap cleanup EXIT
capture_lando() {
    local step=$1
    shift
    if ! run "$PWD/dist/lando" "$@" --format=json > "$capture/$step.json"; then
        cat "$capture/$step.json" >&2
        return 1
    fi
}
flags=(--skip-install-ca --skip-proxy --skip-shell-integration --no-interactive)
capture_lando setup setup "${flags[@]}"
run "$runtime/bin/podman" --url "unix://$socket" image load --input "$mirror/smoke-base.tar"
capture_lando smoke setup --smoke "${flags[@]}"
cp "$home/.local/share/lando/setup/readiness.json" "$capture/readiness.json"
curl -qfsS --unix-socket "$socket" 'http://localhost/v6.0.0/containers/json?all=true' |
    python3 -c 'import json,sys; assert json.load(sys.stdin) == []'
capture_lando uninstall uninstall --keep-data --yes
test -S "$socket" && test -x "$runtime/bin/nft"
capture_lando purge uninstall --purge --yes
test ! -S "$socket" && test ! -e "$home/.local/share/lando" && test ! -e "$home/.cache/lando"
test ! -e "$home/privileged.log"

python3 - "$capture" setup/fixtures/setup-purge-reference.json <<'PY'
import json
import sys
from pathlib import Path

capture, fixture = map(Path, sys.argv[1:])
reference = json.loads(fixture.read_bytes())
for name, expected in reference.items():
    observed = json.loads((capture / f"{name}.json").read_bytes())
    if name in ("setup", "smoke"):
        actual = {key: observed["result"][key] for key in expected if key != "ok"}
        actual["ok"] = observed["ok"]
    elif name == "readiness":
        actual = {
            "status": observed["status"],
            "providerId": observed["providerId"],
            "steps": {step["id"]: step["status"] for step in observed["steps"]},
        }
    else:
        steps = {step["id"]: step["outcome"] for step in observed["result"]["steps"]}
        actual = {key: steps[key] for key in expected if key not in ("ok", "mode")}
        actual.update(ok=observed["ok"], mode=observed["result"]["mode"])
    assert actual == expected, (name, actual, expected)
print("Five stored setup-to-purge reference projections matched")
PY

if [[ -n ${LANDO_SETUP_REFERENCE_CAPTURE:-} ]]; then
    python3 -B setup/compare-setup-purge.py "$LANDO_SETUP_REFERENCE_CAPTURE" "$capture" | tee "$capture/comparison.txt"
fi
