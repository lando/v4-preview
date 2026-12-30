#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh
[[ $(uname -s) == Linux ]] || exit 0

home=$(mktemp -d /tmp/bl-setup.XXXXXXXX)
caller=$PWD/dist/setupcaller
mkdir "$home/no-elevation"
printf '#!/bin/sh\nexit 1\n' >"$home/no-elevation/sudo"
chmod 0700 "$home/no-elevation/sudo"
run() {
    env -i HOME="$home" PATH="$home/no-elevation:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_LOCK_TIMEOUT_MS=100 LANDO_TELEMETRY=0 "$@"
}
socket="$home/.local/share/lando/runtime/run/podman.sock"
api() {
    curl -qfsS --max-time 120 --unix-socket "$socket" "$@"
}

holder=
cleanup() {
    if [[ -n $holder ]]; then
        kill "$holder" 2>/dev/null || :
        wait "$holder" 2>/dev/null || :
    fi
    if [[ -S $socket ]]; then
        api -X DELETE 'http://localhost/v1.41/containers/shutdown-blocker?force=true' >/dev/null || :
        run "$caller" shutdown
    fi
    remove_scratch "$home"
}
trap cleanup EXIT

answer=$(run "$PWD/dist/lando" setup --dry-run --no-interactive --format=json)
python3 -c '
import json, sys
envelope = json.loads(sys.argv[1])
assert envelope["command"] == "meta:setup" and envelope["ok"]
assert envelope["result"]["dryRun"]
' "$answer"
preview=$(run "$PWD/dist/lando" setup --dry-run --skip-install-ca --skip-proxy \
    --skip-shell-integration --provider=lando --format=json)
python3 -c 'import json, sys; assert json.loads(sys.argv[1]) == json.load(sys.stdin)' \
    "$preview" < setup/fixtures/skipped-preview.json
sentinel="$home/.local/share/lando/in-use.lck"
check_admission_only() {
    [[ -f $sentinel && ! -L $sentinel && ! -s $sentinel && $(stat -c '%a' "$sentinel") == 600 ]]
    [[ $(find "$home" -mindepth 1 -name no-elevation -prune -o -mindepth 1 -printf '%P\n' | LC_ALL=C sort) == \
        $'.local\n.local/share\n.local/share/lando\n.local/share/lando/in-use.lck' ]]
}
check_admission_only
flags=(setup --dry-run --skip-install-ca --skip-proxy --skip-shell-integration --format=json)
status=0
answer=$(run "$PWD/dist/lando" "${flags[@]}" --runtime-bundle-url=https://example.test/runtime.tar.gz) || status=$?
[[ $status != 0 ]]
python3 -c '
import json, sys
assert json.loads(sys.argv[1])["error"]["_tag"] == "ProviderUnavailableError"
' "$answer"
answer=$(run "$PWD/dist/lando" "${flags[@]}" --runtime-bundle-url=https://example.test/runtime.tar.gz \
    --runtime-bundle-sha256=1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef)
python3 -c 'import json, sys; assert json.loads(sys.argv[1])["result"]["dryRun"]' "$answer"
status=0
run "$PWD/dist/lando" "${flags[@]}" --runtime-bundle-url=http://example.test/runtime.tar.gz \
    --runtime-bundle-sha256=1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef >/dev/null || status=$?
[[ $status != 0 ]]
check_admission_only

coproc HELD {
    exec env -i HOME="$home" PATH=/usr/bin:/bin LANDO_LOCK_TIMEOUT_MS=100 "$caller" hold-lock
}
holder=$HELD_PID
read -r -t 5 -u "${HELD[0]}" signal
[[ $signal == locked ]]
status=0
answer=$(run "$caller" shutdown) || status=$?
printf 'Shutdown while launch lock is held (exit %s): %s\n' "$status" "$answer"
[[ $status == 1 && $answer == RuntimeShutdownLockError\ * ]]
printf '\n' >&"${HELD[1]}"
wait "$holder"
holder=
[[ $(run "$caller" shutdown) == idle ]]
status=0
answer=$(run "$caller" ready) || status=$?
printf 'Readiness without an installed runtime (exit %s): %s\n' "$status" "$answer"
[[ $status == 1 && $answer == ProviderUnavailableError\ * && ! -S $socket ]]

if [[ ${1:-} == --live ]]; then
    env -i HOME="$home" PATH="$home/no-elevation:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 \
        "${2:?pass the reference lando executable}" setup --provider=lando \
        --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --yes
    api -X POST 'http://localhost/v1.41/images/create?fromImage=docker.io%2Flibrary%2Fbusybox&tag=1.37' >/dev/null
    api --json '{"Image":"docker.io/library/busybox:1.37","Cmd":["sleep","600"],"HostConfig":{"NetworkMode":"none"}}' \
        'http://localhost/v1.41/containers/create?name=shutdown-blocker' >/dev/null
    api -X POST 'http://localhost/v1.41/containers/shutdown-blocker/start'
    status=0
    answer=$(run "$caller" shutdown) || status=$?
    printf 'Shutdown while container is running (exit %s): %s\n' "$status" "$answer"
    [[ $status == 1 && $answer == RuntimeShutdownBusyError\ *shutdown-blocker* ]]
    api 'http://localhost/v1.41/containers/shutdown-blocker/json' |
        python3 -c 'import json, sys; assert json.load(sys.stdin)["State"]["Running"]'
    api -X POST 'http://localhost/v1.41/containers/shutdown-blocker/stop?t=1'
    [[ $(run "$caller" shutdown) == stopped && ! -S $socket ]]
    printf 'Shutdown after container stops: stopped\n'
    [[ $(run "$caller" ready) == "$socket" && -S $socket ]]
    api 'http://localhost/v1.41/_ping'
    [[ $(run "$caller" shutdown) == stopped && ! -S $socket ]]
    printf '\nEnsure ready after shutdown: relaunched and answered; powered off again\n'
    data="$home/.local/share/lando"
    runtime="$data/runtime"
    mv -- "$runtime/bin" "$runtime/bin.previous-test"
    mkdir "$runtime/.stage-interrupted-test"
    applied=$(run "$PWD/dist/lando" setup --skip-install-ca --skip-proxy --skip-shell-integration \
        --no-interactive --format=json)
    api 'http://localhost/v1.41/_ping'
    python3 - "$data" "$socket" "$applied" <<'PY'
import json
import sys
from pathlib import Path

data = Path(sys.argv[1])
socket = sys.argv[2]
assert json.loads(sys.argv[3])["result"]["fileSyncStatus"] == "satisfied"
record = json.loads((data / "providers/provider-lando/setup-state.json").read_text())
ready = json.loads((data / "setup/readiness.json").read_text())
assert record["socketPath"] == ready["runtimeService"]["socketPath"] == socket
assert record["podmanVersion"] == ready["runtimeService"]["runtimeVersion"]
assert ready["status"] == "ready"
assert {step["id"]: step["status"] for step in ready["steps"]} == {
    "provider": "satisfied", "ca": "skipped", "proxy": "skipped",
    "shell": "skipped", "file-sync": "satisfied",
}
PY
    [[ ! -e $runtime/.stage-interrupted-test && ! -e $runtime/bin.previous-test ]]
    [[ $(run "$caller" shutdown) == stopped && ! -S $socket ]]
    printf '\nShipped setup recovered an interrupted publication and recorded readiness; powered off again\n'
fi
