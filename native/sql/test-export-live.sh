#!/usr/bin/env bash
# Run from any directory: bash native/sql/test-export-live.sh NATIVE REFERENCE
set -euo pipefail
native=$(realpath "$1")
reference=$(realpath "$2")
name=sql-export-$(date +%s)-$$
engine=$HOME/.local/opt/bl/e/$name
test ! -e "$engine"

run() { sh "$HOME/.local/opt/bl/tools/bl-env.sh" "$engine" "$@"; }
cleanup() {
    if [[ -S "$engine/.local/share/lando/runtime/run/podman.sock" ]]; then
        (cd "$engine"; run "$reference" poweroff --format=json >poweroff.json) || return
    fi
}
trap cleanup EXIT
~/.local/opt/blood-clang/new-engine.sh "$name"

config() {
    local directory=$1 type=$2
    mkdir "$engine/apps/$directory"
    cat >"$engine/apps/$directory/.lando.yml" <<EOF
name: $directory
services:
  db:
    type: $type
    creds:
      database: sqlproof
      password: Copy-Proof-Password
    routes: []
EOF
}

pg() {
    run "$reference" exec --service=db -- sh -ec \
        'PGPASSWORD=$LANDO_DB_PASSWORD exec psql -X -h 127.0.0.1 -p "$LANDO_DB_PORT" -U "$LANDO_DB_USER" -d "$LANDO_DB_NAME" -At -v ON_ERROR_STOP=1 -c "$1"' psql "$1"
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

round_trip() {
    local family=$1 type=$2 seed=$3 query=$4
    local dump=$engine/$family.sql.gz directory=$engine/apps
    config "$family-source" "$type"
    config "$family-target" "$type"
    (
        cd "$directory/$family-source"
        run "$reference" start --format=json >"$engine/$family-source-start.json"
        "$family" "$seed" >"$engine/$family-seed.log"
        "$family" "$query" >"$engine/$family-before"
        test -s "$engine/$family-before"
        run "$native" db:export "$dump" --format=json >"$engine/$family-export.json"
        test "$(stat -c %a "$dump")" = 600
        [[ -s "$dump" ]]
    )
    (
        cd "$directory/$family-target"
        run "$reference" start --format=json >"$engine/$family-target-start.json"
        run "$reference" db:import "$dump" --yes --format=json >"$engine/$family-import.json"
        "$family" "$query" >"$engine/$family-after"
    )
    diff -u "$engine/$family-before" "$engine/$family-after"
    printf '%s: native export → reference import, content matched\n' "$family"
}

round_trip pg postgres:16 \
    "CREATE TABLE proof (id int PRIMARY KEY, text_value text, bin bytea, payload text); ALTER TABLE proof ALTER COLUMN payload SET STORAGE EXTERNAL; INSERT INTO proof SELECT i, CASE WHEN i % 2 = 0 THEN '雪🧪' ELSE NULL END, decode('00ff', 'hex'), repeat('z', 1000000) || i FROM generate_series(1,220) AS i;" \
    "SELECT count(*), count(text_value), min(text_value), min(encode(bin,'hex')), sum(octet_length(payload)), md5(string_agg(md5(payload || encode(bin,'hex') || coalesce(text_value,'')), '' ORDER BY id)), pg_total_relation_size('proof') >= 200000000 FROM proof;"
[[ $(cut -d '|' -f 5 "$engine/pg-before") -ge 200000000 ]]
[[ $(cut -d '|' -f 7 "$engine/pg-before") == t ]]

round_trip maria mariadb:11.4 \
    "CREATE TABLE proof (id int PRIMARY KEY, text_value varchar(16) CHARACTER SET utf8mb4, bin varbinary(8)); INSERT INTO proof VALUES (1,CONVERT(0xE99BAAF09FA7AA USING utf8mb4),0x00ff),(2,NULL,0xff00);" \
    "SELECT COUNT(*), COUNT(text_value), SHA2(GROUP_CONCAT(CONCAT_WS(':',id,IFNULL(HEX(text_value),'NULL'),HEX(bin)) ORDER BY id),256) FROM proof;"

round_trip mongo mongodb:7 \
    'db.proof.insertMany([{_id:1,value:"雪🧪",bytes:BinData(0,"AP8=")},{_id:2,value:null,bytes:BinData(0,"/wA=")}]); db.createCollection("empty");' \
    'print(EJSON.stringify({count:db.proof.countDocuments(),state:db.proof.find().sort({_id:1}).toArray(),collections:db.getCollectionNames().sort()}));'

(
    cd "$engine/apps/pg-source"
    mkdir "$engine/cancel"
    output=$engine/cancel/previous.sql
    printf 'previous dump\n' >"$output"
    exec_capture=$engine/cancel.json
    (exec sh "$HOME/.local/opt/bl/tools/bl-env.sh" "$engine" "$native" db:export "$output" --yes --format=json >"$exec_capture") &
    child=$!
    deadline=$((SECONDS + 20))
    staged=
    while kill -0 "$child" 2>/dev/null && ((SECONDS < deadline)); do
        staged=$(find "$engine/cancel" -type f ! -name previous.sql -size +0c -print -quit)
        [[ -z $staged ]] || break
    done
    kill -INT "$child" 2>/dev/null || :
    status=0
    wait "$child" || status=$?
    [[ -n $staged && $status == 130 ]]
    [[ $(cat "$output") == 'previous dump' ]]
    [[ $(find "$engine/cancel" -type f | wc -l) == 1 ]]

    mkdir "$engine/full"
    # The CLI keeps its real uid for engine admission; only the mount holder is in the user namespace.
    coproc FULL_MOUNT {
        exec unshare --user --map-root-user --mount sh -ec '
            mount -t tmpfs -o size=64k tmpfs "$1"
            printf "%s\n" "$$"
            read -r done
        ' isolated "$engine/full"
    }
    holder=$FULL_MOUNT_PID
    read -r mount_pid <&"${FULL_MOUNT[0]}"
    full="/proc/$mount_pid/root$engine/full"
    output=$full/previous.sql
    printf 'previous dump\n' >"$output"
    if run "$native" db:export "$output" --yes --format=json >"$engine/full.json"; then exit 1; fi
    grep -Fq 'Could not publish the database dump' "$engine/full.json"
    [[ $(cat "$output") == 'previous dump' ]]
    [[ $(find "$full" -type f | wc -l) == 1 ]]
    printf '\n' >&"${FULL_MOUNT[1]}"
    wait "$holder"
    printf 'PostgreSQL: cancel after writing and full tmpfs preserved previous output\n'
)

(
    cd "$engine/apps/maria-source"
    output=$engine/maria.sql.gz
    sha256sum "$output" >"$engine/maria-dump.sha256"
    if run "$native" db:export "$output" --format=json >"$engine/unconfirmed.json"; then exit 1; fi
    grep -Fq 'CommandConfirmationError' "$engine/unconfirmed.json"
    maria "SET @rotate = CONCAT('SET PASSWORD = ', QUOTE(PASSWORD(UUID()))); PREPARE rotate FROM @rotate; EXECUTE rotate;" \
        >"$engine/maria-password.log"
    if run "$native" db:export "$output" --yes --format=json >"$engine/wrong-password.json" 2>"$engine/wrong-password.err"; then
        exit 1
    fi
    grep -Fq 'could not read the database character set and collation' "$engine/wrong-password.json"
    if grep -Fq 'Copy-Proof-Password' \
        "$engine/wrong-password.json" "$engine/wrong-password.err" \
        "$engine/.local/share/lando/runtime/run/service.log" "$engine"/*-export.json; then exit 1; fi
    sha256sum --check "$engine/maria-dump.sha256"
    printf 'MariaDB: unconfirmed overwrite and wrong credentials preserved previous output\n'
)
