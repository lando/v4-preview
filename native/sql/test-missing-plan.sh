#!/usr/bin/env bash
# bash native/sql/test-missing-plan.sh NATIVE REFERENCE
set -euo pipefail
native=$(realpath "$1")
reference=$(realpath "$2")
home=$(mktemp -d /tmp/opencode/db-missing-plan.XXXXXX)
trap 'rm -rf -- "$home"' EXIT
mkdir "$home/app"
cd "$home/app"
cat >.lando.yml <<'EOF'
name: freshdata
services:
  db:
    type: postgres:15
    routes: []
EOF

failure() {
    local bin=$1 command=$2
    if env -i HOME="$home" PATH=/usr/bin:/bin TERM=dumb LANDO_TELEMETRY=0 \
        "$bin" "$command" dump.sql --format=json >"$home/result.json"; then
        echo "$command unexpectedly accepted an app with no applied plan" >&2
        return 1
    fi
    jq -S -e -s '
        map((.envelope // .) | select(.ok == false) | .error) |
        if length == 1 and .[0]._tag == "PlanReplanRequiredError" then .[0] else error("missing plan refusal") end
    ' "$home/result.json"
}

for command in db:export db:import; do
    failure "$reference" "$command" >"$home/reference.json"
    failure "$native" "$command" >"$home/native.json"
    diff -u "$home/reference.json" "$home/native.json"
    for implementation in reference native; do
        if env -i HOME="$home" PATH=/usr/bin:/bin TERM=dumb LANDO_TELEMETRY=0 \
            "${!implementation}" "$command" dump.sql >"$home/$implementation.txt" 2>&1; then
            echo "$command unexpectedly accepted an app with no applied plan" >&2
            exit 1
        fi
    done
    diff -u "$home/reference.txt" "$home/native.txt"
    test ! -e dump.sql
    printf '%s: missing-plan refusal matches the reference in text and JSON\n' "$command"
done
