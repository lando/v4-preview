#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
python3 - "$PWD/dist/lando" "$@" <<'PY'
import errno
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic

FAKE_SUDO = r'''#!/bin/sh
set -eu
interrupt() {
    if [ -f "$HOME/interrupt-at" ]; then
        read -r step signal < "$HOME/interrupt-at"
        if [ "$step" = "$1" ]; then kill -s "$signal" "$LANDO_FIXTURE_PID"; fi
    fi
}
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
                if [ -f "$HOME/expire-after-tee" ]; then rm -f "$HOME/ticket"; fi
                interrupt write-anchor;;
            /usr/bin/chmod) chmod 0644 "$HOME/anchor.pem"; interrupt chmod-anchor;;
            /usr/sbin/update-ca-certificates) touch "$HOME/refreshed"; interrupt refresh;;
            /usr/bin/rm)
                test "$*" = "-n -- /usr/bin/rm -f -- /usr/local/share/ca-certificates/lando-local-ca.crt"
                test "$(readlink /proc/self/ns/mnt)" != "$LANDO_FIXTURE_OUTER_MOUNT"
                exec /usr/bin/rm -f -- /usr/local/share/ca-certificates/lando-local-ca.crt;;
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
        env["LANDO_FIXTURE_PID"] = str(os.getpid())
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


for step in ("write-anchor", "chmod-anchor", "refresh"):
    for sig, expected in (("INT", 130), ("KILL", -9)):
        with TemporaryDirectory(dir="/tmp/opencode", prefix="bl-trust-interrupted-") as directory:
            home = Path(directory)
            (home / "interrupt-at").write_text(f"{step} {sig}\n")
            status, output = drive(home, ())
            assert status == expected, (step, sig, status, output)
            record = home / ".local/share/lando/host-changes/receipts"
            saved = json.loads(record.read_bytes())
            receipt, = saved["data"]
            assert saved["version"] == 1 and receipt["phase"] == "applying"
            assert receipt["facts"]["sha256"] == hashlib.sha256((home / "anchor.pem").read_bytes()).hexdigest()
            assert receipt["facts"]["anchor"] == "/usr/local/share/ca-certificates/lando-local-ca.crt"
            if len(sys.argv) > 2:
                reference = subprocess.run(
                    [sys.argv[2], "uninstall", "--purge", "--dry-run", "--undo", receipt["id"], "--format=json"],
                    env={"HOME": directory, "PATH": f"{directory}:/usr/bin:/bin", "LANDO_TELEMETRY": "0"},
                    capture_output=True, text=True, check=True, timeout=20,
                )
                entries = json.loads(reference.stdout)["result"]["steps"]
                assert any(row["id"].endswith(":trust-system-store") for row in entries), reference.stdout
            if step == "write-anchor" and sig == "KILL" and os.environ.get("LANDO_TEST_HOST_UNDO") == "1":
                with TemporaryDirectory(dir="/tmp/opencode", prefix="bl-trust-undo-") as undo_dir:
                    undo_home = Path(undo_dir)
                    undo_record = undo_home / record.relative_to(home)
                    undo_record.parent.mkdir(parents=True)
                    shutil.copy2(record, undo_record)
                    shutil.copy2(home / "anchor.pem", undo_home / "anchor.pem")
                    shutil.copy2(home / "sudo", undo_home / "sudo")
                    (undo_home / "ticket").touch()
                    undo_env = {
                        "HOME": undo_dir, "PATH": f"{undo_dir}:/usr/bin:/bin", "LANDO_TELEMETRY": "0",
                        "LANDO_FIXTURE_OUTER_MOUNT": os.readlink("/proc/self/ns/mnt"), "LANDO_FIXTURE_PID": "0",
                    }
                    undone = subprocess.run(
                        ["unshare", "--user", "--map-root-user", "--mount", "--propagation", "private", "bash", "-ec", """
                            test "$(readlink /proc/self/ns/mnt)" != "$LANDO_FIXTURE_OUTER_MOUNT"
                            mount -t tmpfs tmpfs /usr/local/share/ca-certificates
                            dest=/usr/local/share/ca-certificates/lando-local-ca.crt
                            cp "$HOME/anchor.pem" "$dest"
                            "$1" uninstall --purge --yes --undo ca-mkcert:trust-system-store --format=json
                            test ! -e "$dest"
                            test ! -e "$HOME/.local/share/lando/host-changes/receipts"
                        """, "bash", sys.argv[1]],
                        env=undo_env, check=False, timeout=20, capture_output=True,
                    )
                    assert undone.returncode == 0, (undone.stdout, undone.stderr)
                    print("Uninstall undid the interrupted system-trust write")
            (home / "interrupt-at").unlink()
            status, output = drive(home, ())
            assert status == 0, (step, sig, status, output)
            settled, = json.loads(record.read_bytes())["data"]
            assert settled["phase"] == "applied" and "attempt" not in settled
            assert "completedStep" not in settled["facts"] and (home / "refreshed").is_file()
            print(f"{sig} after {step}: resumed")
PY
