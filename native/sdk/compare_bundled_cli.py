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
        "--help {}", "{} --help --help", "--json {} --json",
        "--format json {} --help --format text",
        "--renderer json {} --help --renderer plain",
        "--color always {} --help --color never",
        "--color never {} --help --color always", "{} --help --color always",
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

    # A direct help flag bypasses the help command's narrower format list.
    for command in COMMANDS:
        for fmt in ("table", "ndjson"):
            for form, code in (("{} --help", 0), ("help {}", 2)):
                args = f"{form.format(command)} --format={fmt}"
                expected = execute(reference, args, None, True)
                if expected[0] != code or execute(candidate, args, None, False) != expected:
                    raise AssertionError(("help format", args))
    print("30 direct text results and 30 indirect format errors matched")

    controls = (
        ("--help db:export --format=table", 0),
        ("-h db:export --format=ndjson", 0),
        ("help db:export --format=table --renderer=json", 2),
        ("help db:export --format=json --format=table", 2),
        ("help db:export --format=table --format=ndjson", 2),
        ("help db:export --format=table --format=text", 0),
        ("help db:export --format=ndjson --help", 2),
        ("help db:export --format=xml", 2),
        ("db:export --help --format=bogus --format=table", 2),
    )
    for args, code in controls:
        expected = execute(reference, args, None, True)
        if expected[0] != code or execute(candidate, args, None, False) != expected:
            raise AssertionError(("format precedence", args))
    print(len(controls), "format precedence controls matched")

    # Only the reference loads an implementation. Assert the unique status
    # field before comparing the complete remaining bytes in declaration order.
    structured = (
        ("json", "{} --help --format=json"),
        ("json", "{} --help -j"),
        ("json", "--help {} --renderer=json"),
        ("json", "--format text help {} --format=json"),
        ("json", "--renderer plain {} --help --renderer json"),
        ("json", "--json {} --help --debug"),
        ("yaml", "--format yaml help {}"),
        ("yaml", "--renderer=json {} --help --format=yaml"),
        ("yaml", "--format json {} -h --format yaml --json"),
    )
    for command in COMMANDS:
        for fmt, form in structured:
            args = form.format(command)
            status, out, err = execute(reference, args, None, True)
            field = b'"implementation":"validated"' if fmt == "json" else b"    implementation: validated\n"
            if status or err or out.count(field) != 1:
                raise AssertionError(("reference status", args, status))
            expected = out.replace(field, field.replace(b"validated", b"discovered"))
            if execute(candidate, args, None, False) != (0, expected, b""):
                raise AssertionError(("discovered projection", args))
    print(len(COMMANDS) * len(structured), "compiled projections matched apart from implementation status")

    for flag, good in (("format", "text"), ("renderer", "plain"), ("color", "never")):
        for first, last in (("wrong", good), (good, "wrong")):
            args = f"--{flag} {first} db:export --help --{flag} {last}"
            expected = execute(reference, args, None, True)
            if expected[0] != 2 or execute(candidate, args, None, False) != expected:
                raise AssertionError(("invalid control", args))
    print("6 invalid duplicate controls matched")

    # Never send a possible invocation or external command to the reference.
    refused = (
        "db:export --help -- extra", "db:export --help --json=file",
        "db:export --help --trust-project", "db:export --help --json=file --json",
        "db:export -h --renderer plain --yes", "db:export --help --jq .",
        "db:export --help --json a,b --json", "db:export -j",
        "--json=file db:export", "--json db:export file", "--json external:dump",
        "help external:dump --renderer plain",
        "db:export --help --json=file --json --format=table",
        "help db:export --json a,b --json --format=ndjson",
        "help db:export --json foo.bar --format=yaml --json",
        "db:export --help --format=ndjson extra",
        "db:export --help --format=table --yes",
        "help db:export --format=table -- extra",
    )
    for args in refused:
        if execute(candidate, args, None, False)[0] != 2:
            raise AssertionError(("expected refusal", args))
    print(len(refused), "native refusals passed")
    for flag in ("--format=key=", "--renderer=key=", "--color=key=", "--jq ", "--json="):
        args = f"db:export --help {flag}PRIVATE"
        status, out, err = execute(candidate, args, None, False)
        if status != 2 or b"PRIVATE" in out + err:
            raise AssertionError(("unsafe diagnostic", flag))
    print("5 native diagnostic non-disclosure checks passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "reference", "candidate"):
        parser.add_argument(name, type=lambda p: Path(p).resolve(strict=True))
    opts = parser.parse_args()
    verify_reference(opts.source, opts.reference)
    compare(opts.reference, opts.candidate)
