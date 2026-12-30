#!/usr/bin/env bash
set -euo pipefail
binary=$(realpath -- "${1:?native binary}")

# Namespace UID 0 is the current host user; the fixture invokes doctor as UID 1.
# The fake sudo retains only this namespace's authority and never calls host sudo.
unshare --mount --map-auto --map-root-user bash -s -- "$binary" <<'SH'
set -euo pipefail
binary=$1
mount -t tmpfs -o mode=1777,size=4m tmpfs /tmp
lab=$(mktemp -d /tmp/doctor-ownership.XXXXXX)
trap '[[ -n $lab && $lab = /tmp/doctor-ownership.* ]] && rm -rf -- "$lab"' EXIT
mkdir -p "$lab/.local/share/lando" "$lab/bin"
chown 1:1 "$lab" "$lab/.local" "$lab/.local/share" "$lab/.local/share/lando"
touch "$lab/.local/share/lando/owned" "$lab/outside"
ln "$lab/outside" "$lab/.local/share/lando/hardlink"
cat > "$lab/bin/sudo" <<'SUDO'
#!/bin/bash -p
set -euo pipefail
if [[ $* = '-n -v' ]]; then exit 0; fi
[[ $# = 5 && $1 = -n && $2 = -- && $4 = __internal:repair-root-ownership ]]
printf 'applied\n' >> "${HOME}/sudo-called"
export SUDO_UID=1 SUDO_GID=1
exec "$3" "$4" "$5"
SUDO
chmod 700 "$lab/bin/sudo"
python3 -B - "$binary" "$lab" <<'PY'
import json
import os
from pathlib import Path
import pty
import subprocess
import sys

binary, home = sys.argv[1], Path(sys.argv[2])
data = home / ".local/share/lando"
env = {
    "HOME": str(home), "PATH": f"{home / 'bin'}:/usr/bin:/bin",
    "LANDO_CONFIG__TELEMETRY__ENABLED": "false", "TERM": "dumb",
}
argv = [
    "setpriv", "--ruid=1", "--rgid=1", "--clear-groups", binary,
    "doctor", "--fix", "--section=lando-roots", "--format=json",
]
for answer, expected in ((b"n", "failed"), (b"y", "recovered")):
    master, slave = pty.openpty()
    try:
        os.write(master, answer + b"\n")
        result = subprocess.run(argv, env=env, cwd=home, stdin=slave,
                                stderr=slave, capture_output=False,
                                stdout=subprocess.PIPE, timeout=25)
    finally:
        os.close(master)
        os.close(slave)
    rows = json.loads(result.stdout)["result"]["checks"]
    outcomes = {row["context"].get("fixOutcome") for row in rows}
    assert expected in outcomes, rows
    assert result.returncode == 1  # The hard link stays manual even after repair.
    assert (data / "owned").stat().st_uid == (1 if answer == b"y" else 0)
    assert (home / "outside").stat().st_uid == 0
    assert (data / "hardlink").stat().st_uid == 0
    assert (home / "sudo-called").exists() == (answer == b"y")
print("Doctor ownership: approval repaired the file through fake sudo; denial and hard link stayed unchanged")
PY
SH
