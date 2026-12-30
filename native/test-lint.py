"""Exercise redirected JSON lint against isolated, declarative apps."""
import argparse
import json
import runpy
import stat
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

views = runpy.run_path(str(Path(__file__).with_name("test-authored.py")))
fixture_root = views["fixture_root"]
snapshot = views["snapshot"]
MARKER = views["MARKER"]
APP = "name: lint-sample\n"
WEB = APP + "primary: web\nservices:\n  web:\n    type: node:22\n"
CLI = ["app:config:lint", "--format=json"]
EXAMPLES = [
    APP,
    "name: project-map-key\n",
    APP + "services:\n  db: {type: postgres}\n  ui: {type: adminer}\n",
    WEB + "    logging: {driver: passthrough}\n",
    WEB + "    routes: [{hostname: app.lint-sample.lndo.site, scheme: both}]\n",
    WEB + '    environment: {APP_ENV: dev, "0": zero-key}\ntooling:\n  test: {service: web, cmds: [echo hello, echo world]}\n',
    WEB + "    packageCache: True\n",
]
REFUSED = [
    {".lando.yml": APP + "services:\n  ui: {type: adminer}\n"},
    {".lando.yml": APP + "services:\n  ui: {type: adminer}\n  a: {type: postgres}\n  b: {type: postgres}\n"},
    {".lando.yml": WEB + "    environment: {TOKEN: synthetic-never-print-375}\n"},
    {".lando.yml": WEB, ".lando.local.yml": APP},
    {".lando.yml": WEB, ".lando.ts": "throw new Error('never')"},
    {".lando.yml": WEB, ".env": "TOKEN=synthetic-never-print-375"},
    {".lando.yml": WEB + "tooling:\n  start: {service: web, cmd: echo shadowed}\n"},
    {".lando.yml": WEB + "tooling:\n  other: {service: nowhere, cmd: echo wrong}\n"},
    {".lando.yml": WEB.replace("node:22", "unknown")},
    {".lando.yml": APP + "primary: absent\n"},
    {".lando.yml": "name: sample-api-key\n"},
    {".lando.yml": "name: sample-key-other\n"},
    {".lando.yml": "name: global\n"},
    {".lando.yml": APP + "includes: [./external.yml]\n"},
    {".lando.yml": APP + "lando: '>=4'\n"},
    {".lando.yml": APP + "recipe: foo\n"},
    {".lando.yml": "name: [\n"},
]


# These settings made the old adapter return valid while the compiled
# reference rejected the installation before evaluating the app.
INVALID_POLICY = {
    "LANDO_CONFIG__DISABLE_PLUGINS": "false",
    "LANDO_CONFIG__COMMAND_ALIASES__CUSTOM": "false",
    "LANDO_CONFIG__COMMAND_ALIASES__EXCLUDES": "17",
    "LANDO_ROUTER_HTTP_PORT": "invalid",
    "LANDO_SERVICE_DEFAULTS_ENVIRONMENT": "false",
    "LANDO_CONFIG__default_provider": "17",
    "LANDO_CONFIG__service_defaults__env_file": "false",
    "LANDO_CONFIG__SYSTEM_PLUGIN_ROOT": "other",
}

def lint_changed_only_lock(
    root: Path, app: Path, data_root: str, before: dict[Path, tuple[int, int, int, int, bytes | None]],
) -> bool:
    after = snapshot(root)
    data = (app / data_root).relative_to(root)
    sentinel = data / "in-use.lck"
    expected_dirs = {path for path in sentinel.parents if path not in before}
    if after.keys() - before.keys() != expected_dirs | {sentinel}:
        return False
    if after[sentinel][1] != stat.S_IFREG | 0o600 or after[sentinel][4] != b"":
        return False
    if any(after[path][1] != stat.S_IFDIR | 0o755 for path in expected_dirs):
        return False
    changed_parents = {path.parent for path in expected_dirs | {sentinel}}
    return all(path in after and (prior == after[path] or
               path in changed_parents and stat.S_ISDIR(prior[1]) and prior[:2] == after[path][:2])
               for path, prior in before.items())


def check(files: dict[str, str], baseline: Path | None = None, code: int = 0) -> str | None:
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        for name, content in files.items():
            (app / name).write_text(content)
        before = snapshot(root)
        actual = run(ROOT / "dist/lando", CLI, app, env)
        if not lint_changed_only_lock(root, app, env["LANDO_USER_DATA_ROOT"], before):
            return "native process changed the fixture or its isolated roots"
        if MARKER.encode() in actual[1] + actual[2]:
            return "synthetic marker leaked"
        if baseline is None:
            return None if actual[0] == 2 else f"expected refusal exit 2, got {actual[0]}"
        expected = run(baseline, CLI, app, env)
        if expected[0] != code:
            return f"reference fixture failed: {expected!r}"
        if actual != expected:
            return f"expected {expected!r}, got {actual!r}"
    return None


def shell_checks(reference):
    names = {"TERM": "xterm", "USER": "synthetic-user", "PWD": "/wrong/synthetic"}
    roots = ("LANDO_USER_CONF_ROOT", "LANDO_USER_CACHE_ROOT")
    profiles = [({"TERM": "xterm"}, ()), ({"TERM": "dumb"}, ()),
                ({"PWD": names["PWD"], "USER": names["USER"]}, ()),
                ({"SHELL": "/bin/zsh", "SSH_AUTH_SOCK": "/tmp/agent", "COLORTERM": "truecolor"}, ()),
                ({}, roots[:1]), ({}, roots[1:]), (names, roots)]
    for overrides, empty in profiles:
        with fixture_root() as root:
            env = environment(str(root)) | overrides
            for key in empty:
                Path(env[key]).mkdir()
            app = root / "app"
            app.mkdir()
            (app / ".lando.yml").write_text(WEB)
            before = snapshot(root)
            result = run(ROOT / "dist/lando", CLI, app, env)
            if result[0] or result[2] or not json.loads(result[1])["result"]["valid"] or not (
                lint_changed_only_lock(root, app, env["LANDO_USER_DATA_ROOT"], before)
            ):
                raise SystemExit(f"Expected read-only lint success for {overrides}, {empty}")
            if reference and result != run(reference, CLI, app, env):
                raise SystemExit(f"Reference mismatch for {overrides}, {empty}")

    for key in roots:
        for mode in ("hidden", "symlink", "file", "override"):
            with fixture_root() as root:
                env = environment(str(root)) | names
                app = root / "app"
                app.mkdir()
                (app / ".lando.yml").write_text(WEB)
                path = Path(env[key])
                if mode == "symlink":
                    path.symlink_to(root / "home", target_is_directory=True)
                elif mode == "file":
                    path.touch()
                else:
                    path.mkdir()
                    if mode == "hidden":
                        (path / ".hidden").touch()
                    else:
                        env["LANDO_CONFIG__DISABLE_PLUGINS"] = '["@lando/service-lando"]'
                if mode == "override" or mode == "file" and key == "LANDO_USER_CONF_ROOT":
                    refuse_host(app, env, key + mode)
                    continue
                before = snapshot(root)
                result = run(ROOT / "dist/lando", CLI, app, env)
                if result[0] or result[2] or not json.loads(result[1])["result"]["valid"] or not (
                    lint_changed_only_lock(root, app, env["LANDO_USER_DATA_ROOT"], before)
                ):
                    raise SystemExit(f"Expected read-only lint success for {key}{mode}")
    print(f"Lint shell contexts {len(profiles)} passed, 8 controlled")


def expect_lint_success(app, env, label):
    code, out, err = run(ROOT / "dist/lando", CLI, app, env)
    if code != 0 or err or not json.loads(out)["result"]["valid"]:
        raise SystemExit(f"Expected read-only lint success for {label}")


def host_checks(reference):
    # Values and names are synthetic. Do not copy the test runner's environment.
    # Unknown names and ordinary shell variables are ignored by the real overlay.
    accepted = {
        "LANDO_TLS_CA_CERTS": "invalid", "HTTP_PROXY": "http://proxy.invalid",
        "https_proxy": "http://proxy.invalid", "NO_PROXY": "*", "UNRECOGNIZED": "unknown",
        "LANDO_CONFIG__PLUGINS": "false", "LANDO_CONFIG__FEATURES": "17",
        "LANDO_CONFIG__future__option": "synthetic-never-print-375",
        "LANDO_CONFIG__TELEMETRY__ENABLED": "1", "LANDO_USER_CONF_ROOT": "",
        "LANDO_USER_CACHE_ROOT": "../bad", "LANDO_USER_DATA_ROOT": "missing/leaf",
        "BAD\nNAME": "invalid", "Z" * 65536: "oversized",
    }
    refused = dict(INVALID_POLICY)
    for name, value in [*INVALID_POLICY.items(), *accepted.items()]:
        with fixture_root() as root:
            env = environment(str(root))
            (root / ".lando.stop").touch()
            app = root / "app"
            app.mkdir()
            (app / ".lando.yml").write_text(WEB)
            env[name] = str(root / "other") if value == "other" else value
            before = snapshot(root)
            if name == "LANDO_TLS_CA_CERTS":
                refuse_host(app, env, name[:60])
            elif name in refused:
                refuse_host(app, env, name[:60])
            else:
                expect_lint_success(app, env, name[:60])
            unchanged = before == snapshot(root) if name == "LANDO_CONFIG__SYSTEM_PLUGIN_ROOT" else (
                lint_changed_only_lock(root, app, env["LANDO_USER_DATA_ROOT"], before)
            )
            if not unchanged:
                raise SystemExit("host handling changed the fixture")
            if reference and name in INVALID_POLICY:
                code, out, err = run(reference, CLI, app, env)
                response = json.loads(out)
                if code != 1 or err:
                    raise SystemExit(f"reference no longer rejects {name}")
                if value == INVALID_POLICY[name]:
                    if response["error"]["_tag"] != "ConfigError":
                        raise SystemExit(f"expected config error for {name}")

    root_cases = ("missing", "missing-parent", "symlink", "aliased-parent", "file", "directory",
                  "noncanonical", "invalid-utf8")
    for mode in root_cases:
        with fixture_root() as root:
            env = environment(str(root))
            app = root / "app"
            app.mkdir()
            (app / ".lando.yml").write_text(WEB)
            key = "LANDO_SYSTEM_PLUGIN_ROOT"
            outside = Path(env[key])
            if mode == "missing":
                del env[key]
            elif mode == "missing-parent":
                env[key] = str(outside / "plugins")
            elif mode == "symlink":
                outside.symlink_to(root / "absent")
            elif mode == "aliased-parent":
                outside.symlink_to(root / "home", target_is_directory=True)
                env[key] = str(outside / "absent")
            elif mode == "file":
                outside.touch()
            elif mode == "directory":
                outside.mkdir()
            elif mode == "noncanonical":
                env[key] = str(root / "absent/../system")
            else:
                env[key] = str(outside) + "\udcff"
            expect_lint_success(app, env, mode)
    print(f"Lint host controls {len(INVALID_POLICY)} rejected policies, {len(accepted)} accepted overrides, {len(root_cases)} root shapes")


def refuse_host(app, env, label):
    code, out, err = run(ROOT / "dist/lando", CLI, app, env)
    if code != 2 or err or b"synthetic-never-print-375" in out:
        raise SystemExit(f"Expected a safe refusal for {label}")
    result = json.loads(out)
    if result.get("ok") is not False or result["error"]["_tag"] != "NativeUnsupportedError":
        raise SystemExit(f"Unexpected result for {label}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path)
    options = parser.parse_args()
    shell_checks(options.baseline.resolve(strict=True) if options.baseline else None)
    host_checks(options.baseline.resolve(strict=True) if options.baseline else None)
    for index, files in enumerate(REFUSED):
        error = check(files)
        if error:
            raise SystemExit(f"lint refusal {index}: {error}")
    print(f"Lint refusals {len(REFUSED)}/{len(REFUSED)}")
    if options.baseline:
        reference = options.baseline.resolve(strict=True)
        for index, content in enumerate(EXAMPLES):
            code = int("packageCache: True" in content)
            error = check({".lando.yml": content}, reference, code)
            if error:
                raise SystemExit(f"lint comparison {index}: {error}")
        print(f"Lint reference comparisons {len(EXAMPLES)}/{len(EXAMPLES)}")
    else:
        print(f"Skipped {len(EXAMPLES)} lint comparisons (no --baseline)")


if __name__ == "__main__":
    main()
