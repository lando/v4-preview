# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# How to run: see ../ports/README.md. Never run against a user's installation.
"""Compare installed ports with the bundled TypeScript owners in one disposable engine."""

from collections.abc import Iterator
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from typing import Final, TypeAlias

from .live import App
from .native_plugins import SDK, Shell
from .ports import bundle_mustache

SELECTION: Final = 'x-lando-plugins: ["@outside/mailpit", "@outside/template-mustache", "@outside/notify-lando"]\n'
Json: TypeAlias = str | int | float | bool | None | list["Json"] | dict[str, "Json"]


def differences(actual: Json, reference: Json, path: str = "") -> Iterator[tuple[str, tuple[Json, Json]]]:
    if isinstance(actual, dict) and isinstance(reference, dict):
        assert actual.keys() == reference.keys(), (path, actual.keys() ^ reference.keys())
        for key, value in actual.items():
            yield from differences(value, reference[key], f"{path}/{key}")
    elif isinstance(actual, list) and isinstance(reference, list):
        for index, pair in enumerate(zip(actual, reference, strict=True)):
            yield from differences(*pair, f"{path}/{index}")
    elif actual != reference or type(actual) is not type(reference):
        yield path, (actual, reference)


def plans(cli: Shell, bun: Path, packages: tuple[Path, ...]) -> None:
    root = cli.cwd.parent
    document = cli.cwd / ".lando.yml"
    reference = "name: portdemo\nservices:\n  mail:\n    type: mailpit\n"
    document.write_text(SELECTION + reference.replace("type: mailpit", "type: outside-mailpit"))
    for package in packages:
        cli.install(package)
    native = cli.run("plugin:plan", "--full")
    (root / "native.json").write_text(native)
    document.write_text(reference)
    oracle = root / "oracle.json"
    with oracle.open("w") as output:
        subprocess.run(
            [bun, SDK.parent / "acceptance/oracle/plan.ts", cli.cwd], check=True, stdout=output,
            env={**cli.env, "PATH": "/usr/bin:/bin"}, timeout=60,
        )
    expected = json.loads(oracle.read_text())["plan"]
    features = expected["services"]["mail"]["extensions"]["@lando/core/service-features"]["featureIds"]
    index = features.index("service-lando.mailpit")
    identity = ("outside-mailpit", "mailpit")
    changes = {
        "/services/mail/type": identity,
        "/services/mail/serviceTypeId": identity,
        "/services/mail/environment/LANDO_SERVICE_TYPE": identity,
        "/extensions/@lando/core/effective-tooling/launcherServices/mail/serviceTypeId": identity,
        f"/services/mail/extensions/@lando/core/service-features/featureIds/{index}": ("outside.mailpit", "service-lando.mailpit"),
    }
    for label in ("combined", "@outside/template-mustache", "@outside/notify-lando"):
        if label != "combined":
            document.write_text(f'x-lando-plugins: ["{label}"]\n' + reference)
            native = cli.run("plugin:plan", "--full")
        diff = dict(differences(json.loads(native), expected))
        print(f"{label}: {diff}")
        for time in ("/metadata/resolvedAt", "/services/mail/metadata/resolvedAt"):
            diff.pop(time, None)
        assert diff == (changes if label == "combined" else {}), diff


def deliver(subject: str, smtp: int, http: int) -> None:
    curl = ["curl", "--max-time", "5", "-fsS"]
    recipient = "receiver@example.test"
    sender = "sender@example.test"
    body = "Exact SMTP body\r\n"
    message = f"Subject: {subject}\r\nTo: {recipient}\r\nFrom: {sender}\r\n\r\n{body}"
    subprocess.run(
        [*curl, "--mail-from", sender, "--mail-rcpt", recipient, "-T", "-", f"smtp://127.0.0.1:{smtp}"],
        input=message.encode(), check=True, timeout=6,
    )
    api = f"http://127.0.0.1:{http}/api/v1"
    inbox = json.loads(subprocess.check_output([*curl, f"{api}/messages"], timeout=6))
    item, = [row for row in inbox["messages"] if row["Subject"] == subject]
    receipt = json.loads(subprocess.check_output([*curl, f"{api}/message/{item['ID']}"], timeout=6))
    assert (receipt["Subject"], receipt["To"][0]["Address"], receipt["Text"]) == (subject, recipient, body)


def live(app: App, subject: str, native: bool) -> None:
    with socket.socket() as mail, socket.socket() as ui:
        mail.bind(("127.0.0.1", 0))
        ui.bind(("127.0.0.1", 0))
        smtp, http = mail.getsockname()[1], ui.getsockname()[1]
    document = app.directory / ".lando.yml"
    config = document.read_text()
    document.write_text(config + '    volumes: ["../shared:/shared:ro"]\n')
    env = {**os.environ, "LANDO_NOTIFY_THRESHOLD_MS": "0"}
    if not native:
        env["LANDO_CONFIG__ROUTER__ENABLED"] = "false"
    for approved in (False, True):
        args = [str(app.binary), "start", "--format=ndjson"]
        if approved:
            document.write_text(config + "    ports:\n"
                                f'      - {{target: 1025, published: {smtp}, host_ip: "127.0.0.1"}}\n'
                                f'      - {{target: 8025, published: {http}, host_ip: "127.0.0.1"}}\n')
            args.append("--trust-project")
        run = subprocess.run(args, env=env, cwd=app.directory, capture_output=True, text=True,
                             stdin=subprocess.DEVNULL, timeout=120)
        (app.directory / ("start.ndjson" if approved else "refused.ndjson")).write_text(run.stdout)
        frames = [json.loads(line) for line in run.stdout.splitlines()]
        assert frames and frames[-1]["_tag"] == "result", run
        result = frames[-1]["envelope"]
        assert result["ok"] == approved == (run.returncode == 0), result
        event, = [frame["payload"] for frame in frames[:-1] if frame.get("event") == "notify.desktop"]
        assert event["_tag"] == "notify.desktop"
        if not approved:
            assert result["error"]["_tag"] == "HostApprovalRequiredError", result
            assert event["urgency"] == "failure" and result["error"]["_tag"] in event["body"]
            continue
        assert event["urgency"] == "success" and event["title"] == "Lando app:start completed", event
        deliver(subject, smtp, http)
        print(f"{app.directory.name}: {subject!r} delivered and retrieved; both terminal events passed")


def compare(root: Path, bun: Path, packages: tuple[Path, ...]) -> None:
    (root / "shared").mkdir()
    oracle = json.loads(subprocess.check_output([bun, SDK / "test/render-oracle.ts"], timeout=30))
    for kind, path in (("reference", sys.argv[2]), ("native", sys.argv[1])):
        native = kind == "native"
        name = root.name.replace("_", "x") + kind
        service = "outside-mailpit" if native else "mailpit"
        config = (SELECTION if native else "") + f"name: {name}\nservices:\n  mail:\n    type: {service}\n"
        app = App(Path(path).resolve(strict=True), root / kind, config)
        installed: list[str] = []
        try:
            if native:
                for package in packages:
                    entry = json.loads(app.run("plugin:add", package))
                    installed.append(entry["name"])
                    app.grant(entry["name"], entry["digest"])
                render = app.run("mustache:render", "--format=json", "--context=" + json.dumps(oracle["context"]),
                                 oracle["source"])
                assert json.loads(render)["result"] == oracle["result"]
            try:
                live(app, oracle["result"], native)
            finally:
                app.run("stop", "--format=json")
        finally:
            for owner in installed:
                app.run("plugin:remove", owner)


if __name__ == "__main__":
    home = Path.home().resolve(strict=True)
    if home.parent != Path("/tmp/opencode") or not home.name.startswith("bl-eng-"):
        sys.exit("Run only in a disposable managed engine home.")
    if len(sys.argv) != 4 or not __debug__:
        sys.exit("Usage: python3 -B -m sdk.test.compare_ports NATIVE REFERENCE BUN")
    base = Path(tempfile.mkdtemp(prefix="ports", dir=home / "apps"))
    print(base, flush=True)
    runtime = Path(sys.argv[3]).resolve(strict=True)
    releases = (SDK / "ports/mailpit", bundle_mustache(base), SDK / "ports/notify")
    plans(Shell(base, Path(sys.argv[1]).resolve(strict=True)), runtime, releases)
    compare(base, runtime, releases)
