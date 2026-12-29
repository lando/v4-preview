"""Compile the actual early CLI completion branch in a disposable workspace."""
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from check import (APP, DISC, HERE, VERSION, digest, fixture_record,
                   ordinary_linux, query, seed)


def replace_once(text, before, after):
    if text.count(before) != 1:
        raise ValueError(f"Review trial staging anchor {before!r}")
    return text.replace(before, after)


def stage(work):
    # Stage only committed inputs, even if the checkout has generated files.
    archive = subprocess.check_output(
        ["git", "archive", "HEAD", "native", ".bun-version"], cwd=DISC.parent.parent)
    subprocess.run(["tar", "-x", "-C", work], input=archive, check=True)
    native = work / "native"
    cli = native / "cli"
    discovery = native / "discovery"

    main = cli / "main.blood"
    main.write_text(replace_once(main.read_text(),
        "return discovery.run(args, version())",
        "return provide { discovery.Startup } { discovery.invocation_completion(args, version()) }"))
    manifest = cli / "package.blood"
    text = replace_once(manifest.read_text(), '"lando_raw_document_v1"]',
        '"lando_raw_document_v1", "lando_admit", "lando_source", "lando_directory", "lando_tooling"]')
    manifest.write_text(replace_once(text, '"raw_observation.c"]', '"raw_observation.c", "lookup.c"]'))
    shutil.copy(HERE / "lookup.c", cli)
    shutil.copy(DISC / "installed/handles/pinned.h", cli)

    manifest = discovery / "package.blood"
    manifest.write_text(replace_once(manifest.read_text(), "deps: [",
        'deps: [Dep { name: "support", caps: [] }, '))
    compiler = discovery / "compiler.blood"
    text = replace_once(compiler.read_text(), "priv fn system_plugins(paths: Roots) -> Option<str> {",
        """priv fn system_plugins(paths: Roots) -> Option<str> {
    system_plugins_with_opt_out(paths, .Unconfirmed)
}

priv fn system_plugins_with_opt_out(paths: Roots, opt_out: support.TelemetryOptOut) -> Option<str> {""")
    compiler.write_text(replace_once(text,
        '        if key.starts_with("LANDO_") && !allowed.contains(key) { return .None }',
        '''        if key == "LANDO_CONFIG__TELEMETRY__ENABLED" && opt_out is .Explicit { continue }
        if key.starts_with("LANDO_") && !allowed.contains(key) { return .None }'''))

    reader = (HERE / "read.blood").read_text()
    start = reader.index("// Only root settings")
    end = reader.index('    for key in ["HOME"', start)
    reader = reader[:start] + '''priv fn startup_frame() -> Option<support.EnvironmentNames> needs { Startup } {
    if Startup.admit() != 1 { return .None }
    let bytes = [0u8; 65536]
    let size = Startup.names(mut bytes)
    support.environment_names(bytes, size)
}

priv fn startup_roots(frame: support.EnvironmentNames, opt_out: support.TelemetryOptOut)
    -> Option<Roots> needs { Startup, std.sys.Env } {
    if Startup.admit() != 1 { return .None }
    let keys = support.ordered_environment_names(frame)
''' + reader[end:]
    reader = replace_once(reader, 'seen.contains(key)', 'keys.contains(key)')
    reader = replace_once(reader, '    let .Some(paths) = startup_roots() else { return .None }',
        '''    let .Some(frame) = startup_frame() else { return .None }
    let .Ok(value) = try std.sys.Env.var_strict("LANDO_CONFIG__TELEMETRY__ENABLED") else { return .None }
    let opt_out = support.telemetry_opt_out(frame, value)
    if !(opt_out is .Explicit) { return .None }
    let .Some(paths) = startup_roots(frame, opt_out) else { return .None }''')
    reader = replace_once(reader, 'let .Some(last_paths) = startup_roots()', 'let .Some(last_paths) = startup_roots(frame, opt_out)')
    for value in ('paths', 'last_paths'):
        if reader.count(f'system_plugins({value})') != (2 if value == 'paths' else 1):
            raise ValueError("Review staged reader policy calls")
        reader = reader.replace(f'system_plugins({value})', f'system_plugins_with_opt_out({value}, opt_out)')
    (discovery / "invocation.blood").write_text(reader)
    subprocess.run(["python3", "-B", "configure.py"], cwd=native,
                   env=os.environ | {"LANDO_CORE_VERSION": VERSION}, check=True)
    binary = work / "lando"
    subprocess.run(["blood", "--frozen", "build", "lando.main", "--release", "-o", binary],
                   cwd=native, check=True)
    return binary


def exercise(binary, root):
    app = root / "synthetic app"
    app.mkdir(mode=0o700)
    source = app / ".lando.yml"
    source.write_bytes(APP[".lando.yml"])
    env = {key: str(root / leaf) for key, leaf in [
        ("LANDO_USER_CACHE_ROOT", "cache"), ("LANDO_USER_DATA_ROOT", "data"),
        ("LANDO_USER_CONF_ROOT", "conf"), ("LANDO_SYSTEM_PLUGIN_ROOT", "system")]}
    env["LANDO_CONFIG__TELEMETRY__ENABLED"] = "false"
    cache = Path(env["LANDO_USER_CACHE_ROOT"])
    record = cache / "apps" / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
    base = b"lando-completion 1 none\n"

    def complete(profile, expected, word="lin", cwd=app):
        query(binary, root, cwd, profile, "__internal:complete 1 bash 1 lando " + word,
              base + expected)

    complete(env, b"")
    seed(record, fixture_record(app, env, cache))
    complete(env, b"lint\n")
    complete(dict(env, LANDO_CONFIG__TELEMETRY__ENABLED="0"), b"lint\n")
    nested = app / "nested"
    nested.mkdir()
    complete(env, b"lint\n", cwd=nested)
    complete(dict(env, LANDO_UNKNOWN_OVERRIDE="x"), b"")
    complete(dict(env, LANDO_CONFIG__TELEMETRY__ENABLED="true"), b"")
    complete({k: v for k, v in env.items() if k != "LANDO_CONFIG__TELEMETRY__ENABLED"}, b"")
    complete(dict(env, LANDO_UNKNOWN_OVERRIDE="x"), b"version\tPrint the Lando version.\n", word="ver")
    valid_record = record.read_bytes()
    record.write_bytes(b"{}")
    complete(env, b"")
    record.write_bytes(valid_record)
    source.write_bytes(source.read_bytes() + b"\n# stale\n")
    complete(env, b"")
    print("10 actual CLI completion checks passed with unchanged fixture trees during invocation")


if __name__ == "__main__":
    if not __debug__ or not ordinary_linux():
        raise SystemExit("Requires ordinary Linux and enabled assertions")
    with TemporaryDirectory(prefix="lando-cli-trial-", dir="/tmp") as tmp:
        work = Path(tmp)
        binary = stage(work)
        roots = work / "fixture"
        roots.mkdir(mode=0o700)
        exercise(binary, roots)
