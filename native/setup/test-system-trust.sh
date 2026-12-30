#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
reference=$(realpath -- "${1:?pass the reference lando executable}")
native=$PWD/dist/lando
caller=$PWD/dist/setupcaller
home=$(mktemp -d /tmp/opencode/bl-system-trust.XXXXXXXX)
mkdir "$home/fakes"
cat >"$home/fakes/sudo" <<'SH'
#!/bin/sh
set -eu
printf '%s\n' "$*" >>"$HOME/sudo.log"
if [ "$*" = '-n -v' ]; then exit 0; fi
if [ "$1 $2 $3" = '-n -- /usr/bin/tee' ]; then cat >"$HOME/anchor.pem"; fi
exit 0
SH
chmod 0700 "$home/fakes/sudo"
run() {
    env -i HOME="$home" USER="$(id -un)" PATH="$home/fakes:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 TERM=dumb LANG=C.UTF-8 "$@"
}
trap 'run "$caller" shutdown' EXIT
flags=(setup --skip-proxy --skip-shell-integration --no-interactive --yes)
for kind in reference native; do
    cli=${!kind}
    run "$cli" "${flags[@]}" --dry-run --format=json >"$home/$kind.json"
    run "$cli" "${flags[@]}" --dry-run >"$home/$kind.txt"
done
diff -u "$home/reference.txt" "$home/native.txt"
[[ ! -e $home/.local/share/mkcert/rootCA.pem && ! -e $home/anchor.pem ]]
[[ $(sort -u "$home/sudo.log") == '-n -v' ]]
: >"$home/sudo.log"
run "$native" "${flags[@]}" --format=json >"$home/applied.json"
cmp "$home/.local/share/mkcert/rootCA.pem" "$home/anchor.pem"
openssl x509 -in "$home/anchor.pem" -noout >/dev/null
python3 - "$home" <<'PY'
import json
from pathlib import Path
import sys

home = Path(sys.argv[1])
reference, native, applied = [
    json.loads((home / f"{name}.json").read_text())["result"]
    for name in ("reference", "native", "applied")
]
assert reference == native
assert len(reference["changes"]) == 1
entry = reference["changes"][0]
assert entry["approval"] == "approved"
change = entry["change"]
assert change["id"] == "ca-mkcert:trust-system-store"
assert (home / "sudo.log").read_text().splitlines() == [
    "-n -v", *("-n -- " + " ".join(step["argv"]) for step in change["steps"])
]
assert applied["hostChanges"] == [{"id": change["id"], "outcome": "applied"}]
print("System trust text, JSON, exact fake sudo argv, and certificate-only stdin matched.")
PY
