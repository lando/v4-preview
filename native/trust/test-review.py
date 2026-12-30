# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# python3 -B trust/test-review.py NATIVE [--capture REFERENCE]
"""Compare full trust results and human output without activating an app."""

import json
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Final, TypeAlias, TypedDict

FIXTURE: Final = Path(__file__).with_name("fixtures") / "review.json"
BASE: Final = "name: sample\nservices:\n  web:\n    type: static:nginx\n    webroot: .\n    routes: []\n"


@dataclass(frozen=True, slots=True)
class Review:
    name: str
    document: str = BASE
    script: bool = False
    link: str = ""
    typescript: bool = False
    git_check: bool = False
    native_refusal: bool = False


CASES: Final = (
    Review("script-and-tool", BASE + 'tooling:\n  hosty: {service: ":host", cmd: echo hi}\n', script=True),
    Review("host-event", BASE + 'events:\n  post-start: [{service: ":host", cmd: echo hi}]\n', native_refusal=True),
    Review("tooling-var", BASE + 'tooling:\n  hosty: {service: ":host", cmd: echo hi, vars: {answer: {sh: echo ready}}}\n',
           native_refusal=True),
    Review("unshown-tooling", BASE + 'tooling:\n  hosty: {service: ":host", cmd: echo hi, env: {BASH_ENV: ./prep.sh}}\n',
           native_refusal=True),
    Review("long-mount", BASE + "    mounts: [{source: '{root}/outside', target: /out}]\n"),
    Review("absolute-parent-mount", BASE + '    volumes: ["{root}/apps:/out"]\n'),
    Review("parent-mount", BASE + '    volumes: ["../../outside:/out"]\n'),
    Review("link-mount", BASE + '    volumes: ["./ln:/out"]\n', link="ln"),
    Review("unmounted-link", link="public"),
    Review("runtime-dir-mount", BASE + '    volumes: ["{root}/outside:/rt"]\n'),
    Review("host-ip", BASE + '    ports: ["0.0.0.0:8099:80"]\n'),
    Review("host-home-env", BASE + '    environment: {A: "{{ env.HOME }}"}\n'),
    Review("home-override", BASE + '    home: {path: "{root}/outside"}\n'),
    Review("script-and-build", BASE + "    build: {artifact: [echo hi]}\n", script=True),
    Review("privileged", BASE + "    privileged: true\n", native_refusal=True),
    Review("capability", BASE + "    cap_add: [SYS_ADMIN]\n", native_refusal=True),
    Review("outside-env-file", BASE + '    env_file: ["../../outside/settings.env"]\n'),
    Review("build-context", BASE + '    build: {context: ../../outside}\n'),
    Review("secret-file", BASE + "    secrets: [demo]\nsecrets:\n  demo: {file: ../../outside/settings.env}\n"),
    Review("secret-reference", BASE + "    environment: {TOKEN: '${secret:reference-proof}'}\n"),
    Review("secret-store", BASE + "    environment: {TOKEN: '${secret:op://vault/item/field}'}\n"),
    Review("command-secret", BASE + "tooling:\n  deploy: {service: web, cmd: 'deploy ${secret:command-proof}'}\n"),
    Review("environment", BASE + '    environment: {A: "{{ env.TRUST_PROOF_ENV }}"}\n', native_refusal=True),
    Review("readiness", BASE + "    readiness: {target: host, command: [echo, ok]}\n", native_refusal=True),
    Review("agent", BASE + "sshAgent: {mode: host}\n"),
    Review("agent-declared", "name: sample\nservices:\n  web: {type: compose, image: alpine:3.21}\n"
           "sshAgent: {mode: host, socket: '{root}/agent.sock'}\n"),
    Review("typescript", typescript=True, native_refusal=True),
    Review("git", BASE + "includes: [{source: 'git+ssh://git@example.test/team/assets.git', path: sample.yml}]\n",
           git_check=True, native_refusal=True),
)


JsonValue: TypeAlias = "None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]"


class ReviewAnswer(TypedDict):
    json: JsonValue
    text: JsonValue


def observe(binary: Path, case: Review, must_refuse: bool = False) -> ReviewAnswer:
    """Give every command a fresh home; capture both channels before replacing only temp roots."""
    with TemporaryDirectory(prefix=f"trust-{case.name}-") as directory:
        root = Path(directory).resolve()
        socket = root / "agent.sock"
        if socket.is_symlink() or socket.exists() or socket.resolve() != socket:
            raise SystemExit("Expected an unused private agent socket path")
        tools = root / "bin"
        tools.mkdir()
        for program in ("gpgconf", "ssh-add", "ssh", "gpg", "gpg-connect-agent"):
            (tools / program).symlink_to("/usr/bin/false")
        app = root / "apps" / "project"
        app.mkdir(parents=True)
        outside = root / "outside"
        outside.mkdir()
        (outside / "settings.env").write_text("APP_MODE=demo\n")
        if case.typescript:
            (app / ".lando.ts").write_text('export default {name:"sample",services:{web:{image:"nginx"}}};\n')
        else:
            (app / ".lando.yml").write_text(case.document.replace("{root}", str(root)))
        if case.link:
            (app / case.link).symlink_to(outside, target_is_directory=True)
        if case.script:
            scripts = app / ".lando" / "scripts"
            scripts.mkdir(parents=True)
            (scripts / "demo.bun.sh").write_text('# ---\n# service: ":host"\n# ---\necho demo\n')
        seen: dict[str, JsonValue] = {}
        for mode in ("json", "text"):
            home = root / f"home-{mode}"
            home.mkdir()
            gpg = home / "gnupg"
            gpg.mkdir(mode=0o700)
            command = ("start",) if case.git_check else ("app:trust",)
            run = subprocess.run(
                [binary, *command, f"--format={mode}"], cwd=app, stdin=subprocess.DEVNULL,
                env={"HOME": str(home), "TERM": "dumb", "PATH": f"{tools}:/usr/bin:/bin", "LANDO_TELEMETRY": "0",
                     "SSH_AUTH_SOCK": str(socket), "GNUPGHOME": str(gpg), "XDG_RUNTIME_DIR": str(home),
                     "TRUST_PROOF_ENV": "synthetic-reference-value"},
                check=False, capture_output=True, text=True, timeout=25,
            )
            stdout = run.stdout.replace(str(root), "$ROOT")
            stderr = run.stderr.replace(str(root), "$ROOT")
            if mode == "json":
                body = json.loads(stdout.splitlines()[-1])
                envelope = body.get("envelope", body)
                seen[mode] = {"status": run.returncode, "stderr": stderr,
                              "result" if envelope["ok"] else "error":
                                  envelope["result" if envelope["ok"] else "error"]}
            else:
                seen[mode] = {"status": run.returncode, "stdout": stdout, "stderr": stderr}
            if must_refuse:
                assert run.returncode != 0, case.name
                assert not (home / ".config/lando/host-approvals.json").exists(), case.name
        return {"json": seen["json"], "text": seen["text"]}


def capture(native: Path, reference: Path) -> None:
    answers = {}
    for case in CASES:
        reference_answer = observe(reference, case)
        native_answer = observe(native, case, must_refuse=True) if case.native_refusal else reference_answer
        answers[case.name] = {"reference": reference_answer, "native": native_answer}
    FIXTURE.parent.mkdir(exist_ok=True)
    FIXTURE.write_text(json.dumps(answers, indent=2, ensure_ascii=False) + "\n")


def check(native: Path) -> None:
    answers = json.loads(FIXTURE.read_text())
    assert set(answers) == {case.name for case in CASES}
    for case in CASES:
        got = observe(native, case, must_refuse=case.native_refusal)
        expected = answers[case.name]["native"]
        assert got == expected, f"{case.name}:\n{json.dumps(got, indent=2)}\nExpected:\n{json.dumps(expected, indent=2)}"
    equal = sum(not case.native_refusal for case in CASES)
    print(f"Trust review: {equal} full reference matches; {len(CASES) - equal} stored native differences")


if __name__ == "__main__":
    match sys.argv[1:]:
        case [native]:
            check(Path(native).resolve(strict=True))
        case [native, "--capture", reference]:
            capture(Path(native).resolve(strict=True), Path(reference).resolve(strict=True))
        case _:
            raise SystemExit("usage: trust/test-review.py NATIVE [--capture REFERENCE]")
