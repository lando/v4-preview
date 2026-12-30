# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# python3 -B trust/test-differential.py /path/to/reference-lando /path/to/trustcaller
"""Exercise both writers against the same real Landofile and approval file."""

import json
import os
import stat
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Final

COMMANDS: Final = (
    "printf bravo",
    "printf 'two words'",
    '["printf", "argv"]',
    '["printf", "引数"]',
    "printf 'café'",
    "printf 'curly {syntax}'",
)
CASES: Final = (
    "reference-to-native",
    "native-to-reference",
    "non-interactive",
    "change-tool-byte",
    "change-event-byte",
    "change-environment-name",
    "change-environment-value",
    "reference-revokes-native",
)


@dataclass(frozen=True, slots=True)
class Project:
    root: Path
    home: Path
    reference: Path
    native: Path

    @property
    def conf(self) -> Path:
        return self.home / ".config" / "lando"

    @property
    def record(self) -> Path:
        return self.conf / "host-approvals.json"

    def run(self, argv: Sequence[str | Path], *, value: str = "first") -> str:
        result = subprocess.run(
            argv,
            cwd=self.root,
            env={
                "HOME": str(self.home),
                "XDG_CONFIG_HOME": str(self.home / ".config"),
                "XDG_CACHE_HOME": str(self.home / ".cache"),
                "XDG_DATA_HOME": str(self.home / ".local" / "share"),
                "PATH": "/usr/bin:/bin",
                "LANDO_TELEMETRY": "0",
                "TRUST_TEST": value,
                "TRUST_NEXT": value,
            },
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
            timeout=25,
        )
        assert result.stdout.strip(), result
        answer = result.stdout.strip()
        assert result.returncode == (0 if approved(answer) else 1), result
        return answer

    def ref(self, *args: str, value: str = "first") -> str:
        return self.run((self.reference, *args, "--format=json"), value=value)

    def blood(self, action: str, *, conf: Path | None = None, value: str = "first") -> str:
        return self.run((self.native, action, self.root, conf or self.conf), value=value)

    def write(self, command: str, *, event: str = "printf hook", env: str = "TRUST_TEST") -> None:
        (self.root / ".lando.yml").write_text(
            "name: trust-parity\n"
            "services:\n  web:\n    image: nginx\n    environment:\n"
            f'      TEST: "{{{{ env.{env} }}}}"\n'
            "tooling:\n  stamp:\n    service: ':host'\n"
            f"    cmd: {command}\n"
            "events:\n  pre-stamp:\n    - service: ':host'\n"
            f"      cmd: {json.dumps(event, ensure_ascii=False)}\n",
            encoding="utf-8",
        )


def approved(raw: str) -> bool:
    decoded = json.loads(raw)
    if decoded == "Allowed":
        return True
    envelope = decoded.get("envelope", decoded)
    return envelope.get("ok") is True


def failure(raw: str, expected: str) -> tuple[str, str]:
    decoded = json.loads(raw)
    envelope = decoded.get("envelope", decoded)
    error = envelope.get("error", envelope)
    assert error["_tag"] == "HostApprovalRequiredError", raw
    assert [item["kind"] for item in error["items"]] == expected.split(","), raw
    return (error["message"], error["remediation"])


def wire(path: Path) -> list[tuple[str, str, str]]:
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    record = json.loads(path.read_text(encoding="utf-8"))
    assert record["version"] == 3
    return sorted((row["canonicalRoot"], row["scope"], row["digest"]) for row in record["data"])


def run_case(project: Project, case: str, command: str) -> None:
    project.write(command)
    match case:
        case "reference-to-native":
            assert approved(project.ref("app:trust"))
            assert approved(project.blood("tool"))
            assert approved(project.blood("start"))
            independent = project.home / "independent"
            assert approved(project.blood("approve", conf=independent))
            assert wire(independent / "host-approvals.json") == wire(project.record)
        case "native-to-reference":
            assert approved(project.blood("approve"))
            assert approved(project.ref("stamp"))
            assert approved(project.ref("start", "--dry-run"))
        case "non-interactive":
            assert failure(project.ref("stamp"), "tooling-command,event-command") == failure(
                project.blood("tool"), "tooling-command,event-command"
            )
            assert not project.record.exists()
        case "change-tool-byte":
            assert approved(project.ref("app:trust"))
            project.write(command.replace("printf", "printg", 1))
            assert failure(project.ref("stamp"), "tooling-command") == failure(
                project.blood("tool"), "tooling-command"
            )
        case "change-event-byte":
            assert approved(project.blood("approve"))
            project.write(command, event="printf hoOk")
            assert failure(project.ref("stamp"), "event-command") == failure(project.blood("tool"), "event-command")
        case "change-environment-name":
            assert approved(project.ref("app:trust"))
            project.write(command, env="TRUST_NEXT")
            assert failure(project.ref("start", "--dry-run"), "environment") == failure(
                project.blood("start"), "environment"
            )
        case "change-environment-value":
            assert approved(project.blood("approve"))
            assert approved(project.ref("start", "--dry-run", value="second"))
            assert approved(project.blood("start", value="second"))
        case "reference-revokes-native":
            assert approved(project.blood("approve"))
            assert approved(project.ref("app:trust", "revoke"))
            assert not project.record.exists()
            assert failure(project.ref("stamp"), "tooling-command,event-command") == failure(
                project.blood("tool"), "tooling-command,event-command"
            )
        case _:
            raise AssertionError(case)


def unsafe_records(project: Project) -> None:
    project.write(COMMANDS[0])
    assert approved(project.ref("app:trust"))
    record = project.record
    content = record.read_bytes()
    outside = record.with_name("trusted-original.json")
    record.rename(outside)
    record.symlink_to(outside)
    assert approved(project.ref("stamp"))
    failure(project.blood("tool"), "approval-store")
    assert not approved(project.blood("approve"))
    assert record.is_symlink()
    record.unlink()
    outside.rename(record)
    for mode in (0o660, 0o606):
        record.chmod(mode)
        assert approved(project.ref("stamp"))
        failure(project.blood("tool"), "approval-store")
        assert not approved(project.blood("approve"))
        assert record.read_bytes() == content
    record.chmod(0o600)
    for corrupt in (b"{", b'{"version":3,"data":[{"digest":"not-a-digest"}]}', b'{"version":3,"data":[],"data":[]}'):
        record.write_bytes(corrupt)
        failure(project.blood("tool"), "approval-store")
        assert not approved(project.blood("approve"))
        assert record.read_bytes() == corrupt


def main(reference: Path, native: Path) -> None:
    with TemporaryDirectory(prefix="lando-trust-", dir="/tmp/opencode") as tmp:
        base = Path(tmp)
        for index, command in enumerate(COMMANDS):
            for case in CASES:
                location = base / f"{index}-{case}"
                app = location / "app"
                app.mkdir(parents=True)
                run_case(Project(app, location / "home", reference, native), case, command)
        app = base / "unsafe" / "app"
        app.mkdir(parents=True)
        unsafe_records(Project(app, app.parent / "home", reference, native))
    print(f"{len(COMMANDS) * len(CASES)} differential cases passed; 6 unsafe-record refusals passed")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(strict=True), Path(sys.argv[2]).resolve(strict=True))
