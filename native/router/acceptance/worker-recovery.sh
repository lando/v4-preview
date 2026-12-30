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

# A damaged directory is cleaned without following a link out of it.
outside="$work/outside"
mkdir "$outside"
echo keep > "$outside/keep"
damage() {
    mkdir -pm 700 "$slot"
    mkdir -pm 711 "$slot/container"
    printf '%032d' 0 > "$slot/container/.generation"
    echo shim > "$slot/lando"
    seed
    case $1 in
        open) chmod 777 "$slot";;
        listable) chmod 755 "$slot/container";;
        linked) rm -r "$slot/container"; ln -s "$outside" "$slot/container";;
        stray)
            mkdir -p "$slot/tree/deep" "$slot/container/tree"
            touch "$slot/tree/deep/file" "$slot/container/tree/file" "$slot/$(printf 'raw\377name')"
            ln -s "$outside" "$slot/link"
            ln -s "$outside" "$slot/tree/link";;
        replaced) rm -r "$slot"; ln -s "$outside" "$slot";;
    esac
}
for scenario in open listable linked stray replaced; do
    damage "$scenario"
    "$driver" stop-workers < "$case_file"
    if [[ $scenario == stray ]]; then
        [[ $(find "$slot" -mindepth 1 -printf '%P\n' | sort | tr '\n' ' ') == 'container container/.generation lando ' ]]
    else
        [[ ! -e $slot && ! -L $slot ]]
    fi
    damage "$scenario"
    "$driver" retire-workers < "$case_file"
    [[ ! -e $slot && ! -L $slot && $(ls -A "$outside") == keep ]]
done
kill -0 "$unrelated"
echo 'Worker directories: wrong modes, links and unknown files cleaned inside the app directory only'

# Workers of older releases, and ones that do not leave when asked.
claim_of() { # endpoint mode record-filter
    notes="$work/notes"
    : > "$notes"
    mkdir -pm 700 "$slot"
    mkdir -pm 711 "$slot/container"
    (setsid python3 router/acceptance/legacy-worker.py "$1" recovery 3 old-control "$2" "$notes" </dev/null >/dev/null 2>&1 &)
    for _ in $(seq 100); do if grep -q '^pid' "$notes"; then break; fi; sleep 0.1; done
    old=$(sed -n 's/^pid //p' "$notes")
    jq -n --argjson pid "$old" --arg at "$1" "{appId:\"recovery\", pid:\$pid, protocolVersion:3, controlToken:\"old-control\"} +
        (if (\$at | startswith(\"http\")) then {transport:\"tcp-host-gateway\", url:\$at} else {transport:\"unix-socket\", socketPath:\$at} end) | $3" > "$record"
    chmod 600 "$record"
}
said() { sed 's/^pid.*//' "$notes" | sed '/^$/d' | uniq | tr '\n' ' '; }
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
for target in "$endpoint" "http://127.0.0.1:$port"; do
    claim_of "$target" ready .
    "$driver" stop-workers < "$case_file"
    [[ ! -e $record && $(said) == 'identify shutdown '* ]]
    ! kill -0 "$old" 2>/dev/null
done
for claim in impostor:. ready:'.appRoot="/elsewhere"' ready:'.appId="other"' ready:'.controlToken="guess"'; do
    claim_of "$endpoint" "${claim%%:*}" "${claim#*:}"
    "$driver" stop-workers < "$case_file"
    [[ ! -e $record && $(said) != *shutdown* && $(said) != *TERM* ]]
    kill -KILL "$old"
done
for mode in deaf stubborn; do
    claim_of "$endpoint" "$mode" .
    "$driver" stop-workers < "$case_file"
    [[ ! -e $record && $(said) == 'identify shutdown identify TERM ' ]]
    ! kill -0 "$old" 2>/dev/null
done
echo 'Older and deaf workers: proof before shutdown, then SIGTERM, then SIGKILL passed'

# Poweroff meets records nobody has tied to an app.
mkdir -pm 700 "$work/claims/run/other-000000000000"
printf '!broken\n' > "$work/claims/run/other-000000000000/worker.json"
chmod 600 "$work/claims/run/other-000000000000/worker.json"
damage none
chmod 644 "$record"
"$driver" stop-all-workers "$work/claims"
[[ ! -e $record && -e $slot/container/.generation && -e $work/claims/run/other-000000000000/worker.json ]]
claim_of "$endpoint" ready '.appRoot="'"$work"'"'
"$driver" stop-all-workers "$work/claims"
[[ ! -e $record ]]
! kill -0 "$old" 2>/dev/null
"$driver" retire-workers < "$case_file"
echo 'Poweroff: malformed and nonprivate records, and a worker without a plan, passed'

# A worker that cannot start says so in its log and in the failure.
rm -rf -- "$work/claims/logs"
printf 'x' > "$work/claims/logs"
if "$driver" start-workers < "$case_file" >/dev/null 2> "$work/refusal"; then exit 1; fi
grep -q 'HostProxy.*Unable to open private detached worker log: .*/logs/host-proxy-worker-recovery-' "$work/refusal"
rm "$work/claims/logs"
"$driver" retire-workers < "$case_file"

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
