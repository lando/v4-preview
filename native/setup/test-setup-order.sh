#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh
reference=${1:?pass the reference lando executable}
# LANDO_SETUP_SCRATCH names a folder that keeps the captures.
root=$(mktemp -d "${LANDO_SETUP_SCRATCH:-/tmp}/setup-order.XXXXXXXX")
trap 'if [[ -z ${LANDO_SETUP_SCRATCH:-} ]]; then remove_scratch "$root"; fi' EXIT
mkdir "$root/bin"
for tool in sudo loginctl systemctl update-ca-certificates nft sysctl; do
    printf '#!/bin/sh\nexit 99\n' > "$root/bin/$tool"
    chmod 0700 "$root/bin/$tool"
done

capture() {
    local side=$1 format=$2 binary=$3 home="$root/$1-$2" status=0
    mkdir "$home"
    (
        cd "$home"
        env -i HOME="$home" PATH="$root/bin:/usr/bin:/bin" LANDO_USER_DATA_ROOT="$root/data-$side-$format" \
            LANDO_TELEMETRY=0 LANG=C.UTF-8 TERM=dumb unshare -cn "$binary" meta:setup --format="$format" \
            </dev/null >out 2>err
    ) || status=$?
    if [[ $status != 1 ]]; then
        cat "$home/out" "$home/err" >&2
        return 1
    fi
}

for format in text json; do
    capture r "$format" "$reference"
    capture n "$format" "$PWD/dist/lando"
    test ! -e "$root/n-$format/.local/share/mkcert"
    test -z "$(find "$root/data-n-$format/runtime" -maxdepth 1 -name '.stage-candidate-*' -print)"
done

python3 - "$root" "$reference" "$PWD/dist/lando" <<'PY'
import difflib
import json
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])


def text(side, executable):
    home = root / f"{side}-text"
    assert not (home / "out").read_bytes()
    report = (home / "err").read_text().replace(str(home), "<HOME>")
    report = report.replace(str(Path(executable).parent), "<INSTALL>")
    return re.sub(r" \(\d[\d.]*(?:ms|s)\)(?=\n)", " (<TIME>)", report)


ref, native = (text(side, exe) for side, exe in zip(("r", "n"), sys.argv[2:], strict=True))
assert "attempt 2 of 3" in ref and "attempt 3 of 3" in ref
assert ref == native, "".join(difflib.unified_diff(ref.splitlines(True), native.splitlines(True)))


def machine(side):
    home = root / f"{side}-json"
    assert not (home / "err").read_bytes()
    return json.loads((home / "out").read_text().replace(str(home), "<HOME>"))


ref, native = map(machine, ("r", "n"))
assert ref["error"]["cause"]["attempts"] == 3
assert ref["warnings"][0]["context"]["change"] == "ca-mkcert:trust-system-store"
assert ref == native, (ref, native)
print("Setup bundle failure matches the reference in text, JSON and exit status")
PY
