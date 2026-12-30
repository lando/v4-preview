#!/usr/bin/env bash
# bash native/sql/test-import-live.sh NATIVE REFERENCE [DISPOSABLE_ENGINE_NAME]
set -euo pipefail
native=$(realpath "$1")
reference=$(realpath "$2")
name=${3:-sql-import-$(date +%s)-$$}
[[ $name =~ ^[a-z0-9-]+$ ]]
engine=/tmp/opencode/bl-eng-$name
socket=$engine/.local/share/lando/runtime/run/podman.sock
run() { sh /tmp/opencode/bl-env.sh "$engine" "$@"; }
cleanup() {
    if [[ -S $socket ]]; then
        (cd "$engine"; run "$reference" poweroff --format=json >poweroff-native-import-test.json)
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

config() {
    local app=$1 type=$2
    mkdir "$engine/apps/$app"
    cd "$engine/apps/$app"
    cat >.lando.yml <<EOF
name: $app
services:
  db:
    type: $type
    creds:
      database: proof
      password: Staged-Import-Password
    routes: []
EOF
    run "$reference" start --format=json >start.json
}

pg() {
    run "$reference" exec --service=db -- sh -ec \
        'PGPASSWORD=$LANDO_DB_PASSWORD exec psql -X -h 127.0.0.1 -p "$LANDO_DB_PORT" -U "$LANDO_DB_USER" -d "$LANDO_DB_NAME" -At -v ON_ERROR_STOP=1 -c "$1"' psql "$1"
}

prove_postgres() (
    local baseline=$engine/pg-import-before-$$
    local path=$engine/pg-import-$$.sql
    local query="SELECT count(*), count(word), sum(octet_length(body)), md5(string_agg(md5(body || coalesce(word,'')), '' ORDER BY id)) FROM example"
    config "ipg-source-$$" postgres:15
    pg "CREATE TABLE example (id int PRIMARY KEY, word text, body text);
        INSERT INTO example SELECT i, CASE WHEN i % 2 = 0 THEN '雪🧪' ELSE NULL END,
        repeat(md5(i::text), 96) || i FROM generate_series(1, 1024) AS i" >seed.log
    pg "$query" >"$baseline"
    run "$reference" db:export "$path" --service db --yes --format=json >export.json
    gzip -c "$path" >"$path.gz"

    config "ipg-reference-$$" postgres:15
    pg "CREATE TABLE example AS SELECT 1 AS id, 'stale' AS word, 'before' AS body" >seed.log
    run "$reference" db:import "$path" --service db --yes --format=json >import.json
    pg "$query" >"$baseline.ref"
    diff -u "$baseline" "$baseline.ref"

    for format in sql gz; do
        local dump=$path
        if [[ $format == gz ]]; then dump=$path.gz; fi
        config "ipg-native-$format-$$" postgres:15
        pg "CREATE TABLE example AS SELECT 1 AS id, 'stale' AS word, 'before' AS body" >seed.log
        if ! run "$native" db:import "$dump" --service db --yes --format=json >import.json; then
            cat import.json >&2
            exit 1
        fi
        jq -e '(.envelope // .) | .ok and (.result.recoverySnapshotId | length > 0)' import.json >/dev/null
        pg "$query" >after
        diff -u "$baseline.ref" after
        printf 'PostgreSQL %s: native import contents match the reference\n' "$format"
    done
)

prove_postgres
