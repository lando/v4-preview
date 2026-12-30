# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# python3 -B trust/test-shipped.py REFERENCE SHIPPED_LANDO NATIVE_CALLER
"""Verify approval exchange through the shipped command and operation boundary."""

import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


def exercise(reference: Path, native: Path, caller: Path) -> None:
    with TemporaryDirectory(prefix="trust-shipped-", dir="/tmp/opencode") as directory:
        root = Path(directory)
        home = root / "home"
        conf = home / ".config" / "lando"
        app = root / "app"
        scripts = app / ".lando" / "scripts"
        scripts.mkdir(parents=True)
        script = scripts / "proof.bun.sh"
        original = '# ---\n# service: ":host"\n# description: Prove trust\n# ---\necho proof\n'
        script.write_text(original)
        outside = root / "outside.env"
        outside.write_text("APP_MODE=demo\n")
        (app / ".lando.yml").write_text(
            "name: proof\nservices:\n  web:\n    image: nginx\n"
            '    volumes: ["../outside.env:/run/shared.env:ro"]\n'
        )
        fixture = Path(__file__).resolve().parents[1] / "plan" / "fixtures" / "compose.json"
        env = {
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "XDG_DATA_HOME": str(home / ".local" / "share"),
            "PATH": "/usr/bin:/bin",
            "LANDO_TELEMETRY": "0",
        }

        def run(binary: Path, *args: str, exit_code: int = 0) -> str:
            result = subprocess.run([binary, *args], cwd=app, env=env,
                                    stdin=subprocess.DEVNULL, capture_output=True, text=True,
                                    check=False, timeout=20)
            assert result.returncode == exit_code, result
            return result.stdout

        def check(relative: str, exit_code: int = 0) -> str:
            return run(caller, "check-operation", str(app), str(fixture), str(conf), relative, exit_code=exit_code)

        # Reference actually runs the approved script, with a native-written record.
        native_review = run(native, "app:trust", "--format=json")
        assert json.loads(native_review)["ok"]
        assert json.loads(run(reference, "proof", "--format=json"))["result"]["stdout"] == "proof\n"
        assert json.loads(run(reference, "start", "--dry-run", "--format=json"))["envelope"]["ok"]
        run(reference, "app:trust", "revoke", "--format=json")
        assert json.loads(run(native, "app:trust", "list", "--format=json"))["result"]["roots"] == []

        # Native checks both reference-written scopes as they are about to take effect.
        assert json.loads(run(reference, "app:trust", "--format=json")) == json.loads(native_review)
        assert run(reference, "app:trust") == run(native, "app:trust")
        assert json.loads(check(script.name)) == "Allowed"
        assert json.loads(check("")) == "Allowed"
        script.write_text(original.replace("echo proof", "echo Proof"))
        error = json.loads(check(script.name, exit_code=1))
        assert error["_tag"] == "HostApprovalRequiredError" and error["items"][0]["changed"]
        noninteractive = json.loads(run(reference, "proof", "--format=json", exit_code=1))["error"]
        assert noninteractive["_tag"] == error["_tag"]
        run(native, "app:trust", "revoke", "--format=json")
        assert json.loads(run(reference, "app:trust", "list", "--format=json"))["result"]["roots"] == []

        # A link that is skipped by the reference inventory is refused, not enrolled.
        moved = root / "external.bun.sh"
        script.rename(moved)
        script.symlink_to(moved)
        result = json.loads(run(native, "app:trust", "--format=json", exit_code=1))
        assert [item["kind"] for item in result["error"]["items"]] == ["script"]
        assert [item["kind"] for item in json.loads(run(reference, "app:trust", "--format=json"))["result"]["items"]] == ["bind-mount"]


if __name__ == "__main__":
    exercise(*(Path(arg).resolve(strict=True) for arg in sys.argv[1:]))
    print("Shipped app:trust: bidirectional script and outside bind, one-byte invalidation, symlink refusal")
