"""Exercise lifecycle frames across the CLI's early failures."""
from datetime import datetime
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import UUID

from fixtures import environment


def main(native: Path) -> None:
    with TemporaryDirectory(prefix="lando-command-frames-") as directory:
        root = Path(directory)
        app = root / "app"
        app.mkdir()
        env = environment(directory)

        for command, flags, code, expected in (
            ("meta:events:follow", ("--format=json",), 1, "NotImplementedError"),
            ("events", ("extra", "--format=json"), 2, "InvalidCliInvocationError"),
            ("events", ("--json",), 0, []),
            ("events", ("--jq=.ok",), 1, False),
        ):
            ran = subprocess.run(
                [native, command, *flags], cwd=app, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, check=False, timeout=15,
            )
            assert (ran.returncode, ran.stderr) == (code, b""), ran
            answer = json.loads(ran.stdout)
            if "--format=json" in flags:
                assert answer["command"] == answer["error"]["commandId"] == "meta:events:follow"
                assert answer["error"]["_tag"] == expected
            else:
                assert answer == expected

        for fmt in ("json", "ndjson"):
            for command, argv, code, failure in (
                ("app:exec", ("--service=fixture-private-service", "--", "echo", "fixture-private-word"),
                 1, "LandofileNotFoundError"),
                ("app:exec", (), 1, "LandofileNotFoundError"),
                ("schedule:run", (), 2, "CommandInputValidationError"),
                ("app:rebuild", (), 1, "CommandConfirmationError"),
            ):
                ran = subprocess.run(
                    [native, f"--format={fmt}", command, *argv], cwd=app, env=env,
                    stdin=subprocess.DEVNULL, capture_output=True, check=False, timeout=15,
                )
                assert (ran.returncode, ran.stderr) == (code, b""), ran
                assert b"fixture-private" not in ran.stdout, ran.stdout
                first, last, result = map(json.loads, ran.stdout.splitlines())
                assert (first["_tag"], last["_tag"], result["_tag"]) == ("event", "event", "result")
                started, finished = first["payload"], last["payload"]
                assert first["event"] == started["_tag"] == f"cli-{command}-init"
                assert last["event"] == finished["_tag"] == f"cli-{command}-error"
                assert started["commandId"] == result["envelope"]["command"] == command
                assert started["cwd"] == str(app.resolve())
                identity = UUID(hex=started["invocationId"])
                assert identity.version == 4 and identity.hex == started["invocationId"]
                assert all(finished[field] == started[field] for field in
                           ("commandId", "argv", "args", "flags", "cwd", "invocationId"))
                assert datetime.fromisoformat(started["timestamp"]) <= datetime.fromisoformat(finished["timestamp"])
                assert finished["durationMs"] >= 0 and finished["exitCode"] == code
                assert finished["failureTag"] == result["envelope"]["error"]["_tag"] == failure
                assert started["flags"]["format"] == fmt
                assert started["flags"].get("json", False) == (fmt == "json")
                if argv:
                    assert started["argv"] == ["--service=[redacted]", "--", "[redacted] (2 passthrough args)"]
                    assert started["args"] == {"command": "[redacted] (2 values)"}
                    assert started["flags"]["service"] == "[redacted]"
                elif command == "app:exec":
                    assert started["args"] == {"command": "[redacted] (0 values)"}

        for argv, tagged, error in (
            (("logs", "--format=json", "--not-a-flag"), None, "UnknownCliFlagError"),
            (("logs", "--format=ndjson", "--not-a-flag"), "result", "UnknownCliFlagError"),
            (("app:storage:reset", "--format=json"), None, "CommandInputValidationError"),
            (("app:storage:reset", "--format=ndjson"), "result", "CommandInputValidationError"),
            (("start", "--format=json", "--dry-run"), "result", "LandofileNotFoundError"),
            (("logs", "--format=json", "--jq", "."), None, "LandofileNotFoundError"),
        ):
            ran = subprocess.run(
                [native, *argv], cwd=app, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, check=False, timeout=15,
            )
            assert ran.returncode != 0 and not ran.stderr, ran
            result = json.loads(ran.stdout)
            assert result.get("_tag") == tagged, result
            assert result.get("envelope", result)["error"]["_tag"] == error, result

        for flags, tag in (
            ((), "CommandConfirmationError"),
            (("--yes",), "LandofileNotFoundError"),
            (("--dry-run",), "LandofileNotFoundError"),
        ):
            ran = subprocess.run(
                [native, "rebuild", *flags], cwd=app, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, check=False, timeout=15,
            )
            assert ran.returncode == 1 and not ran.stdout, ran
            assert f"code: {tag}".encode() in ran.stderr.splitlines(), ran

        (app / ".lando.yml").write_text("name: demo\nservices:\n  web:\n    type: nope:1\n", encoding="utf-8")
        for command in (["start"], ["restart"], ["rebuild", "--dry-run"], ["info"]):
            for fmt in ("text", "json"):
                ran = subprocess.run(
                    [native, *command, f"--format={fmt}"], cwd=app, env=env, stdin=subprocess.DEVNULL,
                    capture_output=True, check=False, timeout=15,
                )
                assert ran.returncode == 1, ran
                if fmt == "text":
                    assert not ran.stdout, ran
                    assert b"code: LandofileValidationError" in ran.stderr.splitlines(), ran
                    assert b"services.web.type:" in ran.stderr and b"nope:1" in ran.stderr, ran
                else:
                    assert not ran.stderr, ran
                    result = json.loads(ran.stdout.splitlines()[-1])
                    error = result.get("envelope", result)["error"]
                    assert error["_tag"] == "LandofileValidationError", error
                    issue, = error["issues"]
                    assert (issue["rule"], issue["path"]) == ("landofile.service", ["services", "web", "type"])
                    assert issue["source"]["file"] == str(app.resolve() / ".lando.yml")

        for command, flags, tag in (
            ("recipes:describe", (), "NotImplementedError"),
            ("recipes:validate", (), "NotImplementedError"),
            ("scratch:start", (), "ScratchSourceUnresolvedError"),
            ("scratch:start", ("--fork", "--from=toolbox"), "ScratchSourceUnresolvedError"),
            ("scratch:run", ("--",), "ScratchAppError"),
        ):
            ran = subprocess.run(
                [native, command, "--format=json", *flags], cwd=app, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, check=False, timeout=15,
            )
            assert (ran.returncode, ran.stderr) == (1, b""), ran
            result = json.loads(ran.stdout.splitlines()[-1])
            assert result.get("envelope", result)["error"]["_tag"] == tag, result

        (app / ".lando.yml").write_text("name: demo\nservices:\n  web:\n    image: nginx\n", encoding="utf-8")
        lockfile = app / ".lando.lock.yml"
        for command, flags, fields in (
            ("app:includes:update", ("--check", "--no-network"), {"checkMode": True, "noNetwork": True, "wrote": False}),
            ("app:includes:verify", (), {"ok": True, "failures": []}),
        ):
            ran = subprocess.run(
                [native, command, "--format=json", *flags], cwd=app, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, check=False, timeout=15,
            )
            assert (ran.returncode, ran.stderr) == (0, b""), ran
            report = json.loads(ran.stdout)["result"]
            assert report["entries"] == [] and report["lockfilePath"] == str(lockfile)
            assert all(report[key] == value for key, value in fields.items()), report
            assert not lockfile.exists()

            lockfile.write_text("pins belonging to another operation\n", encoding="utf-8")
            refused = subprocess.run(
                [native, command, "--format=json", *flags], cwd=app, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, check=False, timeout=15,
            )
            assert refused.returncode != 0, refused
            assert lockfile.read_text(encoding="utf-8") == "pins belonging to another operation\n"
            lockfile.unlink()
    print("Command lifecycle frames, early boundaries, and input redaction passed")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(strict=True))
