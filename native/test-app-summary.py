"""Compare read-only text summaries on synthetic projects with the compiled reference."""
import argparse
from pathlib import Path
import runpy

from fixtures import environment
from smoke import ROOT, run

fixtures = runpy.run_path(str(ROOT / "test-authored.py"))
snapshot = fixtures["snapshot"]
CANON = ".lando.yml"
BASE = ".lando.base.yml"
LOCAL = ".lando.local.yml"
APP = "name: sample\n"
SUMMARY = ["app:config", "--summary"]
STAGES = ("raw", "merged", "resolved")


def services(*names):
    return "services:\n" + "".join(f"  {name}: {{type: node:22}}\n" for name in names)


def projects():
    for names in ((), ("web",), ("api", "db", "worker"), ("z", "a", "cache", "db", "queue"),
                  ("a" * 30, "b" * 16, "c"), ("a" * 30, "b" * 17, "c"),
                  tuple(f"web{i}" for i in range(16))):
        yield {CANON: APP + (services(*names) if names else "")}
    yield {CANON: APP + services("site") + "primary: site\n", "notes.txt": "unrelated"}
    yield {BASE: "name: prior\nservices: {db: {type: postgres}}\n",
           CANON: APP + services("api", "db") + "primary: api\n"}
    yield {BASE: APP + services("site"), CANON: services("api"), LOCAL: "name: local\n"}
    yield {".lando." + stage + ".yml": services("srv" + stage) for stage in
           ("base", "dist", "upstream", "local", "user")} | {CANON: APP + services("web")}


def positives():
    for files in projects():
        for stage in STAGES:
            yield files, [*SUMMARY, "--source", stage]
        yield files, SUMMARY
    for extra in ("runtime: wrong", "recipe: lamp", "recipe: {id: wordpress}", "recipe: {id: drupal}"):
        for stage in ("raw", "merged"):
            yield {CANON: APP + extra + "\n" + services("web")}, ["app:config", "--source=" + stage, "--summary"]


def refusals():
    for body in ("services: {db: {type: unknown}}", "services: {web: {environment: {TOKEN: OpaqueCanary}}}",
                 "services: {api: {type: node:22, image: OpaqueCanary}}", "tooling: {test: OpaqueCanary}",
                 "recipe: {id: lamp, options: {value: OpaqueCanary}}", "includes: [OpaqueCanary]",
                 "secrets: {db: OpaqueCanary}", "x-note: OpaqueCanary", 'primary: "{{ app.name }}"',
                 "services: {api-token: {type: postgres}}", "services: []", "services: {}",
                 services(*(f"api{i}" for i in range(17))), "#" + "a" * 16384):
        for stage in STAGES:
            yield {CANON: APP + body + "\n"}, [*SUMMARY, "--source", stage]
    yield {CANON: APP + "name: OpaqueCanary\n"}, SUMMARY
    yield {CANON: APP + "primary: missing\n"}, [*SUMMARY, "--source=merged"]
    yield {CANON: services("web")}, [*SUMMARY, "--source=merged"]
    for extra in ("runtime: wrong", "recipe: {id: lamp}", "primary: missing"):
        yield {CANON: APP + services("api") + extra + "\n"}, SUMMARY
    for other in (".env", ".lando.ts", ".lando.extra.yml", ".lando.local.ts", BASE, LOCAL):
        yield {CANON: APP, other: "x-note: OpaqueCanary\n"}, [*SUMMARY, "--source", "merged"]
    for flags in (["--summary"], ["--trace"], ["--debug"], ["--verbose"], ["--log-level=warn"],
                  ["--path", "name"], ["get", "name"], ["--trust-project"],
                  ["--format=json"], ["--format=yaml"], ["--source", "unknown"]):
        yield {CANON: APP}, [*SUMMARY, *flags]


def exercise(files, argv, reference=None):
    with fixtures["fixture_root"]() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        for name, content in files.items():
            (app / name).write_text(content)
        before = snapshot(root)
        actual = run(ROOT / "dist/lando", argv, app, env)
        assert before == snapshot(root)
        if reference:
            expected = run(reference, argv, app, env)
            assert before == snapshot(root)
            assert expected[0] == 0 and actual == expected, (argv, actual, expected)
        else:
            code, out, err = actual
            assert code == 2 and b"OpaqueCanary" not in out + err, (argv, code)
            if argv[-1] != "--format=json":
                assert not out and err == b"This operation is unavailable in the native preview. This build cannot do this. Change or remove the options you passed, or use another command.\n"
            else:
                assert not err and b"NativeUnsupportedError" in out and b'"result"' not in out


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True, type=Path)
    baseline = parser.parse_args().baseline.resolve(strict=True)
    for count, case in enumerate(refusals(), 1):
        exercise(*case)
    print(f"{count} summary refusals")
    for count, case in enumerate(positives(), 1):
        exercise(*case, baseline)
    print(f"{count} exact summary comparisons")
