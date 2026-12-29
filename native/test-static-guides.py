"""Pinned static guide checks. Read snippets as bytes, never feed a shell."""
import argparse
import hashlib
import json
import re
import shutil
import tempfile
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

GUIDES = {
    "scripting-with-json": (
        "48e9dc529e20418dc5ab03e2fa59789bc6455183c505285c4ec5b0cd5c80c41b",
        ["list-version-json-keys", "reject-unadvertised-formats", "streaming-commands-offer-ndjson",
         "reject-json-jq-conflicts", "read-flag-placement-from-help", "help-refuses-table-and-ndjson"],
    ),
    "cli/shell-completion": (
        "74ec667c51e53dd1a5c9f181776d825645cce186b494ea308c9a373fd637f4b9",
        ["print-the-script", "shellenv-registers-completion"],
    ),
}


def require(condition, context):
    if not condition:
        raise SystemExit(context)


def scenarios():
    for path, (digest, names) in GUIDES.items():
        raw = (ROOT.parent / "docs/guides" / (path + ".mdx")).read_bytes()
        require(hashlib.sha256(raw).hexdigest() == digest, "Review changed guide " + path)
        for name in names:
            block = raw.decode().split(f'<Scenario id="{name}"', 1)[1].split("</Scenario>", 1)[0]
            yield name, re.findall(r'<(?:Run|Verify) [^\n]*?/>', block)


def verify(result, step, context):
    status, out, _ = result
    expected = re.search(r'expectExit=\{(\d+)\}', step)
    require(status == (int(expected[1]) if expected else 0), context + " status")
    for index, pattern in enumerate(re.findall(r'regex: ("(?:\\.|[^"\\])*")', step)):
        matched = re.search(json.loads(pattern), out.decode()) is not None
        require(matched == (index == 0), context + " stdout")
    if 'not:' in step:
        require(step.count("regex:") == 2, context + " negative assertion")
    if "expect=" in step:
        require("stdout:" in step and "regex:" in step, context + " unknown assertion")


def exercise(reference, candidate, root):
    # The compiled reference embeds its own executable directory in shellenv.
    exact = total = complete = 0
    added = 0
    for name, steps in scenarios():
        passed = True
        work = root / name
        work.mkdir()
        env = environment(str(work))
        for step in steps:
            tag = re.search(r'errorTag="(\w+)"', step)
            if tag:
                for status, out, err in (expected, actual):
                    if name == "reject-json-jq-conflicts":
                        require(not err and json.loads(out)["error"]["_tag"] == tag[1], name + " error tag")
                    else:
                        require(status == 2 and tag[1].encode() in out + err, name + " error tag")
                continue
            command = re.search(r'command="lando ([a-zA-Z0-9: .=-]+)"', step)[1]
            args = command.split()
            if "--jq" in args:
                require(command in ("version --json --jq .", "version --format=ndjson --jq ."),
                        "Only pinned pre-execution conflicts are allowed")
            expected = run(reference, args, work, env)
            actual = run(candidate, args, work, env)
            total += 1
            verify(expected, step, command)
            if command == "help -hh --format=json":
                require(actual[0] == 2 and b"NativeUnsupportedError" in actual[1] and not actual[2], command)
                passed = False
                continue
            verify(actual, step, command)
            require(actual == expected, command + " differs from reference")
            exact += 1
            added += name == "reject-json-jq-conflicts"
        complete += passed
        print(name, "pass" if passed else "incomplete")
    print(f"{exact}/{total} exact, {complete}/8 complete including {added} new conflict checks")
    require((exact, total, complete, added) == (34, 35, 7, 4), "Unexpected guide counts")


def conflicts(reference, candidate, root):
    work = root / "conflicts"
    work.mkdir()
    env = environment(str(work))
    # The reference must reject every one of these before jq evaluation.
    cases = [
        "--json --jq=. --format=" + fmt for fmt in ("text", "table", "ndjson", "json", "yaml")
    ] + [
        "--jq . --json", "--json=core --json --jq .", "--format=table --jq .",
        "--format=text --jq=.", "--format=ndjson --json=core", "--format=ndjson --json=core --jq .",
        "--json --json=platform,core --format=ndjson --jq=.", "--format=json --format=ndjson --jq .",
    ]
    for case in cases:
        args = ["version", *case.split()]
        expected = run(reference, args, work, env)
        require(expected[0] == 2 and not expected[2] and run(candidate, args, work, env) == expected, case)
    print(len(cases), "exact conflict precedence controls")

    # Never give the reference an executable filter or a private field.
    for case in ["--jq .", "--json=core --jq .", "--format=yaml --jq .", "-j --jq .",
                 "--json=private_canary", "--json=core,private_canary", "--json=private_canary,",
                 "--format=ndjson --json=private_canary --jq .", "--json=private_canary --format=text",
                 "--format=yaml --json=private_canary --jq ."]:
        status, out, err = run(candidate, ["version", *case.split()], work, env)
        require(status == 2 and b"private_canary" not in out + err and
                (b"NativeUnsupportedError" in out or b"unavailable" in err), case)
    for flags in [["--json"], ["--format=ndjson"]]:
        require(run(candidate, ["version", *flags, "--jq", "private_canary"], work, env) ==
                run(candidate, ["version", *flags, "--jq", "."], work, env), "filter leaked")
    for key in ["LANDO_RENDERER", "LANDO_COLOR", "LANDO_LOG_LEVEL"]:
        for flags in [["--json", "--jq", "."], ["--json=core"], ["--format=ndjson", "--jq=."]]:
            status, out, err = run(candidate, ["version", *flags], work, env | {key: "private_canary"})
            require(status == 2 and b"private_canary" not in out + err and b"NativeUnsupportedError" in out,
                    key)
    print("10 unsupported requests, 2 filter and 9 environment non-disclosure checks passed")


def controls(candidate, root):
    env = environment(str(root))
    data = root / "data"
    command = "shellenv --shell=posix --format=json"

    def refuse(args, settings):
        status, out, err = run(candidate, args.split(), root, settings)
        require(status == 2 and b"NativeUnsupportedError" in out and not err, args)
        require(b"synthetic_private" not in out and b"meta:completion" not in out, "disclosure")

    for override in ["relative", "a:b", "a'b", "%BIN%", "a b", "a\nb", "a*"]:
        refuse(command, env | {"LANDO_USER_DATA_ROOT": str(root / override) if override != "relative" else override})
    for key in ["LANDO_CONFIG__USER_DATA_ROOT", "LANDO_CONFIG__user_data_root",
                "LANDO_CONFIG____USER_DATA_ROOT", "LANDO_CONFIG__USER_CONF_ROOT"]:
        refuse(command, env | {key: str(root / "synthetic_private")})
    for args in ["logs --format=ndjson --follow", "logs --format=ndjson --service=synthetic_private",
                 "shellenv --shell=unknown --format=json", command + " --json=result", command + " extra"]:
        refuse(args, env)
    require(not data.exists(), "unexpected data root write")
    data.symlink_to(root / "missing")
    refuse(command, env)
    data.unlink()
    data.mkdir()
    refuse(command, env)
    print("18 refusal controls passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, default=ROOT / "dist/lando")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        root = Path(tmp)
        reference = shutil.copy(args.baseline, root / "reference")
        candidate = shutil.copy(args.candidate, root / "candidate")
        exercise(reference, candidate, root)
        for alias in ["tcsh", "sh", "bash", "zsh", "ksh", "pwsh"]:
            folder = root / alias
            folder.mkdir()
            env = environment(str(folder))
            argv = ["shellenv", "--shell=" + alias, "--format=json"]
            expected = run(reference, argv, folder, env)
            require(expected[0] == 0 and expected == run(candidate, argv, folder, env), alias)
        print("6 shell aliases matched")
        conflicts(reference, candidate, root)
        controls(candidate, root)
