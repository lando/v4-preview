#!/usr/bin/env bash
# bash native/sql/test-data-version-live.sh NATIVE REFERENCE
set -euo pipefail
native=$(realpath "$1")
reference=$(realpath "$2")
name=dv-$$
engine=$HOME/.local/opt/bl/e/$name
socket=$engine/.local/share/lando/runtime/run/podman.sock
helper=docker.io/library/alpine:3.20.3@sha256:beefdbd8a1da6d2915566fde36db9db0b524eb737fc57cd1367effd16dc0d06d
test ! -e "$engine"

run() { sh "$HOME/.local/opt/bl/tools/bl-env.sh" "$engine" "$@"; }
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
    run "$native" start --format=json >"$engine/$case_name-source.json"
    run "$native" destroy --keep-data --yes --format=json >"$engine/$case_name-keep.json"
    tail -1 "$engine/$case_name-keep.json" | jq -e '(.envelope // .) | .ok and (.result.dataVolumesRemoved == false)' >/dev/null
    local volume
    volume=$(api http://localhost/v6.0.0/volumes | jq -er --arg owner "$PWD" --arg suffix "$suffix" '
        [.Volumes[] | select(.Labels["dev.lando.volume-owner"] == $owner and (.Name | endswith($suffix)))] |
        if length == 1 then .[0].Name else error("expected a single retained database volume") end')
    volume_hash "$volume" >"$engine/$case_name-before.sha"
    config "$type" "$to"
    if run "$native" start --format=json >"$engine/$case_name-refusal.json"; then exit 1; fi
    tail -1 "$engine/$case_name-refusal.json" | jq -e --arg direction "$direction" \
        --arg from "${from##*:}" --arg to "${to##*:}" '
        (.envelope // .) | .error._tag == "ServiceDataVersionError" and
        (.error.dataVersion | .direction == $direction and .evidence == "record" and
            .imageVersion == $to and (.dataVersion | . == $from or startswith($from + ".")))' >/dev/null
    volume_hash "$volume" >"$engine/$case_name-after.sha"
    diff -u "$engine/$case_name-before.sha" "$engine/$case_name-after.sha"
    printf '%s → %s: %s refused, volume hash unchanged\n' "$from" "$to" "$direction"
    config "$type" "$from"
    run "$native" start --format=json >"$engine/$case_name-compatible.json"
    tail -1 "$engine/$case_name-compatible.json" | jq -e '(.envelope // .).ok' >/dev/null
)

mongo_query() {
    run "$reference" exec --service=db -- mongosh --nodb --quiet --eval \
        'db=connect(`mongodb://${encodeURIComponent(process.env.LANDO_DB_USER)}:${encodeURIComponent(process.env.LANDO_DB_PASSWORD)}@127.0.0.1:${process.env.LANDO_DB_PORT}/${process.env.LANDO_DB_NAME}?authSource=admin`)' \
        --eval "$1"
}

prove_mongo() (
    local case_name=$1 from=$2 outcome=$3
    mkdir "$engine/apps/$case_name"
    cd "$engine/apps/$case_name"
    config mongodb "mongo:$from"
    run "$native" start --format=json >"$engine/$case_name-source.json"
    mongo_query 'db.proof.insertOne({_id:1,value:"keep"})' >/dev/null
    local query='print(EJSON.stringify(db.proof.findOne({_id:1})))'
    mongo_query "$query" >"$engine/$case_name-before.json"
    run "$native" destroy --keep-data --yes --format=json >"$engine/$case_name-keep.json"
    config mongodb mongo:7
    local result=$engine/$case_name-target.json
    if [[ $outcome == ready ]]; then
        run "$native" start --format=json >"$result"
    else
        if run "$native" start --format=json >"$result"; then exit 1; fi
        tail -1 "$result" | jq -e --arg fcv "$from.0" '
            (.envelope // .).error | ._tag == "ServiceNotReadyError" and .exitCode == 62
            and .image == "mongo:7" and .dataVersion.evidence == "server" and .dataVersion.dataVersion == $fcv' >/dev/null
        config mongodb "mongo:$from"
        run "$native" start --format=json >"$engine/$case_name-restart.json"
    fi
    mongo_query "$query" >"$engine/$case_name-after.json"
    cmp "$engine/$case_name-before.json" "$engine/$case_name-after.json"
    printf 'MongoDB %s → 7: %s; same documents readable\n' "$from" "$outcome"
)

prove_untracked_refusal() (
    local case_name=$1
    mkdir "$engine/apps/$case_name"
    cd "$engine/apps/$case_name"
    config postgres postgres:15
    local web
    web=$(printf '  web:\n    type: lando\n    image: %s\n    command: ["sleep", "3600"]\n    routes: []' "$helper")
    printf '%s\n' "$web" >>.lando.yml
    run "$reference" start --format=json >"$engine/$case_name-source.json"
    run "$reference" stop --format=json >"$engine/$case_name-stop.json"
    printf 'name: %s\nservices:\n%s\n' "$case_name" "$web" >.lando.yml
    run "$reference" start --format=json >"$engine/$case_name-without-db.json"
    config postgres postgres:16
    printf '%s\n' "$web" >>.lando.yml
    if run "$native" start --format=json >"$engine/$case_name-refusal.json"; then exit 1; fi
    tail -1 "$engine/$case_name-refusal.json" | jq -e '
        (.envelope // .).error | ._tag == "ServiceDataVersionError" and
        .dataVersion == {direction:"upgrade",evidence:"record",dataVersion:"15",imageVersion:"16"}' >/dev/null
    printf 'PostgreSQL 15 → 16: refused after re-adding a service not covered by the applied plan\n'
)

prove_refusal mu mariadb mariadb:10.6 mariadb:11.4 mariadb-data upgrade
prove_refusal md mariadb mariadb:11.4 mariadb:10.6 mariadb-data downgrade
prove_refusal pg postgres postgres:15 postgres:16 postgresql-data upgrade
prove_untracked_refusal pa
prove_mongo m6 6 ready
prove_mongo m5 5 refused
