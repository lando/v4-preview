#!/usr/bin/env bash
# bash native/sql/test-import-live.sh NATIVE REFERENCE [DISPOSABLE_ENGINE_NAME]
set -euo pipefail
umask 022
native=$(realpath "$1")
reference=$(realpath "$2")
name=${3:-sql-import-$(date +%s)-$$}
[[ $name =~ ^[a-z0-9-]+$ ]]
family_filter=${LANDO_IMPORT_FAMILY:-pg}
[[ $family_filter =~ ^(pg|maria|maria-failure|mysql)$ ]]
engine=$HOME/.local/opt/bl/e/$name
socket=$engine/.local/share/lando/runtime/run/podman.sock
run() { sh "$HOME/.local/opt/bl/tools/bl-env.sh" "$engine" "$@"; }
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

maria() {
    run "$reference" exec --service=db -- sh -ec \
        'MYSQL_PWD=$LANDO_DB_PASSWORD exec mariadb -h 127.0.0.1 -P "$LANDO_DB_PORT" -u "$LANDO_DB_USER" -D "$LANDO_DB_NAME" -N -B -e "$1"' mariadb "$1"
}

mysql() {
    run "$reference" exec --service=db -- sh -ec \
        'MYSQL_PWD=$LANDO_DB_PASSWORD exec mysql -h 127.0.0.1 -P "$LANDO_DB_PORT" -u "$LANDO_DB_USER" -D "$LANDO_DB_NAME" -N -B -e "$1"' mysql "$1"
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

    for format in sql gz; do
        local dump=$path reference_result
        if [[ $format == gz ]]; then dump=$path.gz; fi
        config "ipg-reference-$format-$$" postgres:15
        pg "CREATE TABLE example AS SELECT 1 AS id, 'stale' AS word, 'before' AS body" >seed.log
        run "$reference" db:import "$dump" --service db --yes --format=json >import.json
        reference_result=$PWD/import.json
        pg "$query" >"$baseline.ref"
        diff -u "$baseline" "$baseline.ref"
        config "ipg-native-$format-$$" postgres:15
        pg "CREATE TABLE example AS SELECT 1 AS id, 'stale' AS word, 'before' AS body" >seed.log
        if ! run "$native" db:import "$dump" --service db --yes --format=json >import.json; then
            cat import.json >&2
            exit 1
        fi
        jq -e '(.envelope // .) | .ok and (.result.recoverySnapshotId | length > 0)' import.json >/dev/null
        diff -u <(jq -S '(.envelope // .) | select(.ok == true) | .result | del(.recoverySnapshotId,.accelerated)' "$reference_result") \
            <(jq -S '(.envelope // .) | select(.ok == true) | .result | del(.recoverySnapshotId,.accelerated)' import.json)
        pg "$query" >after
        diff -u "$baseline.ref" after
        printf 'PostgreSQL %s: native import contents match the reference\n' "$format"
    done
)

prove_server() (
    local family=$1 type=$2 seed=$3 stale=$4 query=$5 extension=$6
    local dump=$engine/$family-import-$$.$extension expected=$engine/$family-import-expected-$$
    config "i$family-source-$$" "$type"
    "$family" "$seed" >seed.log
    "$family" "$query" >source-rows
    test -s source-rows
    run "$reference" db:export "$dump" --service db --yes --format=json >export.json
    gzip -c "$dump" >"$dump.gz"

    for format in "$extension" gz; do
        local input=$dump expect_json
        if [[ $format == gz ]]; then input=$dump.gz; fi
        config "i$family-reference-$format-$$" "$type"
        "$family" "$stale" >seed.log
        run "$reference" db:import "$input" --service db --yes --format=json >import.json
        expect_json=$PWD/import.json
        "$family" "$query" >"$expected"
        diff -u "$engine/apps/i$family-source-$$/source-rows" "$expected"
        config "i$family-native-$format-$$" "$type"
        "$family" "$stale" >seed.log
        if ! run "$native" db:import "$input" --service db --yes --format=json >import.json; then
            cat import.json >&2
            exit 1
        fi
        jq -e --arg input "$input" '(.envelope // .) | .ok and .result.file == $input and (.result.recoverySnapshotId | length > 0)' \
            import.json >/dev/null
        diff -u <(jq -S '(.envelope // .) | select(.ok == true) | .result | del(.recoverySnapshotId,.accelerated)' "$expect_json") \
            <(jq -S '(.envelope // .) | select(.ok == true) | .result | del(.recoverySnapshotId,.accelerated)' import.json)
        "$family" "$query" >after
        diff -u "$expected" after
        printf '%s %s: native import contents match the reference\n' "$family" "$format"
    done
)

prove_failed_maria() (
    config "imaria-failure-$$" mariadb:11.4
    maria 'CREATE TABLE proof (id int PRIMARY KEY); INSERT INTO proof VALUES (42); CREATE VIEW v AS SELECT id FROM proof'
    local query='SELECT id FROM v; SHOW TABLES'
    maria "$query" >before
    printf '%s\n' 'CREATE TABLE half (id int);' 'CREATE VIEW v AS SELECT id FROM proof;' >duplicate.sql
    printf '%s\n' 'CREATE TABLE half (id int);' 'CREATE TABL `Staged-Import-Password`;' >broken.sql
    gzip -c broken.sql >broken.gz
    head -c 12 broken.gz >truncated.gz

    local dump rc
    for dump in duplicate.sql broken.sql truncated.gz; do
        rc=0
        run "$native" db:import "$dump" --service db --yes --format=json >"$dump.json" || rc=$?
        test "$rc" -eq 1
        maria "$query" >after
        diff -u before after
        assert_no_staging
        case "$dump" in
            duplicate.sql|broken.sql)
                local code=1064
                if [[ $dump == duplicate.sql ]]; then code=1050; fi
                jq -e -s --arg code "ERROR $code" '
                    map((.envelope // .) | .error // empty) |
                    any(._tag == "DataTransferError" and .operation == "exec" and .exitCode == 1 and
                        .reason == "exit" and (.stderrTail | contains($code)) and
                        (.recoverySnapshotId | length > 0))
                ' "$dump.json" >/dev/null
                if grep -Fq 'Staged-Import-Password' "$dump.json"; then
                    echo "Database password escaped in $dump diagnostics" >&2
                    exit 1
                fi
                if [[ $dump == broken.sql ]]; then
                    jq -e -s 'any(.[]; ((.envelope // .).error.stderrTail // "") | contains("[redacted]"))' "$dump.json" >/dev/null
                fi
                local snapshot
                snapshot=$(jq -er -s '[.[] | (.envelope // .) | .error.recoverySnapshotId // empty] | first' "$dump.json")
                local sidecar
                sidecar=$(find "$engine/.local/share/lando/snapshots" -name "$snapshot.json" -print -quit)
                test -f "$sidecar"
                test -f "${sidecar%.json}.tar.zst"
                ;;
        esac
    done

    {
        printf '%s\n' 'CREATE TABLE half (id int);' 'SELECT SLEEP(45);'
        awk 'BEGIN { for (i=0; i<500000; i++) print "-- padding to keep the import stream open while the staged server waits" }'
    } >slow.sql
    local pid deadline active fd
    set -m
    sh "$HOME/.local/opt/bl/tools/bl-env.sh" "$engine" "$native" db:import slow.sql --service db --yes --format=json \
        >interrupted.json &
    pid=$!
    deadline=$((SECONDS + 150))
    active=false
    while kill -0 "$pid" 2>/dev/null && (( SECONDS < deadline )); do
        for fd in /proc/"$pid"/fd/*; do
            if [[ $(readlink "$fd" 2>/dev/null || :) == "$PWD/slow.sql" ]]; then
                if awk '$1 == "pos:" { exit !($2 > 0) }' "/proc/$pid/fdinfo/${fd##*/}" 2>/dev/null; then
                    active=true
                    break 2
                fi
            fi
        done
        sleep 0.05
    done
    kill -INT "$pid" 2>/dev/null || :
    rc=0
    wait "$pid" || rc=$?
    if [[ $active != true || $rc != 130 ]]; then
        cat interrupted.json >&2
        echo "Expected to interrupt the staged data stream (stream active=$active, exit=$rc)" >&2
        exit 1
    fi
    maria "$query" >after
    diff -u before after
    assert_no_staging

    run "$reference" stop --format=json >stopped.json
    rc=0
    run "$native" db:import broken.sql --service db --yes --format=json >stopped-import.json || rc=$?
    test "$rc" -eq 1
    if run "$reference" exec --service=db --format=json -- true >stopped-exec.json; then
        echo 'Import started a database that was stopped before the command' >&2
        exit 1
    fi
    jq -e -s 'any(.[]; (.envelope // .).error | ._tag == "ServiceExecError" and .details.containerState == "exited")' stopped-exec.json >/dev/null
    assert_no_staging
    printf '%s\n' 'MariaDB: invalid SQL, duplicate view, truncated gzip, and a stream interrupt left the original database ready'
)

assert_no_staging() {
    curl -fsS --unix-socket "$socket" 'http://d/v1.41/volumes' |
        jq -e '.Volumes | type == "array" and all(.[]; .Name | startswith("lando-db-stage-") | not)' >/dev/null
    curl -fsS --unix-socket "$socket" 'http://d/v1.41/containers/json?all=true' |
        jq -e '[.[] | .Names[] | select(startswith("/lando-db-server-") or startswith("/lando-db-storage-") or startswith("/lando-volume-archive-"))] | length == 0' >/dev/null
}

case "$family_filter" in
    pg) prove_postgres ;;
    maria-failure) prove_failed_maria ;;
    maria|mysql)
        type=mariadb:11.4
        if [[ $family_filter == mysql ]]; then type=mysql:8.0; fi
        prove_server "$family_filter" "$type" \
            'CREATE TABLE proof (id int PRIMARY KEY, word varbinary(16)); INSERT INTO proof VALUES (1,0xE99BAAF09FA7AA),(2,NULL)' \
            "CREATE TABLE proof (id int PRIMARY KEY, word varbinary(16)); INSERT INTO proof VALUES (3,0xFF00)" \
            'SELECT id, HEX(word) FROM proof ORDER BY id' sql
        if [[ $family_filter == maria ]]; then prove_failed_maria; fi
        ;;
esac
