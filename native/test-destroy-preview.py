"""Compare the compiled native entry point with the pinned TypeScript capture."""
import argparse
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent / "acceptance/upstream-ts"))
from check import HERE, run


def check(binary):
    cases = json.loads((HERE / "cases.json").read_text())
    case = next(case for case in cases if case["id"] == "destroy-preview")
    expected = json.loads((HERE / "expected.json").read_text())[case["id"]]
    assert run(binary, case) == expected
    print("1 exact captured TypeScript result, status and stderr, with no filesystem changes")

    with tempfile.TemporaryDirectory(prefix="destroy-native-") as tmp, socket.socket(socket.AF_UNIX) as peer:
        root = Path(tmp)
        app = root / "app"
        app.mkdir()
        landofile = app / ".lando.yml"
        landofile.write_text(case["landofile"].replace("oracle", "alternate"))
        endpoint = root / "probe.sock"
        peer.bind(str(endpoint))
        peer.listen(4)
        env = {
            "PATH": "/usr/bin:/bin", "HOME": str(root),
            "LANDO_CONFIG__TELEMETRY__ENABLED": "0",
            "DOCKER_HOST": f"unix://{endpoint}",
            "LANDO_TEST_PODMAN_SOCKET": str(endpoint),
        }
        for key in ("USER_CACHE", "USER_DATA", "USER_CONF", "SYSTEM_PLUGIN"):
            env[f"LANDO_{key}_ROOT"] = str(root / key.lower())

        def invoke(argv, extra=None, status=0):
            # Keep the listener in place and hash ordinary entries only.
            def filesystem():
                return {p.relative_to(root): (p.lstat().st_mode,
                        p.read_bytes() if p.is_file() and not p.is_symlink() else None)
                        for p in root.rglob("*")}
            before = filesystem()
            result = subprocess.run([binary, *argv], cwd=app, env=env | (extra or {}),
                                    capture_output=True, timeout=5)
            assert result.returncode == status, result
            assert "SyntheticDestroyCanary" not in (result.stdout + result.stderr).decode()
            assert filesystem() == before
            return json.loads(result.stdout)

        preview = ["destroy", "--format=json", "--dry-run"]
        result = invoke(preview)["result"]
        assert result["root"] == str(app) and result["dryRun"]
        assert all(p["runtime"]["state"] == "unknown" for p in result["inventory"]["providers"])
        for flags in (["--purge"], ["--keep-data"], ["--root", "SyntheticDestroyCanary"],
                      ["--provider=docker"], ["--yes"], ["--dry-run"]):
            invoke(preview + flags, status=2)
        invoke(["app:destroy", "--format=json"], status=2)
        invoke(preview, {"LANDO_SECRET_DENIED": "SyntheticDestroyCanary"}, status=2)
        invoke(preview, {"LANDO_CONFIG__TELEMETRY__ENABLED": "true"}, status=2)
        overlay = app / ".lando.local.yml"
        overlay.write_text("name: SyntheticDestroyCanary\n")
        invoke(preview, status=2)
        overlay.unlink()
        data = Path(env["LANDO_USER_DATA_ROOT"])
        data.mkdir()
        (data / "snapshot").write_text("SyntheticDestroyCanary")
        invoke(preview, status=2)
        (data / "snapshot").unlink()
        data.rmdir()
        landofile.write_text(case["landofile"] + "events: {pre-destroy: SyntheticDestroyCanary}\n")
        invoke(preview, status=2)
        landofile.unlink()
        other = root / "outside.yml"
        other.write_text(case["landofile"])
        landofile.symlink_to(other)
        invoke(preview, status=2)
        peer.settimeout(0.1)
        try:
            peer.accept()
        except TimeoutError:
            pass
        else:
            raise AssertionError("Destroy preview connected to an engine endpoint")
        print("1 alternate app and alias; 13 refusals; all fixture entries unchanged; zero socket connections")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    check(str(parser.parse_args().binary.resolve(strict=True)))
