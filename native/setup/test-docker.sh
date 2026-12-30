#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh
native=$PWD/dist/lando
root=$(mktemp -d /tmp/bl-setup-docker.XXXXXXXX)
peer=
cleanup() {
    if [[ -n $peer ]]; then
        kill "$peer" 2>/dev/null || :
        wait "$peer" 2>/dev/null || :
    fi
    remove_scratch "$root"
}
trap cleanup EXIT
home=$root/external
mkdir "$home"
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
run "${flags[@]}" --skip-provider --dry-run >"$home/skipped.json"
[[ ! -d $home/.config && ! -d $home/.local ]]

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
            if request == "GET /v6.0.0/libpod/info HTTP/1.1":
                version = b"5.8.0" if Path(sys.argv[1]).with_suffix(".old").exists() else b"6.0.0"
                payload = b'{"host":{"hostname":"fixture"},"store":{"graphRoot":"/fixture/storage"},"version":{"Version":"' + version + b'"}}'
                status = b"200 OK"
            elif request == "GET /v1.44/info HTTP/1.1":
                payload = b'{"ID":"docker-setup-fixture","ServerVersion":"27.1.1"}'
                status = b"200 OK"
            else:
                payload = b'{}'
                status = b"418 Unexpected"
            client.sendall(b"HTTP/1.1 " + status + b"\r\nConnection: close\r\nContent-Length: " +
                           str(len(payload)).encode("ascii") + b"\r\n\r\n" + payload)
PY
}
peer=$ENGINE_PID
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

podman_flags=(setup --provider=podman "${flags[@]:2}")
touch "$home/docker.old"
status=0
run "${podman_flags[@]}" >"$home/old-podman.json" || status=$?
[[ $status == 1 ]]
python3 - "$home/old-podman.json" <<'PY'
import json
import sys
with open(sys.argv[1]) as report:
    assert json.load(report)["error"]["_tag"] == "ProviderUnavailableError"
PY
grep -Eq '^defaultProvider: .*docker' "$home/.config/lando/config.yml"
rm -- "$home/docker.old"
run "${podman_flags[@]}" >"$home/podman.json"
python3 - "$home" <<'PY'
import json
from pathlib import Path
import sys

home = Path(sys.argv[1])
data = home / ".local/share/lando"
assert json.loads((home / "podman.json").read_text())["result"]["providerId"] == "podman"
assert json.loads((data / "setup/readiness.json").read_text())["providerId"] == "podman"
assert "podman" in (home / ".config/lando/config.yml").read_text()
assert not (data / "runtime").exists()
assert not (data / "providers/provider-podman/setup-state.json").exists()
assert "GET /v6.0.0/libpod/info HTTP/1.1" in (home / "requests").read_text().splitlines()
PY
mkdir -p "$data/providers/provider-lando"
printf '{"socketPath":"%s"}\n' "$socket" >"$data/providers/provider-lando/setup-state.json"
before=$(wc -l <"$home/requests")
status=0
run "${podman_flags[@]}" --dry-run >"$home/conflict.json" || status=$?
[[ $status == 1 && $(wc -l <"$home/requests") == "$before" ]]
grep -q 'socket is already managed by Lando' "$home/conflict.json"

run "${flags[@]}" --skip-provider >"$home/skipped-apply.json"
[[ $(wc -l <"$home/requests") == "$before" ]]
python3 - "$home" <<'PY'
import json
from pathlib import Path
import sys

home = Path(sys.argv[1])
assert "podman" in (home / ".config/lando/config.yml").read_text()
record = json.loads((home / ".local/share/lando/setup/readiness.json").read_text())
assert any(step["id"] == "provider" and step["status"] == "skipped" for step in record["steps"])
PY
printf 'External Podman setup recorded the verified engine; skip-provider made no engine requests or provider switch.\n'

home=$root/global
mkdir -p "$home/fakes" "$home/.local/share/lando/global"
printf '#!/bin/sh\nexit 1\n' >"$home/fakes/sudo"
chmod 0700 "$home/fakes/sudo"
printf 'keep this global state\n' >"$home/.local/share/lando/global/receipt"
status=0
run "${flags[@]}" >"$home/blocked.json" || status=$?
[[ $status == 1 && ! -e $home/.config/lando/config.yml ]]
[[ $(<"$home/.local/share/lando/global/receipt") == 'keep this global state' ]]
printf 'A provider switch refused before replacing existing global state.\n'
