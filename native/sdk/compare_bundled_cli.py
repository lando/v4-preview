"""Compare shipping bundled help and field lists with the pinned compiled CLI."""
import argparse
from pathlib import Path

from compare import execute
from compare_metadata import COMMANDS, verify_reference


def compare(reference, candidate):
    forms = (
        "{} --help", "{} --json", "--json {}",
        "--renderer plain help {}", "help --color never {}",
        "{} --format text -h", "{} --help --color never",
        "--color=never {} --renderer plain --help --format text",
        "{} -h --renderer plain --color never --format text",
    )
    for command in COMMANDS:
        for form in forms:
            args = form.format(command)
            expected = execute(reference, args, None, True)
            if expected[0] or not expected[1] or expected[2]:
                raise AssertionError(("reference", args, expected[0]))
            actual = execute(candidate, args, None, False)
            if actual != expected:
                raise AssertionError(("candidate", args, actual[0]))
    print(len(COMMANDS) * len(forms), "compiled bundled metadata comparisons passed")

    # Never send a possible invocation or external command to the reference.
    refused = (
        "db:export --help -- extra", "db:export --help --format json",
        "db:export --help --trust-project", "db:export --help --color always",
        "db:export -h --renderer plain --yes", "db:export --help -j",
        "db:export --help --format text --format=json", "db:export -j",
        "--json=file db:export", "--json db:export file", "--json external:dump",
        "help external:dump --renderer plain",
    )
    for args in refused:
        if execute(candidate, args, None, False)[0] != 2:
            raise AssertionError(("expected refusal", args))
    print(len(refused), "native refusals passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "reference", "candidate"):
        parser.add_argument(name, type=lambda p: Path(p).resolve(strict=True))
    opts = parser.parse_args()
    verify_reference(opts.source, opts.reference)
    compare(opts.reference, opts.candidate)
