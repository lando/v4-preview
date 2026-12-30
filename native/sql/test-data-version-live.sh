#!/usr/bin/env bash
# bash native/sql/test-data-version-live.sh NATIVE REFERENCE
set -euo pipefail
native=$(realpath "$1")
reference=$(realpath "$2")
name=dv-$$
engine=/tmp/opencode/bl-eng-$name
socket=$engine/.local/share/lando/runtime/run/podman.sock
helper=docker.io/library/alpine:3.20.3@sha256:beefdbd8a1da6d2915566fde36db9db0b524eb737fc57cd1367effd16dc0d06d
test ! -e "$engine"

run() { sh /tmp/opencode/bl-env.sh "$engine" "$@"; }
api() { curl -q --fail-with-body -sS --max-time 120 --unix-socket "$socket" "$@"; }
cleanup() {
    if [[ -S $socket ]]; then
        (cd "$engine"; run "$reference" poweroff --format=json >poweroff.json)
    fi
}
trap cleanup EXIT
~/.local/opt/blood-clang/new-engine.sh "$name"
if ! api --request POST --get --data-urlencode "reference=$helper" --data-urlencode pullProgress=true \
    http://localhost/v6.0.0/libpod/images/pull >"$engine/helper.json"; then
    cat "$engine/helper.json" >&2
    exit 1
fi

config() {
    local type=$1 image=$2
    cat >.lando.yml <<EOF
name: $case_name
services:
  db:
    type: $type
    image: $image
    routes: []
EOF
}

volume_hash() {
    local volume=$1 json id code
    json=$(jq -cn --arg image "$helper" --arg volume "$volume" '{
      Image:$image, Entrypoint:[], Cmd:["sh","-ec","set -o pipefail; tar -C /probe -cf - . | sha256sum"],
      HostConfig:{NetworkMode:"none", ReadonlyRootfs:true, Mounts:[
        {Type:"volume",Source:$volume,Target:"/probe",ReadOnly:true,VolumeOptions:{NoCopy:true}}
      ]}}')
    id=$(api --header 'Content-Type: application/json' --data "$json" http://localhost/v6.0.0/containers/create | jq -er .Id)
    api --request POST "http://localhost/v6.0.0/containers/$id/start"
    code=$(api --request POST "http://localhost/v6.0.0/containers/$id/wait?condition=not-running" | jq -er .StatusCode)
    api "http://localhost/v6.0.0/containers/$id/logs?stdout=true" | grep -aoE '[0-9a-f]{64}'
    api --request DELETE "http://localhost/v6.0.0/containers/$id?force=true"
    [[ $code == 0 ]]
}

prove_refusal() (
    local case_name=$1 type=$2 from=$3 to=$4 suffix=$5 direction=$6
    mkdir "$engine/apps/$case_name"
    cd "$engine/apps/$case_name"
    config "$type" "$from"
    local source_cli=$native
    # The reference supports MongoDB's readiness probe; native only inspects its retained storage.
    if [[ $type == mongodb ]]; then source_cli=$reference; fi
    run "$source_cli" start --format=json >"$engine/$case_name-source.json"
    run "$source_cli" destroy --keep-data --yes --format=json >"$engine/$case_name-keep.json"
    tail -1 "$engine/$case_name-keep.json" | jq -e '(.envelope // .) | .ok and (.result.dataVolumesRemoved == false)' >/dev/null
    local volume
    volume=$(api http://localhost/v6.0.0/volumes | jq -er --arg owner "$PWD" --arg suffix "$suffix" '
        [.Volumes[] | select(.Labels["dev.lando.volume-owner"] == $owner and (.Name | endswith($suffix)))] |
        if length == 1 then .[0].Name else error("expected a single retained database volume") end')
    volume_hash "$volume" >"$engine/$case_name-before.sha"
    config "$type" "$to"
    if run "$native" start --format=json >"$engine/$case_name-refusal.json"; then exit 1; fi
    local expected=record
    if [[ $direction == incompatible ]]; then expected=guard; fi
    tail -1 "$engine/$case_name-refusal.json" | jq -e --arg direction "$direction" --arg evidence "$expected" \
        --arg from "${from##*:}" --arg to "${to##*:}" '
        (.envelope // .) | .error._tag == "ServiceDataVersionError" and
        (.error.dataVersion | .direction == $direction and .evidence == $evidence and
          if $evidence == "record" then
            .imageVersion == $to and (.dataVersion | . == $from or startswith($from + "."))
          else (has("imageVersion") or has("dataVersion")) | not end)' >/dev/null
    volume_hash "$volume" >"$engine/$case_name-after.sha"
    diff -u "$engine/$case_name-before.sha" "$engine/$case_name-after.sha"
    printf '%s → %s: %s refused, volume hash unchanged\n' "$from" "$to" "$direction"
    if [[ $direction != incompatible ]]; then
        config "$type" "$from"
        run "$native" start --format=json >"$engine/$case_name-compatible.json"
        tail -1 "$engine/$case_name-compatible.json" | jq -e '(.envelope // .).ok' >/dev/null
    fi
)

prove_refusal mu mariadb mariadb:10.6 mariadb:11.4 mariadb-data upgrade
prove_refusal md mariadb mariadb:11.4 mariadb:10.6 mariadb-data downgrade
prove_refusal pg postgres postgres:15 postgres:16 postgresql-data upgrade
prove_refusal mg mongodb mongo:6 mongo:7 mongodb-data incompatible
