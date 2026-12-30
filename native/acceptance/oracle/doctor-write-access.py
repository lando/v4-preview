"""Check that `lando doctor` and a real state write judge the same folder alike.

usage: doctor-write-access.py NATIVE SETUPCALLER
Runs as a made-up user in a user namespace, because the answer depends on who
else the account database puts in that user's group.
"""

import json
import os
from pathlib import Path
import subprocess
import sys

USERS = "root:x:0:0::/root:/bin/sh\nme:x:1:1::/home:/bin/sh\nother:x:2:2::/home:/bin/sh\n"
OWN = "root:x:0:\nme:x:1:\nother:x:2:\n"
# mode, the group database, and why the folder is refused
CASES = {
    "only the user writes": (0o755, OWN, None),
    "private group": (0o775, OWN, None),
    "group with a second member": (0o775, OWN.replace("me:x:1:", "me:x:1:other"), "shared-group-writable"),
    "unknown group": (0o775, OWN.replace("me:x:1:\n", ""), "group-unproven"),
    "world-writable": (0o777, OWN, "world-writable"),
    "sticky": (0o1777, OWN, "world-writable"),
}
AS_USER = ["setpriv", "--reuid=1", "--regid=1", "--clear-groups"]


def run(folder: Path, *argv: str) -> subprocess.CompletedProcess[str]:
    env = {"HOME": str(folder.parent), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "dumb",
           "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
           "XDG_DATA_HOME": str(folder.parent), "XDG_CONFIG_HOME": str(folder.parent)}
    return subprocess.run([*AS_USER, *argv], cwd=folder.parent, env=env, stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, timeout=60)


def inside() -> None:
    os.umask(0o022)
    Path("/etc/passwd").write_text(USERS)
    for number, (name, (mode, groups, reason)) in enumerate(CASES.items()):
        Path("/etc/group").write_text(groups)
        folder = Path(f"/tmp/home{number}/lando")
        folder.mkdir(parents=True)
        for path in (folder.parent, folder):
            os.chown(path, 1, 1)
        folder.chmod(mode)
        checked = run(folder, "/bin-test/lando", "doctor", "--section=lando-roots", "--format=json")
        assert checked.stdout, (name, checked.stderr)
        check = next(row for row in json.loads(checked.stdout)["result"]["checks"]
                     if row["name"] == "database-admin-seed-root")
        written = run(folder, "/bin-test/setupcaller", "write-config")
        assert check["context"].get("reason") == reason, (name, check)
        assert (check["status"] == "pass") == (reason is None), (name, check)
        assert (written.returncode == 0) == (reason is None), (name, written)
        assert (folder / "config.yml").exists() == (reason is None), (name, written)
        print(f"{name}: doctor and the write agree ({reason or 'private'})")


def main() -> None:
    if len(sys.argv) == 1:
        return inside()
    # The host's root is an unknown account in the namespace, so the cases get
    # a root directory and an account database of their own.
    shell = """set -e; script=$(cat "$1"); exec 8<"$2" 9<"$3"
root=/tmp; mount -t tmpfs -o mode=755,size=600m tmpfs $root; cd $root
mkdir -p usr etc proc dev tmp bin-test; chmod 1777 tmp
for link in bin sbin lib lib64; do [ ! -L /$link ] || ln -s "$(readlink /$link)" $link; done
for tree in usr proc dev; do mount --rbind /$tree $tree; done
printf 'passwd: files\\ngroup: files\\n' >etc/nsswitch.conf
cat <&8 >bin-test/lando; cat <&9 >bin-test/setupcaller; chmod 755 bin-test/*
exec chroot $root python3 -B -c "$script" """
    subprocess.run(["unshare", "--mount", "--map-auto", "--map-root-user", "bash", "-c", shell, "sh", __file__,
                    *(str(Path(value).resolve(strict=True)) for value in sys.argv[1:3])], check=True)


if __name__ == "__main__":
    main()
