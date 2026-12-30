# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
# How to run: cd native && python3 -B test-maintenance.py dist/lando
"""Replay the TypeScript uninstall captures in uninstall.json in disposable Linux homes."""
import hashlib
import json
import subprocess
import tempfile
from pathlib import Path


def fixture(home: Path, kind: str) -> None:
    data = home / ".local/share/lando"
    exe = data / "bin/lando"
    exe.parent.mkdir(parents=True)
    body = b"#!/bin/sh\necho hi\n"
    exe.write_bytes(body)
    exe.chmod(0o755)
    config = home / ".config/lando/config.yml"
    config.parent.mkdir(parents=True)
    config.write_text("telemetry: {enabled: false}\n")
    app = home / "projects/app"
    app.mkdir(parents=True)
    (app / ".lando.yml").write_text("name: x\n")
    path = exe
    if kind == "edited":
        exe.write_bytes(body + b"# mine\n")
    if kind == "symlink":
        exe.symlink_to(exe.rename(home / "real"))
    if kind == "gone":
        exe.unlink()
    if kind == "outside":
        path = home / "usr/bin/lando"
        path.parent.mkdir(parents=True)
        path.write_bytes(body)
        path.chmod(0o755)
    if kind == "traverse":
        path = exe.parent / "../bin/lando"
    if kind == "hardlink":
        (home / "second").hardlink_to(exe)
    if kind != "norecord":
        record = data / "install/record.json"
        record.parent.mkdir()
        build = {"sha256": hashlib.sha256(body).hexdigest(), "size": len(body), "version": "4.0.0"}
        doc = {"version": 1, "data": {
            "executable": {"path": str(path), "builds": [build]}, "shellProfiles": [],
        }}
        record.write_text("{" if kind == "badjson" else json.dumps(doc))
        record.chmod(0o666 if kind == "worldwrite" else 0o600)


def invoke(cli: Path, home: Path, args: tuple[str, ...], **settings: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [cli, "uninstall", *args], cwd=home / "projects/app",
        env={"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0", **settings},
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10,
    )


def compare(cli: Path, kinds: tuple[str, ...], variants: tuple[tuple[str, ...], ...]) -> None:
    oracle = json.loads(Path(__file__).with_suffix(".json").read_text())
    delegate = Path("/etc/systemd/system/user@.service.d/delegate.conf").exists()
    for kind in kinds:
        cases = oracle["cases"][kind]
        if cases == "ok":
            cases = oracle["cases"]["ok"]
        for args, (code, output, removed, added) in zip(variants, cases, strict=True):
            with tempfile.TemporaryDirectory() as root:
                home = Path(root).resolve()
                fixture(home, kind)
                before = set(home.rglob("*"))
                run = invoke(cli, home, args)
                after = set(home.rglob("*"))
                actual = (run.stdout + run.stderr).replace(str(home), "<H>")
                execute = "--yes" in args
                if kind in {"traverse", "worldwrite"}:
                    assert not before - after and run.returncode == (1 if execute else code)
                    reason = "destination-unreadable:" if kind == "traverse" else "record-invalid:"
                    assert reason in actual, (kind, args, actual)
                    continue
                shared = oracle["shared"]["json" if "--format=json" in args else "execution" if execute else "plan"]
                steps = shared["steps"].replace("<delegate>", shared["delegate"] if delegate else "")
                assert (run.returncode, actual) == (code, output.replace("<steps>", steps)), (kind, args, actual)
                assert before - after == {home / p for p in removed}, (kind, args)
                assert after - before == {home / p for p in added}, (kind, args)
                if execute and code:
                    report = json.loads((home / ".local/share/lando/uninstall/report.json").read_text())
                    assert report["status"] == "failed" and report["mode"] == "keep-data"
                    assert report["updatedAt"].endswith("Z")
                    if "--format=json" in args:
                        assert report["steps"] == json.loads(run.stdout)["result"]["steps"]


def observations(cli: Path) -> None:
    with tempfile.TemporaryDirectory() as root:
        home = Path(root).resolve()
        fixture(home, "ok")
        data = home / ".local/share/lando"
        sentinel = data / "in-use.lck"
        sentinel.touch(mode=0o600)
        args = ("--purge", "--yes", "--format=json")
        blocked = invoke(cli, home, args, LANDO_SHELL_PROFILE=str(sentinel))
        assert blocked.returncode == 1 and sentinel.read_bytes() == b""
        report = data / "uninstall/report.json"
        report.parent.mkdir(exist_ok=True)
        report.write_bytes(b'{"status":"failed","steps":[]}')
        blocked = invoke(cli, home, args, CAROOT=str(report.parent))
        assert blocked.returncode == 1 and report.read_bytes() == b'{"status":"failed","steps":[]}'
        assert (data / "install/record.json").exists() and (data / "bin/lando").exists()
    with tempfile.TemporaryDirectory() as root:
        home = Path(root).resolve()
        fixture(home, "norecord")
        ca = home / ".local/share/mkcert"
        ca.mkdir()
        profile = home / ".profile"
        profile.write_text("# ordinary profile\n")
        (home / ".gitconfig").write_text("[core]\n excludesfile = ~/custom\n")
        ignore = home / "custom"
        owner = hashlib.sha256(str(home / ".local/share/lando").encode()).hexdigest()
        body = ".lando.local.yml\n"
        digest = hashlib.sha256((owner + body).encode()).hexdigest()
        block = f"# >>> LANDO4 gitignore {owner} {digest} >>>\n{body}# <<< LANDO4 gitignore <<<\n"
        for content, status in ((block, "skipped"), (block.replace(owner, "a" * 64), "user-owned"),
                                (block.replace("local", "custom"), "manual")):
            ignore.write_text(content)
            run = invoke(cli, home, ("--yes", "--format=json"))
            assert run.returncode == 0
            steps = {step["id"]: step for step in json.loads(run.stdout)["result"]["steps"]}
            git = steps["git-global-ignore"]
            assert git["target"] == str(ignore) and git["status"] == status and ignore.read_text() == content
            if content == block:
                assert git["detail"].startswith("Preserve")
            expected = "manual" if (ca / "rootCA.pem").exists() else "skipped"
            assert steps["shell-entries"]["status"] == expected and steps["local-ca:trust"]["status"] == expected
            profile.write_text("# >>> LANDO4 shellenv >>>\n# <<< LANDO4 shellenv <<<\n")
            (ca / "rootCA.pem").write_text("not a certificate")
