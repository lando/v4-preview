"""Compare synthetic bundled descriptions through the two compiled CLIs on Linux."""
import json
from pathlib import Path
import sys

from pty_fixture import run


def cases():
    items = json.loads(Path(__file__).with_name("template_metadata.json").read_bytes())
    for item in items:
        command = "templates:describe " + item["template"]["id"]
        for flags in ("--json", "-j", "--format=yaml", "--json=template.title,source.kind,template.id",
                      "--json=checks,addTo,extends,files,target --format=yaml",
                      "--json=values,questions,approval.requirement,steps"):
            yield command + " " + flags, (), 0
    command = "meta:templates:describe hugo "
    for flags in ("--json --format=text", "--json --format=yaml", "--json=checks,files",
                  "--json=template.id,template", "--json=template,template.id", "--json template.id,source",
                  "--json=approval.items,approval.trustReasons --format=yaml"):
        yield command + flags, (), 0
    for flags in ("--json=target,target", "--json=template.id,template.id --format=yaml", "--json=files,files"):
        yield command + flags, (), 1
    yield command + "--json=" + ",".join(["target"] * 64), (), 1
    for fmt in ("table", "ndjson", "text"):
        yield command + "--json=source.kind --format=" + fmt, (), 2
        if fmt != "text":
            for prefix in ("", "--json "):
                yield command + prefix + "--format=" + fmt, (), 2
    for streams in ((0, 1, 2), (1,), (2,)):
        for flags in ("--json", "--format=yaml", "--json=template.id --color=always"):
            yield command + flags, streams, 0


def refusals(native):
    marker = "UI_SYNTHETIC_MARKER"
    stderr_cases = [
        f"./{marker} --format=yaml", f"hugo --json=files.{marker} --format=yaml",
        f"hugo --json=target.{marker} --format=table", f"hugo --json=target,,{marker}",
        f"hugo --json={marker} --format=text",
    ]
    stdout_cases = [
        f"{marker} --json", f"https://example.invalid/{marker} --json=source",
        f"hugo --json=template.id --{marker}", f"hugo --jq={marker}", f"hugo --json=target,{marker}",
        f"hugo --json=template,template.{marker}", f"hugo --json=target,target,{marker} --format=ndjson",
        "hugo --json=redactionTokens",
        "hugo --json=steps.0", "hugo --json=questions.length", "hugo --json=template.",
        "hugo --json=" + ",".join(["template"] * 65), "hugo --json=" + "x" * 65,
    ]
    invalid = stdout_cases + stderr_cases
    for args in invalid:
        out, err = run(native, "templates:describe " + args, 80, (), {}, status=2)
        machine = args in stdout_cases
        if (bool(out) != machine or bool(err) == machine or marker.encode() in out + err or
                b"This operation is unavailable in the native preview." not in out + err):
            raise SystemExit(f"Unsafe or unexpected refusal for {args}")
    print(f"{len(invalid)} synthetic refusal checks passed")


def compare(native, reference):
    refusals(native)
    for count, (command, streams, status) in enumerate(cases(), 1):
        args = command, 36, streams, {}
        expected = run(reference, *args, status=status)
        if not any(expected) or run(native, *args, status=status) != expected:
            raise SystemExit(f"Mismatch for {command}, streams={streams}")
    print(f"{count} compiled template comparisons passed")


if __name__ == "__main__":
    compare(*(Path(arg).resolve(strict=True) for arg in sys.argv[1:]))
