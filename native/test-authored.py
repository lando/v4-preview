"""Exercise authored config views and fail-closed boundaries on disposable apps."""
import argparse
import secrets
import shutil
from contextlib import contextmanager
from pathlib import Path

from acceptance.cases import APP
from fixtures import environment
from smoke import ROOT, run

CANONICAL = APP[".lando.yml"].decode()
VALID = {".lando.yml": CANONICAL, ".lando.local.yml": "name: demo-local\n"}
LAYERS = {".lando.yml": CANONICAL + "x-list: [one, two]\n",
          ".lando.local.yml": "name: demo-local\nservices:\n  web:\n    working_dir: /site\n"}
MARKER = "synthetic-never-print-375"
REFUSALS = {
    "pin": {".lando.yml": CANONICAL + f"x-data:\n  pin: {MARKER}\n"},
    "pwd": {".lando.yml": CANONICAL + f"x-data:\n  pwd: {MARKER}\n"},
    "password": {".lando.yml": CANONICAL + f"x-data:\n  password: {MARKER}\n"},
    "token": {".lando.yml": CANONICAL, ".lando.local.yml": f"x-data:\n  token: {MARKER}\n"},
    "environment": {".lando.yml": CANONICAL.replace("    type:", f"    environment:\n      SAMPLE: {MARKER}\n    type:", 1)},
    "expression": {".lando.yml": "name: ${DYNAMIC_NAME}\n"},
    "layer override": {".lando.yml": CANONICAL, ".lando.local.ts": "throw Error('no')"},
    "typescript": {".lando.ts": f'throw new Error("{MARKER}");\n'},
    "includes": {".lando.yml": CANONICAL + "includes: [./extra.yml]\n", "extra.yml": f"x-note: {MARKER}\n"},
}


def views():
    for source in ("raw", "merged"):
        command = ["app:config", "--source", source]
        for selector in ([], ["--path", "name"], ["get", "x-list[1]"], ["get", "missing"]):
            for fmt in ("text", "json", "yaml"):
                yield [*command, *selector, "--format", fmt]
        yield [*command, "--path", "missing", "-j"]
        yield [*command, "--path", "x-list[0]", "-j"]
        yield [*command, "get", "services.web.working_dir", "-j"]
        yield [*command, "--json"]
        yield [*command, "--json=source,layers" if source == "raw" else "--json=source,landofile"]
        yield [*command, "get", "name", "--json=key,value"]


NUMERIC_PATH = 'services.web.environment["01"]'
NUMERIC = """name: demo
services:
  web:
    type: node:22
    environment:
      "1": one
      "01": padded
"""


def numeric_refusals():
    files = {".lando.yml": NUMERIC}
    command = ["app:config", "--source", "raw", "--format=json"]
    for suffix in ("", "[01]", ".01", '["APP_ENV"]', '["01"].nested', '["01234567890123456"]'):
        yield files, [*command, "--path", "services.web.environment" + suffix]
    yield files, ["app:config", "--path", NUMERIC_PATH, "-j"]
    yield files, [*command, "get", NUMERIC_PATH]
    yield files, [*command, "--path", NUMERIC_PATH, "--trust-project"]
    yield files, [*command, "--path", NUMERIC_PATH, "--json=value"]
    yield files, [*command, "--path", "a." * 64 + MARKER]
    yield {**files, ".lando.local.yml": "name: local\n"}, [*command, "--path", NUMERIC_PATH]
    sequence = NUMERIC.split("    environment:")[0] + f"    environment: [{MARKER}]\n"
    for content in (NUMERIC + f"      password: {MARKER}\n",
                    NUMERIC + f'      "01": {MARKER}\n',
                    NUMERIC.replace("padded", "${" + MARKER + "}"),
                    sequence):
        yield {".lando.yml": content}, [*command, "--path", NUMERIC_PATH]


def schedule(every):
    job = f"    schedule:\n      - name: report\n        every: '{every}'\n        run: test"
    return {".lando.yml": CANONICAL.replace("    type: node:22", f"    type: node:22\n{job}")}


def cases():
    for source in ("raw", "merged"):
        for fmt in ("json", "yaml", "text"):
            yield "quoted numeric key", {".lando.yml": NUMERIC}, [
                "app:config", "--source", source, "--path", NUMERIC_PATH, "--format", fmt
            ], 0
    reordered = {".lando.yml": "tooling:\n  greet: {cmd: echo hello, service: api}\nservices:\n  api: {type: node:22}\nname: sample\n"}
    for fmt in ("text", "json", "yaml"):
        for cfg in (VALID, reordered, {".lando.yml": "name: example\n"}):
            yield "resolved", cfg, ["app:config", "--format", fmt], 0
    for extra in (["--source=resolved"], ["get", "name"], ["--path", "services.web.type"], ["get", "missing"]):
        yield "selector", VALID, ["app:config", *extra, "-j"], 0
    yield "missing", {}, ["app:config", "--format=json"], 1
    yield "malformed", {".lando.yml": "name: [\n"}, ["app:config", "--format=json"], 1
    for args in views():
        yield "view", LAYERS, args, 0
    for fmt in ("text", "json", "yaml"):
        yield "valid", VALID, ["app:config:validate", "--format", fmt], 0
    yield "schedule", schedule("0 6 1 1 5"), ["app:config:validate", "--format=json"], 0
    yield "subcommand", {".lando.yml": CANONICAL}, ["app:config", "validate", "--format=json"], 0
    for label, content in [
        ("syntax", "name: [\n"),
        ("duplicate", "name: demo\nname: two\n"),
        ("schema", "name: demo\nservices:\n  web:\n    type: 17\n"),
    ]:
        yield label, {".lando.yml": content}, ["app:config:validate", "--format=json"], 1


def snapshot(root):
    state = {}
    for path in [root, *root.rglob("*")]:
        info = path.lstat()
        content = path.read_bytes() if not path.is_symlink() and path.is_file() else None
        state[path.relative_to(root)] = (info.st_ino, info.st_mode, info.st_ctime_ns, info.st_mtime_ns, content)
    return state


@contextmanager
def fixture_root():
    # A random alphabetic suffix can accidentally trigger secret-name checks.
    root = Path("/tmp") / f"lando-views-{secrets.randbits(96)}"
    root.mkdir(mode=0o700)
    try:
        yield root
    finally:
        shutil.rmtree(root)


def check(files, args, baseline=None, code=0):
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        for name, content in files.items():
            (app / name).write_text(content)
        before = snapshot(root)
        actual = run(ROOT / "dist/lando", args, app, env)
        if before != snapshot(root):
            return "native process changed the fixture or its isolated roots"
        if MARKER.encode() in actual[1] + actual[2]:
            return "synthetic marker leaked"
        if baseline is None:
            if actual[0] != 2:
                return f"expected refusal exit 2, got {actual[0]}"
            return None
        # Raw layer paths are absolute. Run the reference second in the same
        # directory so it cannot prime the native process with caches or state.
        expected = run(baseline, args, app, env)
        if expected[0] != code:
            return f"reference fixture failed: {expected!r}"
        if actual != expected:
            return f"expected {expected!r}, got {actual!r}"
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, help="compiled reference for exact comparisons")
    options = parser.parse_args()
    failures = []
    refusals = 0
    for label, files in REFUSALS.items():
        for args in (["app:config", "-j"], ["app:config", "--source", "raw", "-j"],
                     ["app:config", "--source", "merged", "-j"], ["app:config:validate", "-j"]):
            refusals += 1
            error = check(files, args)
            if error:
                failures.append(f"{label} {' '.join(args)}: {error}")
    for content in ("name: global\n", "name: Global\n", "name: scratch-app\n",
                    CANONICAL.replace("node:22", "undefined"), CANONICAL.replace("service: web", "service: missing"),
                    CANONICAL + "x-extra: other\n", CANONICAL.replace("postgres", "23")):
        refusals += 1
        error = check({".lando.yml": content}, ["app:config", "-j"])
        if error:
            failures.append(f"unexpected resolved success: {error}")
    for files, args in [({".lando.yml": CANONICAL, ".env": f"X={MARKER}"}, []),
                        (VALID, ["get", "variants"]), (VALID, ["--trust-project"])]:
        refusals += 1
        error = check(files, ["app:config", "-j", *args])
        if error:
            failures.append(f"unsafe resolved context: {error}")
    # The public CLI supports fewer diagnostic renderings than the parser.
    refusals += 1
    error = check(schedule("99 6 1 1 5"), ["app:config:validate", "--format=json"])
    if error:
        failures.append(f"invalid schedule: {error}")
    for files, args in numeric_refusals():
        refusals += 1
        error = check(files, args)
        if error:
            failures.append(f"quoted numeric key refusal: {error}")
    print(f"Authored refusals {refusals - len(failures)}/{refusals}")
    probes = list(cases())
    if options.baseline:
        baseline = options.baseline.resolve(strict=True)
        passed = 0
        for label, files, args, code in probes:
            error = check(files, args, baseline, code)
            if error:
                failures.append(f"{label} {' '.join(args)}: {error}")
            else:
                passed += 1
        print(f"Authored reference comparisons {passed}/{len(probes)}")
    else:
        print(f"Skipped {len(probes)} reference comparisons (no --baseline)")
    if failures:
        raise SystemExit("\n".join(failures))


if __name__ == "__main__":
    main()
