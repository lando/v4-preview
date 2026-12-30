#!/usr/bin/env bash
set -euo pipefail
umask 022
cd -- "$(dirname -- "$0")/.."

if [[ ${1:-} != --isolated ]]; then
    test ! -e /var/run/docker.sock && test ! -e /run/podman/podman.sock
    real_linger=$(/usr/bin/loginctl show-user "$(id -un)" --property=Linger --value)
    unshare --user --map-root-user --mount --propagation private \
        bash "$PWD/setup/test-user-manager.sh" --isolated "$(readlink /proc/self/ns/mnt)"
    test "$real_linger" = "$(/usr/bin/loginctl show-user "$(id -un)" --property=Linger --value)"
    exit
fi
test "$(readlink /proc/self/ns/mnt)" != "${2:?pass the outer mount namespace}"

mount -t tmpfs -o mode=0755 tmpfs /run/user
mount -t tmpfs -o mode=0755 tmpfs /etc/systemd/system
mount -t tmpfs -o mode=0755 tmpfs /var/lib/systemd/linger
home=$(mktemp -d /tmp/opencode/bl-linger.XXXXXXXX)
mkdir "$home/bin"
cat > "$home/bin/systemctl" <<'SH'
#!/bin/sh
set -eu
test "$1" = show
printf 'LoadState=loaded\nDelegateControllers=\n'
SH
cat > "$home/bin/loginctl" <<'SH'
#!/bin/sh
set -eu
case "$*" in
    'enable-linger root')
        mkdir -p /run/user/0/systemd
        touch /run/user/0/systemd/private /var/lib/systemd/linger/root;;
    'disable-linger root') rm -- /var/lib/systemd/linger/root;;
    *) exit 99;;
esac
SH
cat > "$home/bin/sudo" <<'SH'
#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$HOME/sudo.log"
if [ "$*" = "-n -v" ]; then exit 0; fi
test "$1" = -n
test "$2" = --
shift 2
case "$*" in
    '/usr/bin/install -d -m 0755 /etc/systemd/system/user@.service.d'|\
    '/usr/bin/tee /etc/systemd/system/user@.service.d/delegate.conf'|\
    '/usr/bin/chmod 0644 /etc/systemd/system/user@.service.d/delegate.conf'|\
    '/usr/bin/rm -f -- /etc/systemd/system/user@.service.d/delegate.conf') exec "$@";;
    '/usr/bin/systemctl daemon-reload') exit 0;;
    '/usr/bin/loginctl enable-linger root'|'/usr/bin/loginctl disable-linger root') exec loginctl "$2" "$3";;
    *) exit 99;;
esac
SH
chmod 0700 "$home/bin/"*
run() {
    env -i HOME="$home" PATH="$home/bin:/usr/bin:/bin" USER=root TERM=dumb \
        HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1 \
        LANDO_TELEMETRY=0 "$@"
}
flags=(setup --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --format=json)
run "$PWD/dist/lando" "${flags[@]}" --yes --dry-run > "$home/preview.json"
run "$PWD/dist/lando" "${flags[@]}" --yes --enable-linger --dry-run > "$home/approved.json"
python3 - "$home" <<'PY'
import json
import sys
from pathlib import Path

home = Path(sys.argv[1])
for file, linger in (("preview.json", "blocked"), ("approved.json", "approved")):
    result = json.loads((home / file).read_bytes())["result"]
    delegate, lingering = result["changes"]
    assert delegate["change"]["id"] == "provider-lando:delegate-cgroups"
    assert delegate["approval"] == "approved"
    assert lingering["change"]["id"] == "provider-lando:enable-linger"
    assert lingering["approval"] == linger
PY
status=0
run "$PWD/dist/lando" "${flags[@]}" --yes > "$home/declined.json" || status=$?
test "$status" = 1
test ! -e /etc/systemd/system/user@.service.d/delegate.conf
test ! -e /run/user/0/systemd/private
status=0
run "$PWD/dist/lando" "${flags[@]}" --yes --enable-linger > "$home/applied.json" || status=$?
test "$status" = 1 # No runtime downloads or launch in this fixture.
test -e /run/user/0/systemd/private
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | cmp - /etc/systemd/system/user@.service.d/delegate.conf
awk '/^-n -- /{print}' "$home/sudo.log" > "$home/writes"
diff - "$home/writes" <<'EXPECTED'
-n -- /usr/bin/install -d -m 0755 /etc/systemd/system/user@.service.d
-n -- /usr/bin/tee /etc/systemd/system/user@.service.d/delegate.conf
-n -- /usr/bin/chmod 0644 /etc/systemd/system/user@.service.d/delegate.conf
-n -- /usr/bin/systemctl daemon-reload
-n -- /usr/bin/loginctl enable-linger root
EXPECTED
printf 'Delegation before separately approved lingering: passed\n'

drop=/etc/systemd/system/user@.service.d/delegate.conf
printf '# changed after setup\n' >> "$drop"
status=0
run "$PWD/dist/lando" uninstall --yes --purge --undo all --format=json > "$home/refused.json" || status=$?
test "$status" = 1
test -e /var/lib/systemd/linger/root
grep -qx '# changed after setup' "$drop"
test -e "$home/.local/share/lando/host-changes/receipts"
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' > "$drop"

python3 - "$PWD/dist/lando" "$home" "$drop" <<'PY'
import errno
import os
import pty
import select
import signal
import sys
from pathlib import Path
from time import monotonic

binary, home, drop = map(Path, sys.argv[1:])
receipt = home / ".local/share/lando/host-changes/receipts"
sudo_log = home / "sudo.log"
original = tuple(path.read_bytes() for path in (receipt, drop, sudo_log))
env = {
    "HOME": str(home), "PATH": f"{home}/bin:/usr/bin:/bin", "TERM": "dumb",
    "LANDO_TELEMETRY": "0",
}

for answer, expected in ((b"n\n", 1), (b"y\n", 0)):
    pid, fd = pty.fork()
    if pid == 0:
        os.execve(binary, [str(binary), "uninstall", "--purge", "--undo", "all"], env)
    output = bytearray()
    answered = False
    reaped = False
    deadline = monotonic() + 20
    try:
        while select.select([fd], [], [], max(0, deadline - monotonic()))[0]:
            try:
                chunk = os.read(fd, 8192)
            except OSError as exc:
                if exc.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            output.extend(chunk)
            if not answered and b"(y/N):" in output:
                engine = output.find(b"- docker (data-root)")
                undo = output.find(b"- Undo ")
                assert 0 <= engine < undo < output.index(b"(y/N):"), bytes(output)
                assert tuple(path.read_bytes() for path in (receipt, drop, sudo_log)) == original
                os.write(fd, answer)
                answered = True
        assert answered and monotonic() < deadline, bytes(output)
        _, status = os.waitpid(pid, 0)
        reaped = True
        assert os.waitstatus_to_exitcode(status) == expected, bytes(output)
        if capture := os.environ.get("LANDO_SETUP_SCRATCH"):
            (Path(capture) / f"purge-undo-{answer[:1].decode()}.txt").write_bytes(output)
        if expected == 1:
            assert tuple(path.read_bytes() for path in (receipt, drop, sudo_log)) == original
    finally:
        os.close(fd)
        if not reaped:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
PY
test ! -e /var/lib/systemd/linger/root
test ! -e "$drop"
test ! -e "$home/.local/share/lando"
printf 'Separate undo refused changed ownership; terminal no preserved it and yes removed it: passed\n'
