#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
python3 - "$PWD/dist/lando" <<'PY'
import errno
import os
from pathlib import Path
import pty
import select
import signal
import sys
from tempfile import TemporaryDirectory
from time import monotonic

FAKE_SUDO = r'''#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$HOME/argv"
case "$*" in
    '-n -v') test -f "$HOME/ticket";;
    '-v')
        printf 'fixture-password: ' >&2
        IFS= read -r answer
        test "$answer" = fixture-secret
        touch "$HOME/ticket";;
    '-A -v')
        test "$("$SUDO_ASKPASS")" = fixture-secret
        touch "$HOME/ticket";;
    '-k') rm -f "$HOME/ticket";;
    *)
        if [ "$1" = '-A' ] && [ ! -f "$HOME/ticket" ]; then
            test "$("$SUDO_ASKPASS")" = fixture-secret
            touch "$HOME/ticket"
        fi
        test -f "$HOME/ticket"
        case "$3" in
            /usr/bin/tee)
                cat > "$HOME/anchor.pem"
                if [ -f "$HOME/expire-after-tee" ]; then rm -f "$HOME/ticket"; fi;;
            /usr/bin/chmod) chmod 0644 "$HOME/anchor.pem";;
            /usr/sbin/update-ca-certificates) touch "$HOME/refreshed";;
            *) exit 99;;
        esac;;
esac
'''


def drive(home: Path, answers: tuple[bytes, ...]) -> tuple[int, bytes]:
    """Run setup with a controlling terminal and respond only to the fake sudo."""
    sudo = home / "sudo"
    sudo.write_text(FAKE_SUDO)
    sudo.chmod(0o700)
    env = {"HOME": str(home), "PATH": f"{home}:/usr/bin:/bin:/usr/sbin:/sbin",
           "TERM": "dumb", "LANDO_TELEMETRY": "0"}
    if not answers:
        askpass = home / "askpass"
        askpass.write_text("#!/bin/sh\nprintf 'fixture-secret\\n'\n")
        askpass.chmod(0o700)
        env["SUDO_ASKPASS"] = str(askpass)
    binary = sys.argv[1]
    pid, master = pty.fork()
    if pid == 0:
        os.execve(binary, [binary, "setup", "--yes", "--skip-provider",
                          "--skip-proxy", "--skip-shell-integration", "--format=json"], env)
    data = bytearray()
    replied = 0
    deadline = monotonic() + 90
    reaped = False
    try:
        while select.select([master], [], [], max(0, deadline - monotonic()))[0]:
            try:
                chunk = os.read(master, 8192)
            except OSError as exc:
                if exc.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            data.extend(chunk)
            if replied < len(answers) and data.count(b"fixture-password:") > replied:
                os.write(master, answers[replied])
                replied += 1
        assert monotonic() < deadline, bytes(data)
        _, status = os.waitpid(pid, 0)
        reaped = True
        return os.waitstatus_to_exitcode(status), bytes(data)
    finally:
        if not reaped:
            os.killpg(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(master)


for name, answers, cached, expires, expected in [
    ("password", (b"fixture-secret\n",), False, False, 0),
    ("wrong password", (b"wrong\n",), False, False, 1),
    ("Ctrl-C before installation", (b"\x03",), False, False, 130),
    ("askpass", (), False, False, 0),
    ("ticket expiry after writing the anchor", (b"fixture-secret\n", b"fixture-secret\n"), False, True, 0),
    ("pre-existing ticket stays valid", (), True, False, 0),
    ("pre-existing ticket expires on the terminal", (b"fixture-secret\n",), True, True, 0),
    ("pre-existing ticket expires with askpass", (), True, True, 0),
]:
    with TemporaryDirectory(dir="/tmp/opencode", prefix="bl-sudo-pty-") as directory:
        home = Path(directory)
        if cached:
            (home / "ticket").touch()
        if expires:
            (home / "expire-after-tee").touch()
        status, output = drive(home, answers)
        assert status == expected, (name, status, output)
        assert (home / "ticket").exists() == (cached and not expires), name
        if cached:
            argv = (home / "argv").read_text().splitlines()
            assert argv.count("-k") == int(expires), (name, argv)
            if expires:
                write_index = next(i for i, args in enumerate(argv) if "/usr/bin/tee" in args)
                refresh, renewal = argv[write_index + 1:write_index + 3]
                assert refresh == "-n -v", argv
                assert renewal == "-v" if answers else renewal.startswith("-A -- /usr/bin/chmod "), argv
        if status == 0:
            assert (home / "refreshed").exists(), name
            assert (home / "anchor.pem").read_bytes() == (home / ".local/share/mkcert/rootCA.pem").read_bytes()
        else:
            assert not (home / "anchor.pem").exists(), name
            left = [str(path.relative_to(home)) for path in (home / ".local").rglob("*") if not path.is_dir()]
            assert left == [".local/share/lando/in-use.lck"], (name, left)
        print(f"{name}: passed")
PY
