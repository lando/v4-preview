#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
native=$PWD/dist/lando
home=$(mktemp -d /tmp/opencode/bl-setup-docker.XXXXXXXX)
mkdir "$home/fakes"
printf '#!/bin/sh\nexit 1\n' >"$home/fakes/sudo"
chmod 0700 "$home/fakes/sudo"
socket="$home/docker.sock"
run() {
    env -i HOME="$home" DOCKER_HOST="unix://$socket" PATH="$home/fakes:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 "$native" "$@"
}
flags=(setup --provider=docker --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --yes --format=json)
status=0
run "${flags[@]}" >"$home/missing.json" || status=$?
[[ $status == 1 && ! -d $home/.config && ! -d $home/.local ]]

coproc ENGINE {
    exec python3 - "$socket" "$home/requests" <<'PY'
from pathlib import Path
import socket
import sys

with socket.socket(socket.AF_UNIX) as server:
    server.bind(sys.argv[1])
    server.listen()
    print("ready", flush=True)
    while True:
        with server.accept()[0] as client, client.makefile("rb") as body:
            request = body.readline().decode("ascii").strip()
            while body.readline() not in (b"\r\n", b""):
                pass
            with Path(sys.argv[2]).open("a") as log:
                print(request, file=log)
            payload = b'{"ID":"docker-setup-fixture","ServerVersion":"27.1.1"}'
            status = b"200 OK" if request == "GET /v1.44/info HTTP/1.1" else b"418 Unexpected"
            client.sendall(b"HTTP/1.1 " + status + b"\r\nConnection: close\r\nContent-Length: " +
                           str(len(payload)).encode("ascii") + b"\r\n\r\n" + payload)
PY
}
peer=$ENGINE_PID
trap 'kill "$peer" 2>/dev/null || :; wait "$peer" 2>/dev/null || :' EXIT
read -r -t 5 -u "${ENGINE[0]}" ready
[[ $ready == ready ]]
run "${flags[@]}" --dry-run >"$home/preview.json"
[[ ! -d $home/.config && ! -d $home/.local ]]
run "${flags[@]}" >"$home/result.json"
grep -Eq '^defaultProvider: .*docker' "$home/.config/lando/config.yml"
data="$home/.local/share/lando"
[[ ! -e $data/runtime && ! -e $data/providers/provider-lando/setup-state.json ]]
python3 - "$home" <<'PY'
import json
from pathlib import Path
import sys

home = Path(sys.argv[1])
def read_json(name: str) -> dict:
    return json.loads((home / name).read_text())

assert read_json("missing.json")["error"]["_tag"] == "ProviderUnavailableError"
preview = read_json("preview.json")["result"]
assert preview["dryRun"] and preview["providerId"] == "docker" and preview["selectionSource"] == "flag"
assert read_json("result.json")["result"]["providerId"] == "docker"
record = read_json(".local/share/lando/setup/readiness.json")
assert record["providerId"] == "docker" and "runtimeService" not in record
assert set((home / "requests").read_text().splitlines()) == {"GET /v1.44/info HTTP/1.1"}
print("Docker setup probed only the selected engine, recorded Docker, and never installed a managed engine.")
PY

home=$(mktemp -d /tmp/opencode/bl-setup-docker-global.XXXXXXXX)
mkdir -p "$home/fakes" "$home/.local/share/lando/global"
printf '#!/bin/sh\nexit 1\n' >"$home/fakes/sudo"
chmod 0700 "$home/fakes/sudo"
printf 'keep this global state\n' >"$home/.local/share/lando/global/receipt"
status=0
run "${flags[@]}" >"$home/blocked.json" || status=$?
[[ $status == 1 && ! -e $home/.config/lando/config.yml ]]
[[ $(<"$home/.local/share/lando/global/receipt") == 'keep this global state' ]]
printf 'A provider switch refused before replacing existing global state.\n'
