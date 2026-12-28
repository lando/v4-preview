"""Differential tests of the inert plugin.yaml handoff in disposable roots."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "runtime"))
from reference import VARIANTS, environment


def _wire(value):
    return json.dumps(value, separators=(",", ":")).encode("ascii")


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _identity():
    runtime = HERE.parent / "runtime"
    manifest = (runtime / "manifest.json").read_bytes()
    script = (runtime / "fixture.js").read_bytes()
    identity = _digest(manifest), _digest(script)
    if (identity[0] != "8ec2523506c8f1bf7ac26e35dd57874191d1e7e2ee61fd03be4daa0a12a5a9a0"
            or identity[1] != json.loads(manifest)["sha256"]):
        raise ValueError("Unapproved manifest or script")
    return identity


def _run(binary, data, args=(), error=None):
    with tempfile.TemporaryDirectory() as root:
        work = Path(root, "work")
        work.mkdir()
        result = subprocess.run([binary.resolve(strict=True), *args], cwd=work, env=environment(root),
                                input=data, capture_output=True, timeout=45 if args else 5)
        if any(work.iterdir()):
            raise AssertionError(f"{binary.name} wrote into the dry-run workspace")
        if error is not None:
            if (result.returncode, result.stdout, result.stderr) != (2, b"", error):
                raise AssertionError((binary.name, data[:100], result.returncode, result.stdout[:100], result.stderr))
        elif result.returncode != 0 or result.stderr:
            raise AssertionError((binary.name, args, result.returncode, result.stdout[:500], result.stderr))
        return result.stdout


def _receipt(reference, answers):
    args = ["create", "plugin", "plugin", "--dry-run", "--no-interactive", "--format=json"]
    for key, value in answers.items():
        args.extend(["--" + key, value])
    envelope = json.loads(_run(reference, b"", args))
    result = envelope["result"]
    if (envelope["command"] != "apps:create" or envelope["ok"] is not True
            or result["status"] != "planned" or result["template"]["id"] != "plugin"
            or result["source"]["kind"] != "bundled" or result["answers"] != answers):
        raise AssertionError(f"Unexpected reference plan for {answers}")
    entry, = [row for row in result["files"] if row["path"] == "plugin.yaml"]
    if entry["action"] != "render" or entry["existed"] or entry["replaced"]:
        raise AssertionError(entry)
    return entry["digest"], entry["byteLength"]


def _consume(output, answers, receipt, manifest_digest, script_digest):
    # The expected plan and package identity come from the caller, never the proposal.
    row = json.loads(output)
    if not isinstance(row, dict) or not isinstance(row.get("content"), str):
        raise ValueError("Expected a proposal with textual content")
    content = row["content"]
    raw = content.encode("utf-8")
    if not raw.endswith(b"\n") or (_digest(raw), len(raw)) != receipt:
        raise ValueError("Content differs from the approved plan")
    expected = dict(api=1, manifestDigest=manifest_digest, scriptDigest=script_digest,
                    answersDigest=_digest(answers), path="plugin.yaml", content=content,
                    byteLength=len(raw), digest=_digest(raw))
    if output != _wire(expected) + b"\n":
        raise ValueError("Invalid proposal identity, receipt or wire format")


def _tampered(output):
    row = json.loads(output)
    for key in ("manifestDigest", "scriptDigest", "answersDigest", "digest"):
        yield {key: "0" * 64}
    yield {"api": True}
    yield {"path": "other.yaml"}
    yield {"byteLength": row["byteLength"] + 1}
    yield {"extra": True}
    yield {"content": None}
    # Even internally consistent changes must disagree with the approved plan.
    changed = row["content"] + "# unexpected\n"
    yield {"content": changed, "byteLength": len(changed.encode()), "digest": _digest(changed.encode())}


def _invalid(answers):
    canonical = _wire(answers)
    yield from (b"", b"{}", b"null", b"\xff", b" " + canonical, canonical + b"\n\n",
                canonical + b"\r\n", canonical + b"\x00", canonical.ljust(1025),
                canonical[:-1] + b',"variant":"bare"}', _wire(dict(reversed(answers.items()))))
    for field, values in {
        "package": ("", "Upper", "../demo", "a..b", "-a", "a/b", "@a/.b", "@_a/b", "@a/b/c", "a" * 97),
        "variant": ("unknown", "Provider", None),
        "cspace": ("", "A", "1a", "a.b", "a_b", "a" * 33),
        "description": ("", "   ", "a\nb", 'a"b', "a\\b", "Été", "a" * 257),
        "entry": ("other.js",),
        "capabilities": ([],),
    }.items():
        for value in values:
            yield _wire({**answers, field: value})


BASE = dict(package="@acme/lando-plugin-parity", variant="bare", cspace="acme", description="Parity")


def check_disabled(disabled: Path) -> None:
    for data in (b"", b"{}", _wire(BASE), b"x" * 1025):
        _run(disabled, data, error=b"SelectionRefused\n")


def check(reference: Path, enabled: Path) -> None:
    manifest_digest, script_digest = _identity()
    for data in _invalid(BASE):
        _run(enabled, data, error=b"InvalidAnswers\n")
    cases = [dict(BASE, variant=variant) for variant in VARIANTS]
    cases += [
        dict(package="demo_one.v2", variant="provider", cspace="app2", description="Sample service for a team"),
        dict(package="@org2/demo-kit", variant="template-engine", cspace="site-d3", description="Team's toolkit: v2"),
        dict(package="a" * 96, variant="bare", cspace="z" * 32, description="x" * 256),
    ]
    outputs = {}
    for case in cases:
        answers = _wire(case)
        expected = (answers, _receipt(reference, case), manifest_digest, script_digest)
        output = _run(enabled, answers)
        _consume(output, *expected)
        outputs[case["variant"], case["package"]] = (output, expected)
        if _run(enabled, answers + b"\n") != output:
            raise AssertionError("Optional input LF changed the proposal")
        for edits in _tampered(output):
            try:
                _consume(_wire({**json.loads(output), **edits}) + b"\n", *expected)
            except ValueError:
                continue
            raise AssertionError(f"Accepted changed proposal fields: {edits.keys()}")
    # Two different requests can produce the same file. A file digest
    # alone is insufficient to bind the answer set to a template plan.
    bare, first = outputs["bare", BASE["package"]]
    recipe, second = outputs["recipe", BASE["package"]]
    if first[1] != second[1]:
        raise AssertionError("Expected identical bare and recipe file receipts")
    for output, other in ((bare, second), (recipe, first), (b"{}\n", first), (b"[]\n", first)):
        try:
            _consume(output, *other)
        except ValueError:
            continue
        raise AssertionError("Accepted a mismatched or malformed proposal")
    print(f"{len(cases)} reference plugin.yaml plans matched with and without terminal LF")
