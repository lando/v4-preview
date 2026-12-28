"""Exercise only allowlisted metadata queries in disposable Linux fixtures."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile

from command_inputs import generate
from compare import build, execute
from project import project

COMMANDS = (
    "profile:list", "profile:show", "db:import", "db:export", "db:snapshot", "db:snapshots",
    "db:snapshots:prune", "db:restore", "db:reset", "db:creds:apply", "db:seed", "schedule:list",
    "schedule:run", "github-actions:list", "github-actions:plan",
)


def verify_reference(source, baseline):
    # Pinned source digest from the trusted reference build at 48d4e9187.
    dist = source / "core/dist"
    receipt = (dist / "lando.source-digest").read_text().splitlines()
    if len(receipt) != 2 or receipt[0] != "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88":
        raise ValueError("Unexpected reference source digest")
    for path in (baseline, dist / "lando"):
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != receipt[1]:
                raise ValueError("Reference binary differs from the build receipt")
    if generate(source) != Path(__file__).with_name("inputs.blood").read_text():
        raise ValueError("Stale SDK input descriptors")


def read(binary, args, reference=False):
    status, out, err = execute(binary, args, None, reference)
    if status or err or not out:
        raise AssertionError((args, status, out[:300], err[:300]))
    return out


def check_registry(binary, reference):
    plugins = json.loads(read(binary, "__internal:sdk"))
    if plugins != project():
        raise AssertionError("Compiled SDK differs from the manifest inventory")
    observed = {cmd["id"]: (p["name"], cmd["summary"], cmd["policy"] != "unspecified")
                for p in plugins for cmd in p["commands"]}
    inventory = json.loads(read(reference, "help --format=json", True))["result"]["all"]
    expected = {c["canonicalId"]: (c["plugin"], c["summary"], c.get("destructive", False))
                for c in inventory if c["source"] == "plugin" and c["provenance"] == "bundled"}
    if observed != expected or set(expected) != set(COMMANDS):
        raise AssertionError((observed, expected))
    for topic in {cmd.split(":")[0] for cmd in expected}:
        ids = json.loads(read(binary, "__internal:sdk " + topic))
        if ids != sorted(cmd for cmd in expected if cmd.startswith(topic + ":")):
            raise AssertionError((topic, ids))
    print(f"{len(plugins)} manifest records and {len(expected)} compiled command identities matched")


def compare(binary, reference):
    check_registry(binary, reference)
    cases = [(cmd + " " + suffix, "") for cmd in COMMANDS for suffix in ("--help", "-h", "--json")]
    cases += [("help " + cmd, "__internal:sdk ") for cmd in COMMANDS]
    cases += [(form.format(command), "") for command in ("global:list", "meta:global:list")
              for form in ("{}", "{} --format=text", "{} --format=table", "{} --format=json", "--format json {}",
                           "{} -j", "{} --json", "{} --renderer=plain", "{} --color=never")]
    failures = []
    for args, prefix in cases:
        expected = read(reference, args, True)
        actual = read(binary, prefix + args)
        if expected != actual:
            i = next((i for i, (a, b) in enumerate(zip(expected, actual)) if a != b), min(len(expected), len(actual)))
            failures.append((args, i, expected[i:i+90], actual[i:i+90]))
    if failures:
        raise AssertionError(failures)
    print(f"{len(cases) - len(COMMANDS)} identical-argv comparisons and {len(COMMANDS)} direct help queries passed")
    # The foundation still owns help topics. Ensure we detect any integration change.
    for cmd in COMMANDS:
        status, out, err = execute(binary, "help " + cmd, None, False)
        if status != 2 or out or b"unavailable in the native preview" not in err:
            raise AssertionError((cmd, status, out, err))
    refused = ("db:reset", "db:reset -j", "db:import --yes", "db:export --json=path",
               "schedule:run --help extra", "global:list --format=yaml", "__internal:sdk unknown")
    for args in refused:
        result = execute(binary, args, None, False)
        if result != (2, b"", b"Unsupported metadata request.\n"):
            raise AssertionError((args, result))
    print(f"{len(refused)} native refusals and 15 foundation help gaps verified")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--source", type=Path, required=True)
    options = parser.parse_args()
    baseline = options.baseline.resolve(strict=True)
    verify_reference(options.source, baseline)
    with tempfile.TemporaryDirectory() as tmp:
        binary = build(Path(tmp), (*COMMANDS, "meta:global:list", "__internal:sdk"), "metadata", measure=True)
        for path in (binary.with_name("control"), binary):
            data = path.read_bytes()
            print(path.name, len(data), "bytes, gzip-9", len(gzip.compress(data, mtime=0)))
            print([line.strip() for line in subprocess.check_output(["readelf", "-d", path], text=True).splitlines()
                   if "NEEDED" in line])
        compare(binary, baseline)
