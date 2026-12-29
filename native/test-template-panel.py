"""Linux, Python 3.11+. Supply the compiled native CLI and the reference CLI."""
import json
from pathlib import Path
import re
import sys

from pty_fixture import run


def check(condition, case):
    if not condition:
        raise SystemExit(f"Template output mismatch for {case}")


def compare(native, reference):
    items = json.loads(Path(__file__).with_name("template_metadata.json").read_bytes())
    tty = (0, 1, 2)
    for item in items:
        name = item["template"]["id"]
        command = f"templates:describe {name}"
        for width, streams, flags, env in [
            (34, tty, "", {}), (80, tty, "", {}), (132, tty, "", {}),
            (12, tty, "", {}), (62, (1,), "", {}), (80, (2,), "", {}),
            (80, (), "", {}), (80, tty, " --format=json", {}),
            (80, (), " --format=json", {}), (80, tty, " --renderer=plain", {}),
            (0, tty, "", {"COLUMNS": "42"}), (80, tty, "", {"COLUMNS": "44"}),
        ]:
            case = command + flags, width, streams, env
            expected = run(reference, *case)
            check(expected[0] and not expected[1] and run(native, *case) == expected, case)

        for flags, env in [("", {"NO_COLOR": "1"}), ("", {"TERM": "dumb"}), (" --color=never", {})]:
            case = command + flags, 80, tty, env
            expected, err = run(reference, *case)
            # The reference keeps achromatic styling. Native opt-outs suppress all SGR.
            visible = re.sub(rb"\x1b\[[0-9;]*m", b"", expected)
            check(not err and b"\x1b" not in visible and run(native, *case) == (visible, b""), case)

    print(f"{len(items)} templates matched across 12 exact and 3 visible-text cases each")
    for env in ({"NO_COLOR": "1"}, {"TERM": "dumb"}):
        out, err = run(native, "version --bad", 80, tty, env, status=2)
        check(not out and err and b"\x1b" not in err, env)
    marker = "UI_SYNTHETIC_MARKER"
    for flags in ("", " --format=json"):
        out, err = run(native, f"templates:describe {marker}{flags}", 80, tty, {}, status=2)
        check(marker.encode() not in out + err and bool(out) == bool(flags) and bool(err) != bool(flags), flags)
    print("Two footer opt-outs and two synthetic refusal controls passed")


if __name__ == "__main__":
    compare(*(Path(arg).resolve(strict=True) for arg in sys.argv[1:]))
