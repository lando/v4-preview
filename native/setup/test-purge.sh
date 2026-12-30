#!/usr/bin/env bash
# Live Linux check: two isolated installations, no privileged setup.
set -euo pipefail
. "$(dirname -- "$0")/scratch.sh"
native=$(realpath "${1:-dist/lando}")
reference=
if [[ -n ${2:-} ]]; then reference=$(realpath "$2"); fi
root=$(mktemp -d "${TMPDIR:-/tmp}/p.XXXXXX")
run() {
    local home=$1
    shift
    (cd "$home/app"; exec env -i HOME="$home" PATH="$home/fake:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 "$native" "$@" --format=json)
}
start() {
    local home=$1 service=${2:-compose}
    mkdir -p "$home/fake" "$home/app"
    printf '#!/bin/sh\nexit 1\n' >"$home/fake/sudo"
    chmod 0700 "$home/fake/sudo"
    printf 'name: purgetest\nservices:\n  web:\n    type: %s\n    image: nginx:alpine\n' "$service" >"$home/app/.lando.yml"
    run "$home" setup --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --yes >"$home/setup"
    if [[ $service == lando ]]; then
        # Native start consumes a ready sidecar; the reference provisions it.
        native=$reference run "$home" global:start --service ssh-agent >"$home/global"
    fi
    run "$home" start >"$home/start"
}
data=.local/share/lando
other=$root/b
home=$root/a
cleanup() {
    for target in "$home" "$other"; do
        if [[ -S $target/$data/runtime/run/podman.sock ]]; then
            run "$target" destroy --yes >"$target/cleanup" || true
            run "$target" uninstall --purge --yes >"$target/cleanup-purge" || true
        fi
    done
    remove_scratch "$root"
}
trap cleanup EXIT
for link in runtime runtime/storage; do
    home=$root/dangling
    mkdir -p "$home/app" "$home/fake" "$home/$data/$(dirname "$link")"
    printf '#!/bin/sh\nexit 1\n' >"$home/fake/sudo"
    chmod 0700 "$home/fake/sudo"
    ln -s "$root/missing" "$home/$data/$link"
    run "$home" uninstall --purge --yes >"$home/result"
    [[ ! -e $home/$data && ! -e $root/missing ]]
done
start "$other"
pid=$(<"$other/$data/runtime/run/podman.pid")
records=plugin-state/@lando/provider-lando
plan=$records/applied-plans/purgetest.json
sha256sum "$other/$data/$plan" "$other/$data/$records/resource-ownership/"*.json >"$root/other"
for mode in ${PURGE_CASES:-running destroyed} ${reference:+ssh}; do
    home=$root/$mode
    dir=$home/$data
    if [[ $mode == ssh ]]; then
        start "$home" lando
        worker=$(jq -er .pid "$dir"/run/*/worker.json)
        store=$(jq -er '.data.services["ssh-agent"].mounts[] | select(.target=="/run/lando/ssh-agent") | .store' \
            "$dir/$records/applied-plans/global.json")
        [[ -S $dir/ssh/ssh-agent.sock && -d /proc/$worker ]]
        curl -qfsS --max-time 5 --unix-socket "$dir/runtime/run/podman.sock" \
            http://localhost/v1.44/containers/lando-purgetest--web/json |
            jq -e --arg store "$store" '.State.Running and
                any(.Config.Env[]; . == "SSH_AUTH_SOCK=/run/lando/ssh-agent/agent.sock") and
                any(.Mounts[]; .Type == "volume" and .Name == $store and .Destination == "/run/lando/ssh-agent")'
    else
        start "$home"
    fi
    private=$(jq -er '.env.XDG_RUNTIME_DIR' "$dir/runtime/run/podman.pid.launch.json")
    mkdir "$dir/extra"
    echo remove >"$dir/extra/file"
    # Keep the data-removal window open long enough to interrupt even when
    # the scheduler lets the child run through the final cache unlink.
    if [[ $mode == data ]]; then touch "$dir/extra"/file-{1..512}; fi
    ln -s "$other/$data" "$dir/planted"
    if [[ $mode == destroyed ]]; then run "$home" destroy --yes >"$home/destroy"; fi
    run "$home" uninstall --purge --dry-run >"$home/preview"
    if [[ $mode == ssh ]]; then
        native=$reference run "$home" uninstall --purge --dry-run >"$home/reference"
        jq -se '.[0].result.engines == .[1].result.engines and
            (.[1].result.engines[-1].inspection.counts | .container == 2 and .volume == 1)' "$home/reference" "$home/preview"
        [[ -d /proc/$worker ]]
    else
        jq -e '.result.engines[-1].inspection.counts.image == 1' "$home/preview"
    fi
    if [[ $mode != running && $mode != destroyed && $mode != ssh ]]; then
        sources=("$home"/.cache/lando/sources/archive/*/tree/bin/*)
        [[ -f ${sources[0]} ]]
        (cd "$home/app"; exec env -i HOME="$home" PATH="$home/fake:/usr/bin:/bin:/usr/sbin:/sbin" \
            XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 "$native" uninstall --purge --yes --format=json) >"$home/killed" &
        child=$!
        deadline=$((SECONDS+30))
        while ((SECONDS < deadline)); do
            case $mode in
                destroy) [[ ! -e $dir/$plan ]] && break ;;
                shutdown) [[ -f $dir/.purge-runtime-service.json && ! -S $dir/runtime/run/podman.sock ]] && break ;;
                runtime) [[ -d $dir/runtime && ! -d $private ]] && break ;;
                caches) [[ -f $dir/.purge-caches.json && ! -f ${sources[0]} ]] && break ;;
                data) [[ ! -d $home/.cache/lando/sources && ! -e $dir/runtime ]] && break ;;
                *) exit 2 ;;
            esac
        done
        kill -9 "$child"
        code=0
        wait "$child" || code=$?
        [[ $code == 137 ]]
    fi
    run "$home" uninstall --purge --yes >"$home/result" || {
        jq '.result.steps[] | select(.outcome == "failed")' "$home/result"
        exit 1
    }
    jq -e '.ok and (.result.failed == false)' "$home/result"
    if [[ $mode == ssh ]]; then
        [[ ! -d /proc/$worker ]]
        jq -e 'any(.result.steps[]; .id == "host-proxy-sessions" and .outcome == "completed")' "$home/result"
    fi
    [[ ! -e $dir && ! -e $private && ! -e $home/.cache/lando && -f $home/app/.lando.yml ]]
    sha256sum --check "$root/other"
    [[ $(<"$other/$data/runtime/run/podman.pid") == "$pid" ]]
    curl -qfsS --max-time 5 --unix-socket "$other/$data/runtime/run/podman.sock" \
        'http://localhost/v6.0.0/libpod/containers/json?all=true' | jq -e 'length == 1 and .[0].State == "running"'
    echo "$mode passed"
done
# Let the reference create real per-app Docker and aggregate Podman records
# against the disposable service. The service's own app must keep running.
if [[ -n $reference ]]; then
    socket=$other/$data/runtime/run/podman.sock
    for provider in podman docker; do
        home=$root/$provider
        mkdir -p "$home/app"
        cp -r "$other/fake" "$home/"
        sed 's/name: purgetest/name: sharedtest/' "$other/app/.lando.yml" >"$home/app/.lando.yml"
        shared() {
            (cd "$home/app"; exec env -i HOME="$home" PATH="$home/fake:/usr/bin:/bin:/usr/sbin:/sbin" \
                XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 LANDO_PROVIDER="$provider" \
                "LANDO_TEST_${provider^^}_SOCKET=$socket" "$@" --format=json)
        }
        shared "$reference" start >"$home/start"
        shared "$reference" uninstall --purge --dry-run >"$home/reference"
        shared "$native" uninstall --purge --dry-run >"$home/preview"
        jq -se '.[0].result.engines == .[1].result.engines and
            any(.[1].result.engines[]; .inspection.counts.container == 1)' "$home/reference" "$home/preview"
        shared "$native" uninstall --purge --yes >"$home/result"
        jq -e '.ok and any(.result.engines[]; .outsideScope == 3 and
            .result.action == "swept" and (.result.removed | length) == 3)' "$home/result"
        [[ ! -e $home/$data && ! -e $home/.cache/lando ]]
        sha256sum --check "$root/other"
        curl -qfsS --max-time 5 --unix-socket "$socket" \
            'http://localhost/v6.0.0/libpod/containers/json?all=true' |
            jq -e 'length == 1 and .[0].State == "running" and .[0].Labels["dev.lando.app"] == "purgetest"'
        echo "shared $provider passed"
    done
    # Losing an owned container must not give us permission to disconnect
    # another engine user from the shared bridge, or lose the partial receipt.
    api() { curl -qfsS --max-time 10 --unix-socket "$socket" "$@"; }
    base=http://localhost/v1.44
    shared "$reference" start >"$home/restart"
    bridge=$(api "$base/networks" | jq -er --arg data "$home/$data" '.[] |
        select(.Labels["dev.lando.data-root"] == $data and .Labels["dev.lando.network-role"] == "shared-cross-app") | .Name')
    blocker=$(api --json "$(jq -cn --arg network "$bridge" \
        '{Image:"docker.io/library/nginx:alpine",Cmd:["sleep","600"],HostConfig:{NetworkMode:$network}}')" \
        "$base/containers/create?name=bridge-user" | jq -er .Id)
    api -X POST "$base/containers/$blocker/start"
    status=0
    shared "$native" uninstall --purge --yes >"$home/blocked" || status=$?
    api "$base/containers/$blocker/json" | jq -e --arg network "$bridge" \
        '.State.Running and (.NetworkSettings.Networks | has($network))'
    api -X POST "$base/containers/$blocker/stop?t=1"
    api -X DELETE "$base/containers/$blocker"
    [[ $status == 1 ]]
    jq -se '.[0].result.engines == .[1].engines and any(.[1].engines[];
        .provider == "docker" and (.result.removed | length) == 2 and (.result.retained | length) == 1)' \
        "$home/blocked" "$home/$data/uninstall/report.json"
    shared "$native" uninstall --purge --yes >"$home/retry"
    jq -e '.ok and any(.result.engines[]; (.result.removed | length) == 1)' "$home/retry"
    sha256sum --check "$root/other"
    echo "attached shared network and retry passed"
fi
run "$other" uninstall --purge --yes >"$other/result"
[[ ! -e $other/$data && ! -e $other/.cache/lando ]]
