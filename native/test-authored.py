"""Exercise authored config views and fail-closed boundaries on disposable apps."""
import argparse
import json
import secrets
import shutil
import stat
import subprocess
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from acceptance.cases import APP
from fixtures import environment
from smoke import ROOT, run

CANONICAL = APP[".lando.yml"].decode()
VALID = {".lando.yml": CANONICAL, ".lando.local.yml": "name: demo-local\n"}
LAYERS = {".lando.yml": CANONICAL + "x-list: [one, two]\n",
          ".lando.local.yml": "name: demo-local\nservices:\n  web:\n    working_dir: /site\n"}
MARKER = "synthetic-never-print-375"
AUTHORING = {
    "pin": {".lando.yml": CANONICAL + f"x-data:\n  pin: {MARKER}\n  pinned: keep-pinned\n"},
    "pwd": {".lando.yml": CANONICAL + f"x-data:\n  pwd: {MARKER}\n  pwdless: keep-pwdless\n"},
    "password": {".lando.yml": CANONICAL + f"x-data:\n  password: {MARKER}\n"},
    "token": {".lando.yml": CANONICAL, ".lando.local.yml": f"x-data:\n  token: {MARKER}\n"},
    "environment": {".lando.yml": CANONICAL.replace("    type:", f"    environment:\n      SAMPLE_PASSWORD: {MARKER}\n    type:", 1)},
    "expression": {".lando.yml": "name: ${DYNAMIC_NAME}\n"},
    "layer override": {".lando.yml": CANONICAL, ".lando.local.ts": "throw Error('no')"},
    "typescript": {".lando.ts": f'throw new Error("{MARKER}");\n'},
    "includes": {".lando.yml": CANONICAL + "includes: [./extra.yml]\n", "extra.yml": f"x-data:\n  password: {MARKER}\n"},
}
ANSWERS = ROOT / "acceptance/oracle/authored.json"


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
    yield {".lando.yml": NUMERIC + f"      password: {MARKER}\n"}, [*command, "--path", "a." * 64 + "missing-leaf"]
    yield {**files, ".lando.local.yml": "name: local\n"}, [*command, "--path", NUMERIC_PATH]
    sequence = NUMERIC.split("    environment:")[0] + f"    environment: [{MARKER}]\n"
    for content in (NUMERIC + f"      password: {MARKER}\n",
                    NUMERIC + f'      "01": {MARKER}\n',
                    NUMERIC.replace("padded", "${DYNAMIC_NAME}") + f"      password: {MARKER}\n",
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
    root = Path("/tmp/opencode") / f"lando-views-{secrets.randbits(96)}"
    root.mkdir(mode=0o700)
    try:
        yield root
    finally:
        shutil.rmtree(root)


def observe(files, args, binary, *, capture=False):
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        for name, content in files.items():
            (app / name).write_text(content)
        before = snapshot(root)
        if capture:
            result = subprocess.run(["unshare", "-cn", binary, *args], cwd=app, env=env,
                                    capture_output=True, timeout=20, stdin=subprocess.DEVNULL)
            code, out, err = result.returncode, result.stdout, result.stderr
        else:
            code, out, err = run(binary, args, app, env)
        after = snapshot(root)
        for path, prior in before.items():
            current = after.get(path)
            if current is None or (prior != current and not (stat.S_ISDIR(prior[1]) and prior[:2] == current[:2])):
                raise AssertionError(f"fixture changed: {path}")
        additions = [[str(path), stat.S_IMODE(row[1]), None if row[4] is None else row[4].hex()]
                     for path, row in sorted(after.items()) if path not in before]
        return {"code": code, "out": out.decode().replace(str(root), "<ROOT>"),
                "err": err.decode().replace(str(root), "<ROOT>"), "files": additions}


def acceptance_cases():
    for label, files in AUTHORING.items():
        for args in (["app:config", "-j"], ["app:config", "--source", "raw", "-j"],
                     ["app:config", "--source", "merged", "-j"], ["app:config:validate", "-j"]):
            yield label, files, args
    for index, content in enumerate(("name: global\n", "name: Global\n", "name: scratch-app\n",
                    CANONICAL.replace("node:22", "undefined"), CANONICAL.replace("service: web", "service: missing"),
                    CANONICAL + "x-extra: other\n", CANONICAL.replace("postgres", "23"))):
        yield f"document {index}", {".lando.yml": content}, ["app:config", "-j"]
    for index, (files, args) in enumerate([({".lando.yml": CANONICAL, ".env": f"X={MARKER}"}, []),
                        (VALID, ["get", "variants"]), (VALID, ["--trust-project"])]):
        yield f"invocation {index}", files, ["app:config", "-j", *args]
    yield "invalid schedule", schedule("99 6 1 1 5"), ["app:config:validate", "--format=json"]
    for label, value in (("invalid range", '"banana"'), ("empty range", '""'), ("unquoted range", "4")):
        for fmt in ("json", "text"):
            yield label, {".lando.yml": f"name: demo\nlando: {value}\n"}, ["app:config:validate", "--format", fmt]
    for index, (files, args) in enumerate(numeric_refusals()):
        yield f"numeric selector {index}", files, args
    for label, files, args, _ in cases():
        yield label, files, args
    yield "missing set value", VALID, ["app:config", "set", "name", "--local", "--format=json"]
    yield "missing unset key", VALID, ["app:config:unset", "--format=json"]
    yield "missing editor", VALID, ["app:config:edit", "--format=json"]
    yield "trust outside a project", {}, ["app:trust"]
    yield from explain_cases()


def explain_cases():
    rows = json.loads((ROOT / "recipe_init_manifest.json").read_text())
    source = next(row["source"] for row in rows if row["id"] == "astro")
    base = source.replace("name: lando-native-name-marker", "name: astro-explain").replace(
        "  options: {}", '  options:\n    node: "lts"\n    database: "none"'
    )
    renamed = base.replace('    database: "none"', '    database: "none"\n  services:\n    web: frontend')
    renamed = renamed.replace("\n  web:", "\n  frontend:").replace("services.web.hostname", "services.frontend.hostname")
    for label, text in (
        ("recipe-managed", base.replace("{{ recipe.node }}", "{{recipe.node}}")),
        ("recipe-takeover", base.replace("node:{{ recipe.node }}", "node:lts")),
        ("recipe-service-rename", renamed),
        ("recipe-includes-blocked", base + "includes: [unreadable.yml]\n"),
        ("recipe-identity-mismatch", base.replace("sha256:b296", "sha256:b297")),
        ("recipe-programmatic", None),
    ):
        files = {".lando.yml": text} if text is not None else {".lando.ts": f"throw Error({MARKER!r})"}
        for fmt in ("json", "text"):
            yield label, files, ["app:config:explain", "--format", fmt]


def expected_view(label, row):
    if label not in ("pin", "pwd"):
        return row
    key = f'"{label}":"{MARKER}"'
    return row | {"out": row["out"].replace(key, f'"{label}":"[redacted]"')}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, help="compare with a live reference instead of stored answers")
    parser.add_argument("--record", type=Path, help="refresh stored answers from this compiled reference")
    options = parser.parse_args()
    probes = list(acceptance_cases())
    if options.record or options.baseline:
        binary = (options.record or options.baseline).resolve(strict=True)
        def record(probe):
            label, files, args = probe
            return {"label": label, "args": args, **observe(files, args, binary, capture=True)}

        with ThreadPoolExecutor(6) as pool:
            answers = list(pool.map(record, probes))
        if options.record:
            ANSWERS.write_text(json.dumps(answers, indent=2, ensure_ascii=False) + "\n")
            return
        reference = answers
    else:
        reference = json.loads(ANSWERS.read_text())
    failures = []
    for (label, files, args), answer in zip(probes, reference, strict=True):
        if answer["label"] != label or answer["args"] != args:
            raise AssertionError(f"stored answer is for a different probe: {label} {args}")
        native = observe(files, args, ROOT / "dist/lando")
        target = expected_view(label, {name: answer[name] for name in native})
        if MARKER in native["out"] + native["err"]:
            failures.append(f"{label} {args}: synthetic marker leaked")
        elif native != target:
            failures.append(f"{label} {args}: expected {target!r}; got {native!r}")
    print(f"Authored reference comparisons {len(probes) - len(failures)}/{len(probes)}")
    if failures:
        raise SystemExit("\n".join(failures))


if __name__ == "__main__":
    main()
