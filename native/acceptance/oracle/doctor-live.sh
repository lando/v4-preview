#!/usr/bin/env bash
set -euo pipefail

# Pass an idle engine home that `new-engine.sh NAME` made, which prints its path.
lab=$(realpath -- "${1:?disposable engine home}")
reference=$(realpath -- "${2:?reference binary}")
native=$(realpath -- "${3:?native binary}")
[[ ${lab%/*} = "$HOME/.local/opt/bl/e" ]] || { echo 'Not an engine home made by new-engine.sh.' >&2; exit 2; }
[[ -d "$lab/apps" && -x $reference && -x $native && ${reference##*/} = lando && ${native##*/} = lando ]] || exit 2
data=$lab/.local/share/lando
socket=$data/runtime/run/podman.sock
[[ ! -e $socket && ! -L $socket && -d "$data/runtime/bin" ]] || exit 2
out=$(mktemp -d "$lab/doctor-live.XXXXXX")
project=$(mktemp -d "$lab/apps/doctor-matrix.XXXXXX")
conf=$lab/.config/lando/config.yml
cp -- "$conf" "$out/config.original"
mkdir "$out/bin"
printf '#!/bin/sh\nexit 1\n' > "$out/bin/sudo"
chmod 700 "$out/bin/sudo"

run() {
    env -i HOME="$lab" PATH="$out/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_CONFIG__TELEMETRY__ENABLED=false \
        TERM=dumb LANG=C.UTF-8 "${wsl[@]}" "${extra_env[@]}" "$@"
}

# DOCTOR_WSL=1 runs both programs as inside WSL.
wsl=()
[[ -z ${DOCTOR_WSL:-} ]] || wsl=(WSL_DISTRO_NAME=Ubuntu WSL_INTEROP=/run/WSL/1_interop)

extra_env=()
close_engine() {
    extra_env=()
    run "$reference" poweroff --format=json > "$out/poweroff.json" || return
    [[ ! -S $socket ]]
}

cleanup() {
    if [[ -n ${applied:-} && -f "$out/applied.json" ]]; then mv -- "$out/applied.json" "$applied"; fi
    if [[ -n ${route:-} && -f "$out/route.yml" ]]; then mv -- "$out/route.yml" "$route"; fi
    if [[ -n ${cert:-} && -f "$out/route.crt" ]]; then cp -- "$out/route.crt" "$cert"; fi
    if [[ -S $socket ]]; then
        close_engine || printf 'Disposable runtime may still be active: %s\n' "$socket" >&2
    fi
    cp -- "$out/config.original" "$conf"
    printf 'Captures: %s\n' "$out"
}
trap cleanup EXIT

# Use an explicit high port pair rather than competing for the defaults on this host.
printf 'defaultProvider: lando\nrouter:\n  portHelper: false\n  httpPort: 49163\n  httpsPort: 49164\n' > "$conf"
cd "$project"
app=${project##*/}
app=${app,,}
app=${app//./-}
cat > .lando.yml <<EOF
name: $app
services:
  web:
    type: nginx
    healthcheck:
      command: "test -f /app/healthy"
      intervalSeconds: 1
      timeoutSeconds: 1
      retries: 1
      startPeriodSeconds: 0
EOF
touch healthy

mismatches=0
capture() {
    local state=$1 name=$2 format=$3 binary=$reference code=0
    shift 3
    [[ $name = reference ]] || binary=$native
    run "$binary" doctor --format="$format" "$@" </dev/null \
        > "$out/$state-$name.$format" 2> "$out/$state-$name.$format.stderr" || code=$?
    printf '%s\n' "$code" > "$out/$state-$name.$format.exit"
}

compare() {
    local state=$1 name format
    shift
    for name in reference native; do
        for format in json text; do capture "$state" "$name" "$format" --app "$@"; done
    done
    judge "$state"
}

# Each run repairs what it finds, so each gets a service stopped afresh. The
# second run sees what the first one repaired.
compare_repair() {
    local state=$1 service=$2 name format
    for name in reference native; do
        for format in json text; do
            run "$reference" global:stop --service="$service" --format=json > "$out/$state-$name-$format-stop.json"
            capture "$state" "$name" "$format" --fix --section=subsystems
            capture "$state-again" "$name" "$format" --fix --section=subsystems
        done
    done
    judge "$state"
    judge "$state-again"
}

judge() {
    local state=$1
    if ! python3 -B - "$out" "$state" <<'PY'
import json
import difflib
import re
import sys
from pathlib import Path

root, state = Path(sys.argv[1]), sys.argv[2]
def unique(pairs):
    keys = [key for key, _ in pairs]
    if len(keys) != len(set(keys)):
        sys.exit(f"{state}: a JSON object repeats a key: {keys}")
    return dict(pairs)

def load(name):
    report = json.loads((root / f"{state}-{name}.json").read_text(), object_pairs_hook=unique)
    checks = report["result"]["checks"]
    ids = [row["id"] for row in checks]
    if len(ids) != len(set(ids)):
        sys.exit(f"{state}: {name} repeats a check id")
    return (
        (root / f"{state}-{name}.json.exit").read_text().strip(),
        {row["id"]: row for row in checks},
        report["result"]["skipped"],
    )

expected_code, expected, expected_skips = load("reference")
actual_code, actual, actual_skips = load("native")
different = [
    (key, expected.get(key), actual.get(key)) for key in sorted(expected.keys() | actual.keys())
    if expected.get(key) != actual.get(key)
]
print(f"{state}: exit {expected_code}/{actual_code}; checks {len(expected)}/{len(actual)};"
      f" {len(different)} different; skips equal={expected_skips == actual_skips}")
for key, ref, native in different:
    print(f"  {key}: reference={ref!r} native={native!r}")
for label, left, right in [
    ("reference", expected_skips, actual_skips), ("native", actual_skips, expected_skips)
]:
    for skip in left:
        if skip not in right:
            print(f"  {label} skip: {skip['section']}/{skip.get('check', '')}: {skip['reason']}")

def text(name, suffix):
    value = (root / f"{state}-{name}.text{suffix}").read_text()
    if not suffix:
        return re.sub(r"^(version: [0-9]+\.[0-9]+\.[0-9]+-dev)\+[\w.-]+$", r"\1+BUILD", value, flags=re.M)
    return re.sub(r"\((?:[0-9]+ms|[0-9]+(?:\.[0-9]+)?s)\)$", "(DURATION)", value, flags=re.M)

text_equal = True
for suffix in ("", ".stderr", ".exit"):
    ref, native = text("reference", suffix), text("native", suffix)
    if ref != native:
        text_equal = False
        print("".join(difflib.unified_diff(ref.splitlines(True), native.splitlines(True),
            f"reference.text{suffix}", f"native.text{suffix}")), end="")
print(f"  text stdout, stderr, and exit equal={text_equal}")
sys.exit(bool(different) or expected_code != actual_code or expected_skips != actual_skips or not text_equal)
PY
    then
        mismatches=$((mismatches + 1))
    fi
}

start_app() { run "$reference" start --format=json > "$out/start-$1.json"; }
engine() {
    [[ -S $socket && ! -L $socket && -f "$data/runtime/run/podman.pid.launch.json" ]] || return 2
    env -i PATH=/usr/bin:/bin curl --silent --show-error --fail --max-time 25 \
        --unix-socket "$socket" "$@"
}
api() { engine "http://localhost/v6.0.0/$1" "${@:2}"; }

start_app healthy
compare healthy

run "$reference" stop --format=json > "$out/app-stop.json"
compare service-stopped
start_app resumed

container=$(api 'containers/json' | python3 -B -c \
    'import json,sys; print(next(r["Id"] for r in json.load(sys.stdin) if r["Labels"].get("dev.lando.app") == sys.argv[1] and r["Labels"].get("dev.lando.service") == "web"))' "$app")
mv -- healthy "$out/healthy"
for ((i=0; i<40; i++)); do
    api "containers/$container/json" > "$out/container-health.json"
    if python3 -B -c 'import json,sys; s=json.load(open(sys.argv[1]))["State"]; sys.exit(s.get("Health",{}).get("Status")!="unhealthy")' "$out/container-health.json"; then
        break
    fi
    sleep 1
done
[[ $i -lt 40 ]] || { echo 'Fixture never became unhealthy' >&2; exit 2; }
compare service-unhealthy
mv -- "$out/healthy" healthy

applied=$data/plugin-state/@lando/provider-lando/applied-plans/$app.json
owner=$(python3 -B -c 'import json,sys; print(json.load(open(sys.argv[1]))["data"]["identity"]["ownerKey"])' "$applied")
[[ $owner =~ ^[0-9a-f]{64}$ ]] || exit 2
dynamic=$data/global/proxy-traefik/dynamic
route=$dynamic/routes-$owner.yml
mv -- "$route" "$out/route.yml"
compare route-missing
mv -- "$out/route.yml" "$route"

run "$reference" global:stop --service=traefik --format=json > "$out/router-stop.json"
compare traefik-stopped
compare_repair traefik-repaired traefik
compare_repair ssh-agent-repaired ssh-agent
start_app router-resumed

cert="$dynamic/certs/$owner.crt"
cp -- "$cert" "$out/route.crt"
printf 'invalid replacement certificate\n' > "$cert"
compare certificate-replaced
mv -- "$out/route.crt" "$cert"

api 'volumes/create' -H 'Content-Type: application/json' \
    --data "{\"Name\":\"$app-unowned\",\"Labels\":{\"dev.lando.app\":\"$app\"}}" > "$out/unowned-volume.json"
compare unowned-volume
api "volumes/$app-unowned" -X DELETE >/dev/null

mv -- "$applied" "$out/applied.json"
printf 'damaged applied plan\n' > "$applied"
compare damaged-applied-record
mv -- "$out/applied.json" "$applied"

image=$(api "containers/$container/json" | python3 -B -c 'import json,sys; print(json.load(sys.stdin)["Image"])')
foreign=$(api 'containers/create' -H 'Content-Type: application/json' \
    --data "{\"Image\":\"$image\",\"Cmd\":[\"sleep\",\"120\"]}" |
    python3 -B -c 'import json,sys; print(json.load(sys.stdin)["Id"])')
[[ $foreign =~ ^[0-9a-f]{64}$ ]] || exit 2
api "containers/$foreign/start" -X POST >/dev/null
api "networks/lando-$app/connect" -H 'Content-Type: application/json' \
    --data "{\"Container\":\"$foreign\"}" >/dev/null
compare foreign-container-on-network
api "containers/$foreign?force=true" -X DELETE >/dev/null

second="$out/second-installation"
mkdir -p "$second/app"
mkdir -p "$second/conf"
printf 'defaultProvider: docker\n' > "$second/conf/config.yml"
printf 'name: %s\nservices:\n  web:\n    type: nginx\n    routes: []\n' "$app-peer" > "$second/app/.lando.yml"
extra_env=("DOCKER_HOST=unix://$socket" "LANDO_USER_DATA_ROOT=$second/data"
    "LANDO_USER_CACHE_ROOT=$second/cache" "LANDO_USER_CONF_ROOT=$second/conf"
    "LANDO_SYSTEM_PLUGIN_ROOT=$second/plugins")
cd "$second/app"
if run "$reference" start --format=json > "$out/start-second-installation.json"; then
    compare second-installation --provider=docker
    run "$reference" stop --format=json > "$out/stop-second-installation.json"
else
    echo "second-installation: fixture failed to start; see $out/start-second-installation.json" >&2
    mismatches=$((mismatches + 1))
fi
extra_env=()
cd "$project"

# A worker that was killed leaves its record behind when the engine stops.
worker=$(echo "$data/run/$app-"*)
[[ -f "$worker/worker.json" ]] || { echo 'Fixture has no host-proxy worker record' >&2; exit 2; }
cp -a -- "$worker" "$out/worker"
close_engine
compare engine-off
[[ ! -e $worker ]] || mv -- "$worker" "$out/worker-after-poweroff"
cp -a -- "$out/worker" "$worker"
compare engine-off-stale-worker
rm -r -- "$worker"

[[ $mismatches -eq 0 ]]
