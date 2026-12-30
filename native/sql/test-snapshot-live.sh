#!/usr/bin/env bash
# Run from any directory: bash native/sql/test-snapshot-live.sh NATIVE REFERENCE [DISPOSABLE_ENGINE_NAME]
set -euo pipefail
native=$(realpath "$1")
reference=$(realpath "$2")
name=${3:-sql-snapshot-$(date +%s)-$$}
[[ $name =~ ^[a-z0-9-]+$ ]]
engine=$HOME/.local/opt/bl/e/$name
socket=$engine/.local/share/lando/runtime/run/podman.sock
run() { sh "$HOME/.local/opt/bl/tools/bl-env.sh" "$engine" "$@"; }
cleanup() {
    if [[ -S "$socket" ]]; then
        (cd "$engine"; run "$reference" poweroff --format=json >poweroff-native-snapshot-test.json)
    fi
}
test ! -S "$socket"
trap cleanup EXIT
if [[ $# == 2 ]]; then
    test ! -e "$engine"
    ~/.local/opt/blood-clang/new-engine.sh "$name"
else
    test -d "$engine/apps"
    (cd "$engine"; run "$reference" setup --provider=lando --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --yes)
fi

pg() {
    run "$reference" exec --service=db -- psql -X -U lando -d "$app" -At -v ON_ERROR_STOP=1 -c "$1"
}

maria() {
    run "$reference" exec --service=db -- sh -ec \
        'MYSQL_PWD=$LANDO_DB_PASSWORD exec mariadb -h 127.0.0.1 -P "$LANDO_DB_PORT" -u "$LANDO_DB_USER" -D "$LANDO_DB_NAME" -N -B -e "$1"' mariadb "$1"
}

mongo() {
    run "$reference" exec --service=db -- mongosh --nodb --quiet --eval \
        'db=connect(`mongodb://${encodeURIComponent(process.env.LANDO_DB_USER)}:${encodeURIComponent(process.env.LANDO_DB_PASSWORD)}@127.0.0.1:${process.env.LANDO_DB_PORT}/${process.env.LANDO_DB_NAME}?authSource=admin`)' \
        --eval "$1"
}

round_trip() (
    local family=$1 type=$2 compression=$3 seed=$4 mutate=$5 query=$6 app
    app=snap-$family-$$
    local fixture=$engine/apps/$app
    mkdir "$fixture"
    cd "$fixture"
    printf 'name: %s\nservices:\n  db:\n    type: %s\n    routes: []\n' "$app" "$type" >.lando.yml
    run "$reference" start --format=json >start.json
    "$family" "$seed" >seed.log
    "$family" "$query" >before
    test -s before
    run "$native" db:snapshot --service db --compression "$compression" --format=json >snapshot.json
    local id
    id=$(jq -er '.result.snapshotId' snapshot.json)
    run "$native" db:snapshots --service db --format=json >native-list.json
    run "$reference" db:snapshots --service db --format=json >reference-list.json
    jq -e --arg id "$id" '[.result.snapshots[].id] == [$id]' native-list.json >/dev/null
    jq -e --arg id "$id" '[.result.snapshots[].id] == [$id]' reference-list.json >/dev/null
    "$family" "$mutate" >mutate.log
    "$family" "$query" >changed
    if cmp -s before changed; then exit 1; fi
    run "$reference" db:restore "$id" --service db --yes --format=json >restore.json
    "$family" "$query" >restored
    diff -u before restored
    printf '%s: reference restored complete contents from native %s capture\n' "$family" "$compression"
    if [[ $family == pg ]]; then
        run "$reference" stop --format=json >stop.json
        local volume generation key digest publication
        volume=$(jq -er '.result.snapshots[0].store.store' reference-list.json)
        generation=$(jq -er '.result.snapshots[0].sourceVolumeGeneration' reference-list.json)
        key=$(jq -cn --arg endpoint "endpoint:unix://$socket" --arg volume "$volume" '[$endpoint,$volume]')
        digest=$(printf '%s' "$key" | sha256sum)
        publication=$engine/.local/share/lando/volume-publication/${digest%% *}.json
        mkdir -p "$(dirname "$publication")"
        (
            umask 077
            jq -n --arg key "$key" --arg volume "$volume" --arg generation "$generation" \
                --arg root "$fixture" --arg id "$id" '{
                version:3,writtenBy:"test-fixture",
                data:{state:"publishing",coordinationKey:$key,nativeName:$volume,generation:$generation,
                      ownerRoot:$root,providerId:"lando",transactionId:$id,operation:"import",startedAt:(now | todate)}
            }' >"$publication"
        )
        if run "$native" start --format=json >start-pending.json; then
            echo "Native start opened a database with a pending publication" >&2
            exit 1
        fi
        jq -e '(.envelope // .).error | ._tag == "ServiceDataVersionError" and .dataVersion.evidence == "guard"' \
            start-pending.json >/dev/null
        run "$reference" start --format=json >start-reconciled.json
        test ! -e "$publication"
        "$family" "$query" >reconciled
        diff -u before reconciled
    fi
)

round_trip pg postgres:15 none \
    "CREATE TABLE proof (id int PRIMARY KEY, value text); INSERT INTO proof VALUES (1,'雪'),(2,NULL);" \
    "DELETE FROM proof WHERE id=1" "SELECT id,value FROM proof ORDER BY id"
round_trip maria mariadb:11.4 gzip \
    "CREATE TABLE proof (id int PRIMARY KEY, value varbinary(10)); INSERT INTO proof VALUES (1,0x00ff),(2,NULL);" \
    "UPDATE proof SET value=0xff00 WHERE id=1" "SELECT id,HEX(value) FROM proof ORDER BY id"
round_trip mongo mongodb:7 zstd \
    'db.proof.insertMany([{_id:1,value:"雪"},{_id:2,value:null}])' \
    'db.proof.deleteOne({_id:1})' 'print(EJSON.stringify(db.proof.find().sort({_id:1}).toArray()))'
