"""Linux, Python 3.11+. Run with paths to version-matched native and reference CLIs."""
from pathlib import Path
import sys

from pty_fixture import run


def cases():
    all_tty = (0, 1, 2)
    for width, streams, settings in [
        (80, all_tty, {}), (34, all_tty, {}), (132, all_tty, {}),
        (80, all_tty, {"TERM": "dumb"}), (80, all_tty, {"NO_COLOR": "1"}),
        (62, (1,), {}), (80, all_tty, {"COLUMNS": "44"}),
    ]:
        for command in ("--help", "help version", "--color=always help version", "--color=never help version"):
            yield command, width, streams, settings
    yield "--renderer=plain --help", 80, all_tty, {}
    for streams in ((), (2,), (0,)):
        yield "--color=always help version", 34, streams, {"COLUMNS": "44"}
    for settings in ({}, {"COLUMNS": "44"}):
        for command in ("-h", "--help", "help", "help version", "version --help", "--color=always --help"):
            yield command, 0, all_tty, settings


if __name__ == "__main__":
    native, reference = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    for count, case in enumerate(cases(), 1):
        expected = run(reference, *case)
        if not expected[0] or expected[1] or run(native, *case) != expected:
            raise SystemExit(f"Help mismatch for {case}")
    print(f"Matched {count} compiled help cases including pipes, split streams and zero-width PTYs")
