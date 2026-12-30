"""Provider checks from approved packages, exercised by sdk.test.ports."""

import json
from pathlib import Path
from typing import assert_never

from .native_plugins import SDK, Shell


def shadow(cli: Shell) -> None:
    (cli.cwd / ".lando.yml").write_text(
        'name: diagnostics\nx-lando-plugins: ["@outside/lando3", broken]\n'
        'services:\n  web: {type: compose, image: "alpine:3"}\n'
    )
    cli.install(SDK / "ports/lando3")
    broken = cli.cwd / "broken"
    broken.mkdir()
    (broken / "plugin.json").write_text(json.dumps({
        "api": 3, "name": "broken", "version": "1.0.0", "capabilities": [],
        "entry": "index.js", "doctorChecks": ["doctor-self", "bad-reply", "conflict"],
    }))
    (broken / "index.js").write_text(
        '({kind,check,executable}) => {'
        'if (kind !== "doctor" || Object.keys(executable).some(k => '
        '!["runningAsLando","candidate","same"].includes(k))) throw Error();'
        'if (check === "doctor-self") return {status:"warn",runtimeStatus:"notice",advice:"password=private-canary"};'
        'if (check === "conflict") return {status:"fail",runtimeStatus:"incompatible"};'
        'return {status:"pass",runtimeStatus:"ok",exec:{service:"web",argv:["true"]}};}'
    )
    cli.install(broken)
    command = ("doctor", "--section=provider", "--format=json")
    # A fresh home has no provider, so the native check still fails.
    candidate = Path(cli.env["PATH"]) / "lando"
    candidate.parent.mkdir()
    for expected in ("unverified", "no-lando-on-path", "same-executable", "potential-shadow"):
        match expected:
            case "unverified":
                cli.env["PATH"] = ":" * 257
            case "no-lando-on-path":
                cli.env["PATH"] = str(candidate.parent)
            case "same-executable":
                candidate.symlink_to(cli.binary)
            case "potential-shadow":
                candidate.unlink()
                candidate.write_text("#!/bin/sh\n: > ran\n")
                candidate.chmod(0o755)
            case unreachable:
                assert_never(unreachable)
        report = json.loads(cli.run(*command, status=1))["result"]
        checks = report["checks"]
        native, = [row for row in checks if row["name"] == "lando3-shadow"]
        guest, = [row for row in checks if row.get("contributor") == "@outside/lando3"]
        assert native["runtimeStatus"] == guest["runtimeStatus"] == expected
        assert guest["status"] == "pass" and guest["severity"] == "info"
        assert bool(guest["solutions"]) == (expected == "potential-shadow")
        assert report["summary"]["checks"] == len(checks)
        assert report["summary"]["selfFailed"] == 0
        assert any(row.get("check") == "broken:bad-reply" for row in report["skipped"])
    assert not (cli.cwd / "ran").exists()
    warnings = json.loads(cli.run(*command, "--status=warn", status=1))["result"]
    warning, = [row for row in warnings["checks"] if row.get("contributor") == "broken"]
    assert warning["id"] == "provider/broken:doctor-self" and warning["severity"] == "warn"
    assert warning["solutions"][0]["kind"] == "manual"
    assert warnings["summary"]["warned"] == len(warnings["checks"])
    assert all(row.get("contributor") != "@outside/lando3" for row in warnings["checks"])
    failures = json.loads(cli.run(*command, "--status=fail", status=1))["result"]
    conflict, = [row for row in failures["checks"] if row.get("contributor") == "broken"]
    assert conflict["id"] == "provider/broken:conflict" and conflict["severity"] == "error"
    assert failures["summary"]["failed"] == len(failures["checks"])
    cli.run("plugin:trust", "revoke", "@outside/lando3")
    checks = json.loads(cli.run(*command, status=1))["result"]["checks"]
    assert all(row.get("contributor") != "@outside/lando3" for row in checks)
    assert any(row["id"] == "provider/broken:conflict" for row in checks)
