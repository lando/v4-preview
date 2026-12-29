"""Run from native/templates with python3 -B -m fixture.disk.check."""
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from fixture.build import stage_model
from test_preview import DIGESTS, WEB

HERE = Path(__file__).resolve().parent


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def build(directory):
    stage = stage_model(directory)
    for name in ("probe.blood", "exchange.c"):
        shutil.copyfile(HERE / name, stage / name)
    (stage / "package.blood").write_text('''Package {
    name: "preview"
    entry: "preview.main"
    caps: [.Stdio]
    deps: [Dep { name: "config", caps: [] }]
    ffi: Ffi {
        symbols: ["fixture_exchange"]
        common: Link { c_sources: ["exchange.c"] }
    }
}
''')
    subprocess.run(["cc", "-Wall", "-Wextra", "-Werror", "-std=c11", "-fsyntax-only",
                    stage / "exchange.c"], cwd=directory, check=True, timeout=30)
    subprocess.run(["blood", "--frozen", "build", "preview.main", "--release", "-o", "disk"],
                   cwd=directory, check=True, timeout=120)
    return directory / "disk"


def isolated(binary):
    # No fallback. Bind only the binary, system libraries, proc for the
    # namespace check and a fresh bounded tmpfs. No checkout or user roots.
    command = ["/usr/bin/bwrap", "--unshare-all", "--as-pid-1", "--new-session",
               "--die-with-parent", "--cap-drop", "ALL", "--clearenv",
               "--ro-bind", "/usr/lib/x86_64-linux-gnu", "/lib/x86_64-linux-gnu",
               "--ro-bind", "/usr/lib64", "/lib64", "--ro-bind", binary, "/probe",
               "--proc", "/proc", "--size", "1048576", "--tmpfs", "/tmp",
               "--remount-ro", "/", "--chdir", "/", "/probe"]
    result = subprocess.run(command, env={}, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    require(result.returncode == 0 and not result.stderr, (result.returncode, result.stderr[:512]))
    return [json.loads(line) for line in result.stdout.splitlines()]


def verify(reports):
    expected = {(name, present, fault) for name in DIGESTS for present in range(4)
                for fault in range(1 if present == 3 else 7)}
    for report in reports:
        require(set(report) == {"fixtureOnly", "applyEnabled", "template", "present", "fault", "receipts"}
                and report["fixtureOnly"] is True and report["applyEnabled"] is False, "wrong report scope")
        key = name, present, fault = report["template"], report["present"], report["fault"]
        require(key in expected, ("duplicate or unknown case", key))
        expected.remove(key)
        files = []
        if not fault and not (present & 1):
            files.append((f".lando/{name}.yml", "render", "0644", DIGESTS[name][0], ""))
        if not fault and not (present & 2):
            files.append((".lando.yml", "merge", "0600", DIGESTS[name][1], WEB))
        for item, (path, action, mode, digest, original) in zip(report["receipts"], files, strict=True):
            body = (original + "\n".join(item["added"]) + "\n").encode()
            require(sha256(body).hexdigest() == digest, ("wrong bytes", key, path))
            require(item == dict(path=path, action=action, mode=mode, replaced=False,
                                 existed=bool(original), digest=digest, byteLength=len(body),
                                 added=item["added"]), ("wrong receipt", key, path))
    require(not expected, ("missing cases", expected))


def main():
    require(sys.platform == "linux" and len(sys.argv) == 1, "Linux fixture only, no arguments")
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        reports = isolated(build(Path(directory)))
        verify(reports)
        print(f"Passed {len(reports)} isolated disk fixtures (6 commits, 2 no-ops, 36 injected faults)")


if __name__ == "__main__":
    main()
