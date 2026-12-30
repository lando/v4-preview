"""The cases of doctor-helper.sh, which runs this inside its namespace."""

import difflib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("doctor_fix", HERE / "doctor-fix.py")
fix = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fix)

UNITS = Path("/etc/systemd/system")
BECOME = "/mnt/become --reuid=0 --regid=0 --clear-groups"
SUDO = f"""#!/bin/bash -p
printf 'sudo %s\\n' "$(printf '%s' "$*" | sha256sum | cut -c1-16)" >> "$HOME/sudo-calls"
while [[ $# -gt 0 && $1 == -* ]]; do
    case $1 in -v) exit 0 ;; --) shift; break ;; -p) shift 2 ;; *) shift ;; esac
done
[[ $# -gt 0 ]] || exit 0
[[ ! -e $HOME/refuse-install ]] || {{ echo 'refused by the fixture' >&2; exit 9; }}
exec {BECOME} "$@"
"""
# Enough of systemd to serve the helper's sockets: start one forwarder per socket unit.
SYSTEMCTL = f"""#!/usr/bin/python3 -B
import os, re, socket, subprocess, sys, threading
from pathlib import Path
units, state = Path("{UNITS}"), Path("/tmp/forwarders")
args = [a for a in sys.argv[1:] if not a.startswith("-")]
names = [a for a in args[1:] if a.endswith(".socket")]
def alive(name):
    try: return Path("/proc", (state / name).read_text()).exists()
    except OSError: return False
if args[0] == "forward":
    listen, target = int(args[1]), int(args[2])
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", listen)); s.listen(64)
    print("up", flush=True); os.close(1)
    def pump(a, b):
        try:
            while data := a.recv(65536): b.sendall(data)
        except OSError: pass
        try: b.shutdown(socket.SHUT_WR)
        except OSError: pass
    while True:
        c, _ = s.accept()
        try: t = socket.create_connection(("127.0.0.1", target))
        except OSError: c.close(); continue
        for pair in ((c, t), (t, c)): threading.Thread(target=pump, args=pair, daemon=True).start()
if args[0] == "show":
    unit = args[1]; text = (units / unit).read_text() if (units / unit).exists() else ""
    port = re.search(r"ListenStream=127\\.0\\.0\\.1:(\\d+)", text); up = alive(unit)
    print("ActiveState=" + ("active" if up else "inactive")); print("SubState=" + ("listening" if up else "dead"))
    if port: print(f"Listen=127.0.0.1:{{port[1]}} (Stream)"); print(f"FragmentPath={{units / unit}}")
    print("DropInPaths="); print("NeedDaemonReload=no")
elif args[0] in ("start", "restart", "enable"):
    if args[0] == "enable" and "--now" not in sys.argv: sys.exit(0)
    if os.geteuid() != 0: os.execv("/mnt/become", "{BECOME}".split() + ["/usr/bin/systemctl", *sys.argv[1:]])
    state.mkdir(mode=0o755, exist_ok=True)
    for name in names:
        if alive(name):
            if args[0] != "restart": continue
            os.kill(int((state / name).read_text()), 9)
        listen = re.search(r"ListenStream=127\\.0\\.0\\.1:(\\d+)", (units / name).read_text())[1]
        target = re.search(r"127\\.0\\.0\\.1:(\\d+)", (units / name.replace(".socket", ".service")).read_text())[1]
        child = subprocess.Popen(["/usr/bin/systemctl", "forward", listen, target], stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True, cwd="/")
        if child.stdout.readline() != b"up\\n": sys.exit(1)
        (state / name).write_text(str(child.pid))
elif args[0] == "is-active":
    up = all(alive(n) for n in names); print("active" if up else "inactive"); sys.exit(0 if up else 3)
elif args[0] in ("stop", "disable"):
    for name in names:
        if alive(name): os.kill(int((state / name).read_text()), 9)
"""
CLEAR = f"rm -f {UNITS}/lando-proxy-* /etc/polkit-1/rules.d/*lando*; for f in /tmp/forwarders/*; do kill -9 $(cat $f); rm $f; done; true"


def main() -> int:
    if sys.argv[1] == "stand-ins":
        for name, text in (("sudo", SUDO), ("systemctl", SYSTEMCTL)):
            path = Path(sys.argv[2], name)
            path.write_text(text)
            path.chmod(0o755)
        return 0
    engine, reference, native = (Path(value) for value in sys.argv[1:4])
    config = engine / ".config/lando/config.yml"
    ports = engine / ".local/share/lando/global/proxy-traefik/dynamic/.lando-port-acquisition.json"
    saved = {path: path.read_bytes() if path.exists() else None for path in (config, ports)}
    refuse, calls = engine / "refuse-install", engine / "sudo-calls"
    env = {"HOME": str(engine), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "C.UTF-8", "TERM": "dumb",
           "USER": os.environ["NAME"], "XDG_RUNTIME_DIR": f"/run/user/{os.getuid()}", "LANDO_CONFIG__TELEMETRY__ENABLED": "false"}
    if os.environ.get("DOCTOR_WSL"):
        env |= {"WSL_DISTRO_NAME": "Ubuntu", "WSL_INTEROP": "/run/WSL/1_interop"}

    def lando(*argv: str) -> None:
        done = subprocess.run([reference, *argv, "--format=json"], cwd=engine, env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=300)
        assert done.returncode == 0, (argv, done.stdout[:2000], done.stderr[-2000:])

    def reset() -> None:
        lando("global:stop", "--service=traefik")
        ports.unlink(missing_ok=True)
        subprocess.run([*BECOME.split(), "sh", "-c", CLEAR], stderr=subprocess.DEVNULL, check=True)

    helper: dict[Path, str] = {}
    peer = engine / "second-install"

    def install_for_peer() -> None:
        """Put the helper that the "yes" case installed back, owned by another installation."""
        for path, text in helper.items():
            text = text.replace(str(engine / ".local/share/lando"), str(peer))
            subprocess.run([*BECOME.split(), "sh", "-c", 'cat > "$0" && chmod 644 "$0"', str(path)], input=text, text=True, check=True)
        subprocess.run([*BECOME.split(), "/usr/bin/systemctl", "start", "lando-proxy-http.socket", "lando-proxy-https.socket"], check=True)

    def observe(binary: Path, form: str, label: str, answer: bytes | None) -> list[str]:
        reset()
        if label.startswith("peer"):
            install_for_peer()
        seen = []
        for turn in ("first", "second"):
            calls.unlink(missing_ok=True)
            code, out, err = fix.run(binary, engine, form, answer, [], "subsystems", env, 200)
            seen += [f"{turn} exit {code}", "-- out", fix.normal(out, engine), "-- err", fix.normal(err, engine),
                     "-- sudo", calls.read_text() if calls.exists() else "not called", "-- ports"]
            if ports.exists():
                record = json.loads(ports.read_text())
                seen.append(json.dumps(record, indent=1, sort_keys=True))
            for unit in sorted(UNITS.glob("lando-proxy-*")):
                seen += [f"-- {unit.name}", unit.read_text().replace(str(engine), "HOME")]
        if label == "yes":
            helper.update({path: path.read_text() for path in (*UNITS.glob("lando-proxy-*"), *Path("/etc/polkit-1/rules.d").glob("*lando*"))})
        return "\n".join(seen).splitlines()

    def report(binary: Path, form: str) -> list[str]:
        """The whole report, with the engine running and no default route to a Windows host."""
        done = subprocess.run([binary, "doctor", f"--format={form}"], cwd=engine, env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=200)
        return "\n".join([f"exit {done.returncode}", fix.normal(done.stdout, engine), "-- err", fix.normal(done.stderr, engine)]).splitlines()

    failed = 0
    try:
        config.write_text("defaultProvider: lando\n")
        lando("global:start")
        for form in ("text", "json"):
            want, got = (report(binary, form) for binary in (reference, native))
            failed += want != got
            print(f"report {form}: {'equal' if want == got else 'DIFFERENT'}", flush=True)
            if want != got:
                print("\n".join(difflib.unified_diff(want, got, "reference", "native", lineterm="", n=2)), flush=True)
        for form in ("text", "json"):
            for label, answer in (("no", b"n"), ("yes", b"y"), ("yes-install-fails", b"y"), ("no-terminal", None),
                                  ("peer", b"y"), ("peer-removed", b"y"), ("peer-removed-declined", b"n")):
                (refuse.touch if label.endswith("fails") else lambda: refuse.unlink(missing_ok=True))()
                if label == "peer":
                    peer.mkdir(exist_ok=True)
                elif peer.exists():
                    peer.rmdir()
                want, got = (observe(binary, form, label, answer) for binary in (reference, native))
                same = want == got
                if label == "yes" and '"helperInstalled": true' not in "\n".join(want):
                    same = False
                    print("The fixture did not install the helper, so this case proves nothing.")
                failed += not same
                print(f"helper {form} {label}: {'equal' if same else 'DIFFERENT'}", flush=True)
                if os.environ.get("DOCTOR_HELPER_SHOW"):
                    print("\n".join(want))
                if not same:
                    print("\n".join(difflib.unified_diff(want, got, "reference", "native", lineterm="", n=2)), flush=True)
    finally:
        refuse.unlink(missing_ok=True)
        calls.unlink(missing_ok=True)
        if peer.exists():
            peer.rmdir()
        try:
            reset()
            lando("poweroff")
        finally:
            for path, content in saved.items():
                if content is None:
                    path.unlink(missing_ok=True)
                else:
                    path.write_bytes(content)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
