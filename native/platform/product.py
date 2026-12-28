"""Smoke the tracked integrated CLI in a disposable source tree and install."""

import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from toolchain import HERE, build, host

STAMP = "4.0.0-dev+native"
VERSION_HELP = (
    b"Print the Lando version.\n\nlando version runs meta:version (built-in alias).\n\n"
    b"USAGE\n  lando version\n\nALIASES\n  meta:version\n\n"
    b"Global flags (--format (text, json, yaml), --json [fields], --jq, --renderer, "
    b"--color, --verbose, --log-level, --debug, --trace) work anywhere before `--`.\n"
)


def prepare(root):
    repo = HERE.parents[1]
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
    print(f"Integrated CLI source {revision}")
    data = subprocess.check_output(["git", "archive", revision, ".bun-version", "native"], cwd=repo)
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        archive.extractall(root, filter="data")
    workspace = root / "native"
    subprocess.run(
        [sys.executable, "-I", "-B", "-X", "utf8", "configure.py"], cwd=workspace,
        env={**runtime_env(root), "LANDO_CORE_VERSION": STAMP}, check=True,
    )
    # configure.py emits host newlines. Blood's raw catalog strings require LF.
    for name in ("catalog", "routes", "stamp"):
        generated = workspace / "cli" / f"{name}.blood"
        generated.write_bytes(generated.read_bytes().replace(b"\r\n", b"\n"))
    return workspace


def runtime_env(root):
    env = {
        "HOME": str(root), "USERPROFILE": str(root), "NO_COLOR": "1",
        "TEMP": str(root), "TMP": str(root), "TMPDIR": str(root),
        "LANDO_CONFIG__TELEMETRY__ENABLED": "0",
    }
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    return env


def smoke(binary, cwd):
    def invoke(*args):
        return subprocess.run(
            [binary, *args], cwd=cwd, env=runtime_env(cwd), stdin=subprocess.DEVNULL,
            capture_output=True, timeout=20,
        )

    for args, expected in [(("--version",), f"{STAMP}\n".encode()), (("version", "--help"), VERSION_HELP)]:
        result = invoke(*args)
        if (result.returncode, result.stdout, result.stderr) != (0, expected, b""):
            raise SystemExit(f"Integrated CLI failed {args}: exit {result.returncode}, unexpected output")
    print("Integrated CLI --version and version --help passed byte-for-byte")

    result = invoke("--help")
    if result.returncode or result.stderr or b"\nCOMMON\n" not in result.stdout:
        raise SystemExit("Integrated root help failed")
    label = host().replace("windows-", "win32-")
    header_ok = result.stdout.startswith(f"Lando  {STAMP}  {label}\n".encode())
    platform = invoke("version", "--json=platform")
    expected = {"platform": label.split("-")[0]}
    platform_ok = (platform.returncode == 0 and not platform.stderr
                   and json.loads(platform.stdout).get("result") == expected)

    completion = invoke("__internal:complete", "1", "bash", "1", "lando", "star")
    if (completion.returncode, completion.stdout, completion.stderr) == (
        2, b"", b"This operation is unavailable in the native preview. Use the complete Lando CLI.\n"
    ):
        print("Completion route unavailable in this build. No completion qualification.")
    elif completion.returncode or completion.stderr or not completion.stdout.startswith(b"lando-completion 1 "):
        raise SystemExit("Unexpected completion protocol response")
    else:
        print("Completion protocol header smoke passed")

    if not header_ok or not platform_ok:
        raise SystemExit(f"Integrated CLI platform mismatch on {label}. "
                         f"Root help matched: {header_ok}. Version platform matched: {platform_ok}.")
    print(f"Integrated root help and version platform matched {label}")


def run():
    with tempfile.TemporaryDirectory(prefix="Lando product ") as tmp:
        root = Path(tmp).resolve()
        workspace = prepare(root)
        binary = build(workspace, "lando.main", host(), root / "installed CLI")
        cwd = root / "empty app"
        cwd.mkdir()
        smoke(binary, cwd)
