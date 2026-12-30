#!/usr/bin/env bash
set -euo pipefail
umask 022
driver=$(realpath "$1")
scratch=$(realpath "$2")
work=$(mktemp -d "$scratch/w.XXXXXX")
helper=$driver
digest=$(sha256sum < "$helper" | cut -d' ' -f1)
sleep 120 &
unrelated=$!
case_file="$work/case"
cleanup() {
    if [[ -s $case_file ]]; then "$driver" retire-workers < "$case_file" || :; fi
    kill "$unrelated" 2>/dev/null || :
    wait "$unrelated" 2>/dev/null || :
    rm -rf -- "$work"
}
trap cleanup EXIT

prepare() {
    local data=$1 app=$2
    mkdir "$data"
    jq -c --arg name "$app" --arg root "$work" --arg data "$data" --arg helper "$helper" --arg digest "$digest" '
        .root=$root | .id=$name | {plan:., home:$root, data_root:$data, helper_path:$helper, helper_digest:$digest}
    ' plan/fixtures/hugo.json > "$case_file"
    local hash
    hash=$(printf '%s' "$work" | sha256sum | cut -c1-12)
    slot="$data/run/$app-$hash"
    record="$slot/worker.json"
    endpoint="$slot/container/sock"
}

prepare "$work/claims" recovery
mkdir -m 700 "$work/claims/run" "$slot"
mkdir -m 711 "$slot/container"
seed() {
    jq -nc --argjson pid "$unrelated" --arg root "$work" --arg socket "$endpoint" --arg shim "$slot/lando" '{
        pid:$pid, protocolVersion:4, appId:"recovery", appRoot:$root, providerId:"lando", transport:"unix-socket",
        socketPath:$socket, shimPath:$shim, token:"token", configDigest:"digest", sessionId:"session", controlToken:"control",
        startedAt:"2026-01-01T00:00:00Z"
    }' > "$record"
    chmod 600 "$record"
}
for scenario in reused-pid malformed nonprivate; do
    seed
    case $scenario in
        malformed) printf '!broken\n' > "$record";;
        nonprivate) chmod 644 "$record";;
    esac
    "$driver" stop-workers < "$case_file"
    [[ ! -e $record ]]
    kill -0 "$unrelated"
done
seed
"$driver" start-workers < "$case_file" >/dev/null
[[ $(jq -er .pid "$record") != "$unrelated" && -S $endpoint ]]
kill -0 "$unrelated"
"$driver" stop-workers < "$case_file"
[[ ! -e $record && ! -e $endpoint ]]
seed
"$driver" retire-workers < "$case_file"
[[ ! -e $slot ]]
kill -0 "$unrelated"
echo 'Worker claim recovery: reused PID, malformed record, nonprivate record and retirement passed'

for length in 90 100 107 108 130; do
    data="$work/$length"
    name_size=$((length - ${#data} - 33))
    if (( name_size < 1 )); then
        echo "Scratch path is too long for the $length-byte socket fixture" >&2
        exit 1
    fi
    name=$(printf '%*s' "$name_size" '' | tr ' ' a)
    prepare "$data" "$name"
    [[ ${#endpoint} == "$length" ]]
    "$driver" start-workers < "$case_file" >/dev/null
    [[ -S $endpoint && $(stat -c %a "$endpoint") == 666 && $(stat -c %a "$slot/container") == 711 ]]
    session=$(jq -er .sessionId "$record")
    "$driver" start-workers < "$case_file" >/dev/null
    [[ $(jq -er .sessionId "$record") == "$session" ]]
    "$driver" stop-workers < "$case_file"
    [[ ! -e $endpoint && ! -e $record ]]
    "$driver" retire-workers < "$case_file"
done
echo 'Worker sockets: start, warm reuse, modes, and stop at 90, 100, 107, 108, and 130 bytes passed'
