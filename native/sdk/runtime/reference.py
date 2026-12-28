"""Compare the trusted manifest fixture with compiled Lando's offline dry-run plans."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from fixtures import environment


VARIANTS = (
    "bare", "service-type", "provider", "tooling-engine", "template-engine",
    "route-filter", "config-translator", "recipe",
)


def _run(binary: Path, args: list[str]) -> bytes:
    with tempfile.TemporaryDirectory() as root:
        proc = subprocess.run(
            [binary.resolve(strict=True), *args], cwd=root, env=environment(root),
            stdin=subprocess.DEVNULL, capture_output=True, timeout=45,
        )
        destination = Path(root, "plugin")
        if destination.exists() or destination.is_symlink():
            raise AssertionError(f"{args} unexpectedly created a destination")
        if proc.returncode != 0 or proc.stderr:
            raise AssertionError((args, proc.returncode, proc.stdout[:500], proc.stderr[:500]))
        return proc.stdout


def plan(reference: Path, variant: str) -> tuple[str, int]:
    if variant not in VARIANTS:
        raise ValueError(f"Unknown fixture variant: {variant}")
    answers = dict(package="@acme/lando-plugin-parity", variant=variant, cspace="acme", description="Parity")
    args = ["create", "plugin", "plugin", "--dry-run", "--no-interactive", "--format=json"]
    for key, value in answers.items():
        args.extend([f"--{key}", value])
    envelope = json.loads(_run(reference, args))
    if envelope["ok"] is not True or envelope["command"] != "apps:create":
        raise AssertionError(f"{variant}: expected a successful create plan")
    result = envelope["result"]
    if (result["status"] != "planned" or result["template"]["id"] != "plugin"
            or result["source"]["kind"] != "bundled" or result["answers"] != answers):
        raise AssertionError(f"{variant}: unexpected template, source, status or answers")
    entries = [row for row in result["files"] if row["path"] == "plugin.yaml"]
    if len(entries) != 1 or entries[0]["action"] != "render":
        raise AssertionError(f"{variant}: expected exactly one rendered plugin.yaml")
    digest, size = entries[0]["digest"], entries[0]["byteLength"]
    if not re.fullmatch("[0-9a-f]{64}", digest) or type(size) is not int or size <= 0:
        raise AssertionError(f"{variant}: invalid plugin.yaml receipt")
    return digest, size


def check(reference: Path, control: Path, candidate: Path) -> None:
    for variant in VARIANTS:
        expected = plan(reference, variant)
        for binary in (control, candidate):
            content = _run(binary, ["demo:manifest", variant, "acme"])
            actual = hashlib.sha256(content).hexdigest(), len(content)
            if not content.endswith(b"\n") or actual != expected:
                raise AssertionError(f"{binary} {variant}: expected plugin.yaml {expected}, got {actual}")
