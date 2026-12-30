"""Compare path-independent views and fail-closed controls in disposable apps."""
import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import runpy

from fixtures import environment
from smoke import ROOT, run

AUTHORED = runpy.run_path(str(ROOT / "test-authored.py"))
SUMMARY = runpy.run_path(str(ROOT / "test-app-summary.py"))
fixture_root = AUTHORED["fixture_root"]
snapshot = AUTHORED["snapshot"]
LANDOFILE = ".lando.yml"
CANONICAL = AUTHORED["CANONICAL"]
AMBIGUOUS = ("denver", "greenvale", "myenvprod", "myenvsettings", "myenvarchive", "openvpn", "denver/market")
ORDINARY = ("orchard", "ridgeview")
CANARY = "OpaqueCanary368"
MESSAGE = "This operation is unavailable in the native preview."
REMEDY = "This build cannot do this. Change or remove the options you passed, or use another command."
MACHINE_REFUSAL = {
    "apiVersion": "v4",
    "command": "cli:native",
    "ok": False,
    "error": {"_tag": "NativeUnsupportedError", "message": MESSAGE, "remediation": REMEDY},
    "warnings": [],
    "deprecations": [],
}


def view(*args):
    return ["app:config", *args]


def comparisons():
    for fmt in ("json", "yaml", "text"):
        flag = f"--format={fmt}"
        yield False, view("--source", "merged", flag)
        yield True, view(flag)
    yield False, view("--source=resolved", "--json=source,landofile")
    yield True, view("--source=merged", "--json=source,landofile")
    yield True, view("--source=merged", "get", "name", "--json=key,value")
    yield False, view("--source=resolved", "--path", "services.web.type", "--format=yaml")
    yield True, view("get", "name", "--format=text")
    yield False, view("--source=merged", "--path", "missing", "--format=json")


@contextmanager
def scenario(name, files, *, symlink=None, stopped=False):
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / name
        child = app / "workspace" / "docs"
        child.mkdir(parents=True)
        for filename, content in files.items():
            (app / filename).write_text(content)
        if stopped:
            (child / ".lando.stop").touch()
        if symlink:
            target = root / "target.yml"
            target.write_text(CANONICAL)
            (app / symlink).symlink_to(target)
        yield root, app, child, env


def checked(binary, args, cwd, env, root, before, label, *, hidden=()):
    result = run(binary, args, cwd, env)
    assert snapshot(root) == before, f"{label}: state changed"
    streams = result[1] + result[2]
    assert all(marker.encode() not in streams for marker in (CANARY, *hidden)), (
        f"{label}: an input marker was disclosed"
    )
    return result


def refusal(result, args, label):
    if "--format=json" in args or any(arg.startswith("--json=") for arg in args):
        code, out, err = result
        assert code == 2 and not err and json.loads(out) == MACHINE_REFUSAL, label
    else:
        expected = (2, b"", f"{MESSAGE} {REMEDY}\n".encode())
        assert result == expected, label


def compare(reference, native, previous):
    new_exact = kept_exact = old_refusals = 0
    for name in (*AMBIGUOUS, *ORDINARY):
        hidden = tuple(name.split("/")) if name in AMBIGUOUS else ()
        files = {LANDOFILE: CANONICAL, ".lando.local.yml": "name: sample-local\n"}
        with scenario(name, files) as (root, app, child, env):
            before = snapshot(root)
            for nested, args in comparisons():
                cwd = child if nested else app
                label = f"{name} nested={nested} {' '.join(args)}"
                markers = (*hidden, str(root))
                actual = checked(native, args, cwd, env, root, before, label, hidden=markers)
                expected = checked(reference, args, cwd, env, root, before, label, hidden=markers)
                assert expected[0] == 0, f"{label}: reference exited {expected[0]}"
                assert actual == expected, f"{label}: return code, stdout or stderr differs"
                if hidden:
                    new_exact += 1
                else:
                    kept_exact += 1
                if previous:
                    old = checked(previous, args, cwd, env, root, before, label, hidden=markers)
                    if hidden:
                        refusal(old, args, label)
                        old_refusals += 1
                    else:
                        assert old == actual, f"{label}: ordinary behavior changed"
    print(f"Exact reference comparisons: {new_exact} hidden-path, {kept_exact} ordinary")
    if previous:
        print(f"Previous binary: {old_refusals} hidden-path refusals, {kept_exact} ordinary matches")


def guards():
    valid = {LANDOFILE: CANONICAL}
    json_view = view("--format=json")
    for name in AMBIGUOUS:
        for args in (
            view("--source=raw", "--format=json"),
            view("--source=raw", "--json=source"),
            view("--source=raw", "get", "name", "--json=key,value"),
            view("--source=raw", "--path", "name", "--format=text"),
            view("validate", "--format=json"),
            ["app:config:validate", "--format=json"],
            ["app:config:lint", "--format=json"],
            view("--trust-project", "--format=json"),
            view("--trust-project", "--source=merged", "--format=json"),
        ):
            yield name, valid, args, {}
        for source in ("merged", "resolved"):
            yield name, {LANDOFILE: f"{CANARY}: [\n"}, view(f"--source={source}", "--format=json"), {}
            yield name, {LANDOFILE: f"name: {CANARY}\nname: duplicate\n"}, view(f"--source={source}", "--format=json"), {}
            yield name, {**valid, ".lando.local.yml": f"{CANARY}: [\n"}, view(f"--source={source}", "--format=json"), {}
        yield name, {}, json_view, {}
        yield name, valid, json_view, {"stopped": True}
    for name in (".env", "secret", "printenvoutput", "myenvdumpfiles", "myenvconfigfiles"):
        yield name, valid, json_view, {}
        yield name, valid, view("--source=merged", "get", "name", "--format=json"), {}
    for name in ("denver", "orchard"):
        yield name, {**valid, ".env": f"X={CANARY}\n"}, json_view, {}
        yield name, {}, json_view, {"symlink": LANDOFILE}
        yield name, valid, json_view, {"symlink": ".lando.local.yml"}
        yield name, {LANDOFILE: CANONICAL + f"x-data: {{token: {CANARY}}}\n"}, view("--source=merged", "--format=json"), {}
        yield name, valid, view("--source=merged", "get", "x-data.token", "--format=json"), {}
    yield "denver", {LANDOFILE: CANONICAL + "x-note: /opt/denver/data\n"}, view("--source=merged", "--format=json"), {}


def check_guards(native, previous):
    count = 0
    for case, (name, files, args, options) in enumerate(guards(), 1):
        with scenario(name, files, **options) as (root, app, child, env):
            before = snapshot(root)
            label = f"guard {case} ({name}, {' '.join(args)})"
            for binary in (native, previous) if previous else (native,):
                actual = checked(binary, args, child, env, root, before, label, hidden=(*name.split("/"), str(app)))
                refusal(actual, args, label)
        count += 1
    print(f"Generic nondisclosure refusals: {count} per binary")


def ordinary_raw(reference, native, previous):
    # An explicitly public path retains raw output including file coordinates.
    args = view("--source=raw", "--path", "name", "--format=json")
    with scenario("orchard", {LANDOFILE: CANONICAL}) as (root, app, child, env):
        before = snapshot(root)
        expected = checked(reference, args, child, env, root, before, "ordinary raw reference")
        assert expected[0] == 0 and str(app / LANDOFILE).encode() in expected[1]
        for binary in (native, previous) if previous else (native,):
            assert checked(binary, args, child, env, root, before, "ordinary raw") == expected
    print("Ordinary pathname-bearing raw output: 1 exact reference comparison")


def projection_checks(reference, native, previous):
    fields = "--json=source,sources,landofile,layers,path,filePath,value,key"
    files = {LANDOFILE: CANONICAL, ".lando.local.yml": "name: sample-local\n"}
    exact = refused = 0
    for name in ("orchard", "denver", "myenvarchive"):
        hidden = name in AMBIGUOUS
        with scenario(name, files) as (root, app, child, env):
            before = snapshot(root)
            markers = (str(root), name) if hidden else (str(root),)
            for source in ("merged", "resolved"):
                command = view(f"--source={source}")
                for flags, reason in (
                    ([fields], None),
                    (["--path", "name", fields], None),
                    (["get", "services.web.type", fields], None),
                    (["--path", "missing", fields], None),
                    (["--json=unknown"], "unknown_key"),
                    (["--json=source,source,landofile"], "duplicate_key"),
                ):
                    args = [*command, *flags]
                    label = f"{name} {' '.join(args)}"
                    actual = checked(native, args, child, env, root, before, label, hidden=markers)
                    expected = checked(reference, args, child, env, root, before, label, hidden=markers)
                    assert expected[0] == (1 if reason else 0), label
                    if reason:
                        error = json.loads(expected[1])["error"]
                        assert (error["_tag"], error["reason"]) == ("JsonProjectionError", reason), label
                    assert actual == expected, label
                    exact += 1
                    if previous:
                        old = checked(previous, args, child, env, root, before, label, hidden=markers)
                        if hidden:
                            refusal(old, args, label)
                        else:
                            assert old == expected, label
            for args in (
                view("--source=raw", "--json=source,layers"),
                view("--source=raw", "--path", "name", "--json=source,path,layers"),
                view("--source=raw", "get", "name", "--json=source,key,value"),
            ):
                label = f"{name} {' '.join(args)}"
                expected = checked(reference, args, child, env, root, before, label)
                assert expected[0] == 0 and str(app / LANDOFILE).encode() in expected[1], label
                actual = checked(native, args, child, env, root, before, label, hidden=markers if hidden else ())
                if hidden:
                    refusal(actual, args, label)
                    refused += 1
                else:
                    assert actual == expected, label
                    exact += 1
    print(f"Projection checks: {exact} exact, {refused} pathname-bearing refusals")


def summary_checks(reference, native, previous):
    exact = refused = 0
    for files, args in SUMMARY["positives"]():
        with scenario("denver", files) as (root, app, _, env):
            before = snapshot(root)
            markers = (str(root), "denver")
            label = f"summary comparison {exact + 1} {' '.join(args)}"
            actual = checked(native, args, app, env, root, before, label, hidden=markers)
            expected = checked(reference, args, app, env, root, before, label, hidden=markers)
            assert expected[0] == 0 and actual == expected, label
            if previous:
                old = checked(previous, args, app, env, root, before, label, hidden=markers)
                refusal(old, args, label)
        exact += 1
    for files, args in SUMMARY["refusals"]():
        with scenario("denver", files) as (root, app, _, env):
            before = snapshot(root)
            label = f"summary refusal {refused + 1} {' '.join(args)}"
            for binary in (native, previous) if previous else (native,):
                actual = checked(binary, args, app, env, root, before, label,
                                 hidden=(str(root), "denver", "OpaqueCanary"))
                refusal(actual, args, label)
        refused += 1
    print(f"Hidden-path summaries: {exact} exact, {refused} nondisclosure refusals")


def folder_name_checks(reference, native, previous):
    files = {LANDOFILE: "services: {web: {type: node:22}}\n"}
    with scenario("denver", files) as (root, app, _, env):
        before = snapshot(root)
        for flags in ("--format=json", "--json=app"):
            args = view("--source=merged", flags)
            label = f"folder-derived app {flags}"
            expected = checked(reference, args, app, env, root, before, label)
            assert expected[0] == 0 and not expected[2], label
            assert json.loads(expected[1])["result"]["app"] == app.name, label
            for binary in (native, previous) if previous else (native,):
                actual = checked(binary, args, app, env, root, before, label, hidden=(str(root), app.name))
                refusal(actual, args, label)
    print("Folder-derived app name: 2 generic nondisclosure refusals per binary")


def main():
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path)
    parser.add_argument("--native", type=Path, default=ROOT / "dist/lando")
    parser.add_argument("--previous", type=Path)
    options = parser.parse_args()
    reference = options.reference.resolve(strict=True)
    native = options.native.resolve(strict=True)
    previous = options.previous.resolve(strict=True) if options.previous else None
    compare(reference, native, previous)
    check_guards(native, previous)
    ordinary_raw(reference, native, previous)
    projection_checks(reference, native, previous)
    summary_checks(reference, native, previous)
    folder_name_checks(reference, native, previous)


if __name__ == "__main__":
    main()
