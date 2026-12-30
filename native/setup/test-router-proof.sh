#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh
caller=$PWD/dist/setupcaller
native=$PWD/dist/lando
home=$(mktemp -d /tmp/bl-router-proof.XXXXXXXX)
mkdir "$home/fakes"
printf '#!/bin/sh\nexit 1\n' >"$home/fakes/sudo"
chmod 0700 "$home/fakes/sudo"
run() {
    env -i HOME="$home" USER="$(id -un)" PATH="$home/fakes:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 TERM=dumb LANG=C.UTF-8 "$@"
}
cleanup() {
    run "$caller" shutdown
    remove_scratch "$home"
}
trap cleanup EXIT
if [[ $# == 1 ]]; then
    args=(setup --dry-run --skip-install-ca --yes --format=json)
    run "$1" "${args[@]}" >"$home/reference.json"
    run "$native" "${args[@]}" >"$home/native.json"
    python3 - "$home" <<'PY'
import json
from pathlib import Path
import sys

home = Path(sys.argv[1])
reference = json.loads((home / "reference.json").read_text())
native = json.loads((home / "native.json").read_text())
assert reference["result"] == native["result"], "Router dry-run plan differs from the reference"
print("Router dry-run JSON matched the reference exactly.")
PY
fi
run "$caller" router-proof | python3 -c '
import json, sys
shell, option, script = json.load(sys.stdin)
assert (shell, option) == ("/bin/sh", "-c")
assert "127.0.0.1:38080" in script and "127.0.0.1:38443" in script
assert "/etc/systemd/system/lando-proxy-http.socket" in script
assert "/etc/polkit-1/rules.d/10-lando-proxy.rules" in script
print("Cold approval refused a changed hop and released only the matching launch and command.")
'
