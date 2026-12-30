"""Replay pinned compiled output with inert, in-memory SDK observations only."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from fixtures import environment
from smoke import ROOT, run

# Separate fixed review inputs. These are never derived from observed packages.
PINS = {
    "system": "e01045bd7a2db25cb31b723884bfc143379d46f6b64da64182ab867e9af863de",
    "user": "ec3a4a029fc1d6a460fa05b76701f5c3e23600e901c150389c19aa17149222f5",
    "app": "c7c4c71e0731d938d201946c3b916e40786b62ca7a0613ba4ccaf5b478ed2095",
}
MANIFEST = "657b513325a11f73347c03dc95e9c9452511c32fe72fc196f4378633816a3147"
ALIAS_MANIFEST = "180c799ec05b476423770e439a91b4171e3cc7ddc300e28fcc07e75bbb49a2e8"
CONTENT = "a5f31b707154b5ae2f06ab7a3290f550d6e200ddb16f4ce00625fbc48bd1c6bd"
REFERENCE = "f04501f25ffed43b6c3b63b3ffdfb4cb887f9b7a72d5cf852e4f5634c6689a0a"


def require(value, message):
    if not value:
        raise SystemExit(message)


def inputs(scope, *, name="@example/fx", command_id="fx:dump",
           row_aliases=False, page_aliases=False):
    ident = dict(name=name, version="1.0.0")
    command = dict(id=command_id, summary=f"Run {command_id}.")
    aliases = ["dump", "fx:export"]
    if row_aliases:
        command["aliases"] = aliases
    descriptor = dict(**ident, api=4, entry="index.ts", contributes=dict(commands=[command]))
    body = json.dumps(dict(**ident, landoPlugin=descriptor))
    sources = []
    for tier in PINS:
        root = f"/synthetic/{tier}/plugins"
        path = root + "/" + name.replace("/", "-")
        registry = {ident["name"]: dict(**ident, path=path)} if tier == scope else {}
        packages = [dict(path=path, body=body)] if tier == scope else []
        sources.append(dict(scope=tier, root=root, registry=json.dumps(registry), packages=packages))
    page = dict(api=1, id=command["id"], owner=ident["name"], version=ident["version"],
                manifest=MANIFEST, summary=command["summary"], aliases=[], flags=[], args=[], defaults=[])
    if row_aliases:
        page["manifest"] = ALIAS_MANIFEST
    if page_aliases:
        page["aliases"] = aliases
    return json.dumps(sources), json.dumps(page, separators=(",", ":"))


def refresh_fixture():
    # Only synthetic observations come from this builder. The review decisions
    # below are separate constants, never copied from a discovery result.
    user = json.loads(inputs("user")[0])[1]
    other = json.loads(inputs("user", name="@example/other", command_id="other:list")[0])[1]
    rival = json.loads(inputs("user", name="@example/other")[0])[1]
    return f'''
priv fn refresh(original: Vec<sdk.InstalledSource>, original_pin: sdk.PagePin, wire: str)
    -> BoundHelp fails {{ sdk.DiscoveryError }} {{
    let user = std.json.decode<sdk.InstalledSource>(r#"{json.dumps(user)}"#) ?? fail .Conflict
    let other = std.json.decode<sdk.InstalledSource>(r#"{json.dumps(other)}"#) ?? fail .Conflict
    let rival = std.json.decode<sdk.InstalledSource>(r#"{json.dumps(rival)}"#) ?? fail .Conflict
    let user_review = "{PINS['user']}"
''' + '''
    let occupied = occupied_commands().split(" ")
    let pin = original_pin.clone()
    let initial = bind_help(original, [], pin, wire)?
    let sources = original.clone()
    sources[1] = other
    let added = sdk.discover_installed(1, sources, occupied, [])?
    if added.commands.len() != 2 || added.commands[0].id != "other:list" ||
        added.commands[1].id != pin.id || added.commands[1].manifest_digest != pin.manifest { fail .Conflict }
    if !((try sdk.decode_page(sources, occupied, [], pin, wire)) is .Err(.Unavailable)) { fail .Conflict }

    // A separate review admits this page to SDK inspection only. Listing
    // both commands would expose a second, unreviewed public description.
    pin.observation = "235483f476b68939b2ba721f60b83a407843527be084633626eb0d4c6ddf47f1"
    let inspected = sdk.decode_page(sources, occupied, [], pin, wire)?
    if sdk.page_help(inspected, version(), false)? != initial.text ||
        !((try bind_help(sources, [], pin, wire)) is .Err(.Unavailable)) { fail .Conflict }

    // Changing policy alone invalidates the otherwise identical observation.
    let disabled: Vec<str> = ["@example/other"]
    if !((try sdk.decode_page(sources, occupied, disabled, pin, wire)) is .Err(.Unavailable)) { fail .Conflict }
    if !((try bind_help(sources, disabled, original_pin, wire)) is .Err(.Unavailable)) { fail .Conflict }
    pin.observation = "cd48f1be10254dabef65b49502d22da5fc5480868b30f50bb67d09d96af58831"
    let renewed = bind_help(sources, disabled, pin, wire)?
    if renewed.text != initial.text || renewed.json != initial.json { fail .Conflict }
    let reserved = occupied.clone()
    reserved.push("extra:reserved")
    let stable = sdk.discover_installed(1, sources, reserved, disabled)?
    if stable.commands.len() != 1 || stable.commands[0].id != pin.id ||
        !((try sdk.decode_page(sources, reserved, disabled, pin, wire)) is .Err(.Unavailable)) { fail .Conflict }

    // Different packages compete by first claim. Even an exact observation
    // for the new winner cannot transfer the old page's owner approval.
    sources[1] = rival
    let winner = sdk.discover_installed(1, sources, occupied, [])?
    if winner.commands.len() != 1 || winner.commands[0].id != pin.id ||
        winner.commands[0].plugin != "@example/other" || winner.commands[0].provenance != "user" { fail .Conflict }
    if !((try bind_help(sources, [], original_pin, wire)) is .Err(.Unavailable)) { fail .Conflict }
    pin.observation = "ee574ffd8193acde1a9fc906df3c2e8c610201a3477ae4b95646365e9d1fe06a"
    if winner.digest != pin.observation ||
        !((try bind_help(sources, [], pin, wire)) is .Err(.Unavailable)) { fail .Conflict }

    // Same package, byte-identical manifest. App replaces user in place.
    sources[1] = user
    let lower = sources.clone()
    lower[2].packages = []
    lower[2].registry = "{}"
    pin.observation = user_review
    let prior = bind_help(lower, [], pin, wire)?
    let shadow = sdk.discover_installed(1, sources, occupied, [])?
    if prior.id != pin.id || shadow.commands.len() != 1 || shadow.commands[0].provenance != "app" ||
        shadow.commands[0].manifest_digest != pin.manifest ||
        !((try bind_help(sources, [], pin, wire)) is .Err(.Unavailable)) { fail .Conflict }
    renewed
}
'''


def build(tmp):
    # A separate entry supplies a constant observation. The shipping entry
    # receives no document, scope or pins through its environment or argv.
    for package in ["cli", "support", "sdk", "ui", "platform", "planner", "landofile", "doctor", ".local"]:
        folder = ROOT / package
        if package == ".local":
            for name in ["config", "configcli", "discovery", "provider", "selection", "identity", "doctorread"]:
                shutil.copytree(folder / name, tmp / package / name)
        else:
            shutil.copytree(folder, tmp / package, ignore=shutil.ignore_patterns(".local", "dist"))
    shutil.copytree(ROOT / "plan", tmp / "plan")
    for file in ["package.lock", "workspace.blood"]:
        shutil.copy(ROOT / file, tmp)
    entry = tmp / "cli/main.blood"
    source = entry.read_text()
    require(source.count("dispatch(args, host, .None)") == 1, "Review the shipping host boundary")
    source = source.replace("dispatch(args, host, .None)", "dispatch(args, host, .Some(page))")
    source = source.replace("let args = std.os.args()", """let raw = std.os.args()
    let args = raw.slice(1, raw.len())
    let result = try sample(raw[0])
    if raw[0] == "app-alias" && !(result is .Err(.UnsupportedRequest)) { return 3 }
    if raw[0] == "app-page-alias" && !(result is .Err(.Unavailable)) { return 3 }
    let .Ok(page) = result else { return 2 }""")
    source += """
priv fn sample(which: str) -> BoundHelp fails { sdk.DiscoveryError } {
    let pin = sdk.PagePin { id: "fx:dump", observation: "", manifest: "%MANIFEST%",
        content: "%CONTENT%", public_text: ["fx:dump", "@example/fx", "Run fx:dump."] }
    let disabled: Vec<str> = []
    let raw = ""
    let wire = ""
""".replace("%MANIFEST%", MANIFEST).replace("%CONTENT%", CONTENT)
    for tier, digest in PINS.items():
        raw, wire = inputs(tier)
        source += f'''    if which == "{tier}" || which.starts_with("{tier}-") {{
        raw = r#"{raw}"#
        wire = r#"{wire}"#
        pin.observation = "{digest}"
    }}
'''
    # SDK simple page pins from sdk/installed/help/authored.py, with root occupied IDs.
    raw, wire = inputs("app", row_aliases=True, page_aliases=True)
    _, mismatch = inputs("app", page_aliases=True)
    source += f'''    if which == "app-alias" || which == "app-page-alias" {{
        pin.public_text.push("dump")
        pin.public_text.push("fx:export")
        wire = r#"{mismatch}"#
        pin.content = "8b89715c737a15fed75453340a1ce27dc0ac2457988051190588898e7cd5e697"
    }}
    if which == "app-alias" {{
        raw = r#"{raw}"#
        wire = r#"{wire}"#
        pin.observation = "562396540c172dec143997b38265d7f01fc1118a5b63cd8e508b3ccd74fd413e"
        pin.manifest = "{ALIAS_MANIFEST}"
        pin.content = "135af1b12daf2630402881f459ea3a21b8ebb16607da5c737117dd6048b748de"
    }}
'''
    source += '''    if which == "app-disabled" { disabled.push("@example/fx") }
    if which == "app-stale" { raw = raw.replace("1.0.0", "1.0.1") }
    if which == "app-mutated" { wire.push(" ") }
    if which == "app-private" { pin.public_text = ["fx:dump", "@example/fx"] }
    if which == "app-owner" { pin.id = "app:start" }
    if which == "app-host" { pin.observation = "" }
    let sources = std.json.decode<Vec<sdk.InstalledSource>>(raw) ?? fail .Unavailable
    if which == "app-missing" { sources = sources.slice(1, 3) }
    if which == "app-alias" {
        // A bad fixture must never count as a binding refusal.
        let .Ok(page) = try sdk.decode_page(sources, occupied_commands().split(" "), disabled, pin, wire)
            else { fail .Conflict }
        if sdk.page_inputs(page).aliases != ["dump", "fx:export"] { fail .Conflict }
    }
    if which == "app-refresh" || which == "app-refresh-stale" {
        if which == "app-refresh-stale" { pin.observation = "" }
        return refresh(sources, pin, wire)?
    }
    return bind_help(sources, disabled, pin, wire)?
}
'''
    entry.write_text(source + refresh_fixture())
    binary = tmp / "probe"
    subprocess.run([ROOT / ".local/blood/blood", "--frozen", "build", "lando.main",
                    "--release", "-o", binary], cwd=tmp, check=True)
    return binary


def reference(capture, case, command):
    require(case["steps"] == [[command, 0]], "Unexpected command in capture")
    step = case["runs"][0]["reference"][0]
    key = step["stdout"]
    require(re.fullmatch("[a-f0-9]{64}", key), "Invalid stream hash")
    path = capture / "streams" / key
    require(path.resolve(strict=True) == path and path.is_file(), "Invalid stream path")
    expected = path.read_bytes()
    require(step["code"] == 0 and hashlib.sha256(expected).hexdigest() == key
            and step["stderr"] == hashlib.sha256(b"").hexdigest(), "Invalid reference stream")
    return expected


def check(capture, candidate):
    report = json.loads((capture / "report.json").read_bytes())
    require(report["receipt"][1] == REFERENCE, "Wrong reference")
    with tempfile.TemporaryDirectory(dir="/tmp") as folder:
        tmp = Path(folder)
        probe = build(tmp)
        work = tmp / "work"
        work.mkdir()
        env = environment(str(work))
        for tier in PINS:
            for variant, command in [("direct", "fx:dump --help"), ("alias", "help fx:dump"),
                                     ("json", "fx:dump --help --format=json"), ("list", "help --all")]:
                case = report["cases"][f"installed/{tier}/{variant}"]
                expected = reference(capture, case, command)
                argv = command.split()
                actual = run(probe, [tier, *argv], work, env)
                if variant == "json":
                    require(json.loads(expected)["result"]["target"]["implementation"] == "validated"
                            and json.loads(actual[1])["result"]["target"]["implementation"] == "discovered",
                            "Invalid implementation claim")
                    expected = expected.replace(b'"implementation":"validated"', b'"implementation":"discovered"', 1)
                require(actual == (0, expected, b""), (tier, variant, actual[0]))
        print("9 exact text comparisons and 3 JSON projections against compiled reference captures")
        for argv in [["help", "--all"], ["fx:dump", "--help"], ["fx:dump", "--help", "--format=json"]]:
            expected = run(probe, ["app", *argv], work, env)
            require(expected[0] == 0 and run(probe, ["app-refresh", *argv], work, env) == expected, argv)
        require(run(probe, ["app-refresh-stale", "help", "--all"], work, env) == (2, b"", b""),
                "Invalid starting approval")
        print("Reviewed refresh matched original listing, text and JSON after reconfiguration controls")
        for reason in ["disabled", "stale", "mutated", "private", "owner", "host", "missing"]:
            for argv in [["help", "--all"], ["fx:dump", "--help"]]:
                require(run(probe, ["app-" + reason, *argv], work, env) == (2, b"", b""), reason)
        print("14 invalid observation controls refused")
        for key in ["app-alias", "app-page-alias"]:
            for argv in [["help", "--all"], ["fx:dump", "--help"], ["fx:dump", "--help", "--format=json"]]:
                require(run(probe, [key, *argv], work, env) == (2, b"", b""), (key, argv))
        print("6 alias refusals including a valid SDK page and a separately pinned page-only mismatch")
        for cmd in ["fx:dump --help", "help fx:dump", "fx:dump --help --format=json",
                    "help fx:dump --format=json", "synthetic:private --help --format=json"]:
            code, out, err = run(candidate, cmd.split(), work, env)
            require(code == 2 and (b"NativeUnsupportedError" in out or b"unavailable" in err)
                    and b"synthetic" not in out + err, cmd)
        print("5 shipping host refusals")
        catalog = json.loads((ROOT / "catalog.json").read_bytes())
        compiled = {row[0] for row in catalog["commands"]} - catalog["builtins"].keys()
        require(len(compiled) == 15, "Review compiled commands")
        for name in sorted(compiled):
            text = reference(capture, report["cases"]["help/" + name], name + " --help")
            for argv in [[name, "--help"], ["help", name], ["--color=never", name, "-h"],
                         [name, "--help", "--format=text"], ["help", name, "--renderer=plain"]]:
                require(run(candidate, argv, work, env) == (0, text, b""), argv)
        print("15 canonical help captures and 60 equivalent plain help requests matched")
        for args in ["db:export --help -j", "db:export --help --format=json",
                     "db:export --help --format=text --format=json"]:
            status, out, err = run(candidate, args.split(), work, env)
            require(status == 0 and not err and json.loads(out)["result"]["target"]["implementation"] == "discovered", args)
        for args in ["db:export --help -- extra", "db:export --help --jq .", "db:export --help --json=file",
                     "db:export --help --json a,b --json", "db:export --help --trust-project",
                     "db:export --help --json=file --json", "db:export -j"]:
            require(run(candidate, args.split(), work, env)[0] == 2, args)
        print("7 unsupported compiled requests refused")
        require(list(work.iterdir()) == [work / "home"] and not list((work / "home").iterdir()), "Host wrote files")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path)
    parser.add_argument("--candidate", type=Path, default=ROOT / "dist/lando")
    options = parser.parse_args()
    check(options.capture.resolve(strict=True), options.candidate.resolve(strict=True))
