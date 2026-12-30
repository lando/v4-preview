"""Compare `lando doctor --fix` with the reference: its questions, answers, warnings, and results.

usage: doctor-fix.py REFERENCE NATIVE
Each case runs both binaries in a fresh home. Ownership cases run in a user
namespace with a stand-in sudo, so nothing on the host needs or gets root.
"""

import difflib
import json
import os
from pathlib import Path
import pty
import re
import select
import stat
import subprocess
import sys
import tempfile
import time

QUESTION = re.compile(rb"\(y/N\): $")
SUDO = """#!/bin/bash -p
set -euo pipefail
echo "$*" >> "$HOME/sudo-calls"
while [[ $# -gt 0 && $1 == -* ]]; do
    case $1 in -v) exit 0 ;; --) shift; break ;; -p) shift 2 ;; *) shift ;; esac
done
[[ $# -gt 0 ]] || exit 0
export SUDO_UID=1 SUDO_GID=1
exec /become --reuid=0 --regid=0 --clear-groups "$@"
"""


def run(binary: Path, home: Path, form: str, answer: bytes | None, prefix: list[str], section: str = "lando-roots",
        env: dict[str, str] | None = None, seconds: int = 60) -> tuple[int, str, str]:
    env = env or {
        "HOME": str(home), "PATH": f"{home}/bin:/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "dumb",
        "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
    }
    argv = [*prefix, str(binary), "doctor", "--fix", f"--section={section}", f"--format={form}"]
    if answer is None:
        done = subprocess.run(argv, cwd=home, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=seconds)
        return done.returncode, done.stdout.decode(), done.stderr.decode()
    master, slave = pty.openpty()
    child = subprocess.Popen(argv, cwd=home, env=env, stdin=slave, stderr=slave, stdout=subprocess.PIPE,
                             start_new_session=True)
    os.close(slave)
    seen, out, asked = b"", b"", 0
    open_fds = [master, child.stdout.fileno()]
    limit = time.monotonic() + seconds
    while open_fds and time.monotonic() < limit:
        for fd in select.select(open_fds, [], [], 0.5)[0]:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if not data:
                open_fds.remove(fd)
            elif fd == master:
                seen += data
                if QUESTION.search(seen[asked:]):
                    asked = len(seen)
                    os.write(master, answer + b"\n")
            else:
                out += data
    child.kill()
    os.close(master)
    child.stdout.close()
    return child.wait(), out.decode(), seen.decode()


def unique(pairs: list[tuple[str, object]]) -> dict[str, object]:
    keys = [key for key, _ in pairs]
    assert len(keys) == len(set(keys)), f"A JSON object repeats a key: {keys}"
    return dict(pairs)


def normal(text: str, home: Path) -> str:
    text = text.replace(str(home), "HOME")
    text = re.sub(r"4\.0\.0-dev\+\w+", "VERSION", text)
    text = re.sub(r"\(\d+(?:\.\d+)?m?s\)", "(TIME)", text)
    text = re.sub(r'"(timestamp|time|startedAt|endedAt)":"[^"]*"', r'"\1":"TIME"', text)
    text = re.sub(r'"(durationMs|elapsedMs)":[\d.]+', r'"\1":0', text)
    lines = []
    for line in text.splitlines():
        try:
            line = json.dumps(json.loads(line, object_pairs_hook=unique), indent=1, sort_keys=True)
        except ValueError:
            pass
        lines.append(line)
    return "\n".join(lines)


def data_root(home: Path) -> Path:
    path = home / ".local/share/lando"
    path.mkdir(parents=True, exist_ok=True)
    return path


def writable_data(home: Path) -> None:
    data_root(home).chmod(0o777)


def shared_cache(home: Path) -> None:
    data_root(home)
    path = home / ".cache/lando"
    path.mkdir(parents=True)
    path.chmod(0o777)


def open_reports(home: Path) -> None:
    data_root(home)
    path = home / ".cache/lando/web-reports"
    path.mkdir(parents=True)
    path.chmod(0o755)


def group_parents(home: Path) -> None:
    writable_data(home)
    for path in (home / ".local", home / ".local/share"):
        path.chmod(0o775)


def linked_parent(home: Path) -> None:
    (home / "volume").mkdir()
    (home / ".local").symlink_to(home / "volume")
    writable_data(home)


def linked_data(home: Path) -> None:
    (home / "volume").mkdir(mode=0o777)
    (home / "volume").chmod(0o777)
    (home / ".local/share").mkdir(parents=True)
    (home / ".local/share/lando").symlink_to(home / "volume")


def root_owned(home: Path) -> None:
    data = data_root(home)
    for path in (data / "owned", data / "tree/inner", home / "outside"):
        path.parent.mkdir(exist_ok=True)
        path.write_text("x")
    for path in (home, home / ".local", home / ".local/share", data):
        os.chown(path, 1, 1)


def linked_root_owned(home: Path) -> None:
    root_owned(home)
    os.link(home / "outside", data_root(home) / "hardlink")


PRIVACY = {"writable-data": writable_data, "shared-cache": shared_cache, "open-reports": open_reports,
           "group-writable-parents": group_parents, "linked-parent": linked_parent, "linked-data": linked_data}
OWNERSHIP = {"root-owned": root_owned, "root-owned-hard-link": linked_root_owned}


def observe(binary: Path, build, form: str, answer: bytes | None, prefix: list[str]) -> list[str]:
    # The home needs private parents, and sticky /tmp gives it those.
    with tempfile.TemporaryDirectory(prefix="doctor-fix-", dir="/tmp") as directory:
        home = Path(directory)
        (home / "bin").mkdir(mode=0o755)
        sudo = home / "bin/sudo"
        sudo.write_text(SUDO if prefix else "#!/bin/sh\necho called >> $HOME/sudo-calls\nexit 90\n")
        sudo.chmod(0o755)
        os.umask(0o022)
        build(home)
        seen = []
        # The second run sees what the first one left behind.
        for turn in ("first", "second"):
            code, out, err = run(binary, home, form, answer, prefix)
            modes = [f"{path.relative_to(home)} {stat.S_IMODE(path.lstat().st_mode):o} {path.lstat().st_uid}"
                     for root in (".local", ".cache", "outside") for path in
                     [home / root, *sorted((home / root).rglob("*"))]
                     if path.exists() and (path.is_relative_to(data_root(home)) or "lando" in str(path.relative_to(home)))]
            modes = [row for row in modes if not re.search(r"logs|\.lock|telemetry|registry", row)]
            seen += [f"{turn} exit {code}", "-- out", normal(out, home), "-- err", normal(err, home), "-- files", *modes]
        if (home / "sudo-calls").exists() and not prefix:
            seen.append("sudo was called")
        return "\n".join(seen).splitlines()


def main() -> int:
    inside = os.environ.get("DOCTOR_FIX_NAMESPACE") == "1"
    reference, native = (Path(value).resolve(strict=True) for value in sys.argv[1:3])
    prefix = ["setpriv", "--reuid=1", "--regid=1", "--clear-groups"] if inside else []
    failed = 0
    for name, build in (OWNERSHIP if inside else PRIVACY).items():
        for form in ("text", "json", "ndjson", "yaml"):
            for label, answer in (("no", b"n"), ("yes", b"y"), ("no-terminal", None)):
                want, got = (observe(binary, build, form, answer, prefix) for binary in (reference, native))
                same = want == got
                failed += not same
                print(f"{name} {form} {label}: {'equal' if same else 'DIFFERENT'}", flush=True)
                if not same:
                    print("\n".join(difflib.unified_diff(want, got, "reference", "native", lineterm="", n=2)))
    if not inside:
        # Inside, the host's root is an unknown account, which both refuse to trust
        # as the owner of `/`. The cases get a root directory of their own.
        shell = """set -e; script=$(cat "$1"); exec 8<"$2" 9<"$3"
root=/tmp; mount -t tmpfs -o mode=755,size=600m tmpfs $root; cd $root
mkdir -p usr etc proc dev tmp reference native; chmod 1777 tmp
for link in bin sbin lib lib64; do [ ! -L /$link ] || ln -s "$(readlink /$link)" $link; done
for tree in usr etc proc dev; do mount --rbind /$tree $tree; done
cat <&8 >reference/lando; cat <&9 >native/lando
cp /usr/bin/setpriv become; chmod 755 reference/lando native/lando; chmod 4755 become
exec chroot $root python3 -B -c "$script" /reference/lando /native/lando"""
        done = subprocess.run(["unshare", "--mount", "--map-auto", "--map-root-user", "bash", "-c", shell, "sh",
                               __file__, str(reference), str(native)], env=os.environ | {"DOCTOR_FIX_NAMESPACE": "1"})
        failed += done.returncode != 0
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
