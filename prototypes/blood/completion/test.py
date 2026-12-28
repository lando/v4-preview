"""Exercise real argv and pipe bytes in an isolated home. See README for prerequisites."""

import argparse
import json
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile


VERSION = "4.0.0-dev+c16b33879"


def setup(root):
    home, app, outside = root / "home", root / "tab demo", root / "outside"
    for directory in (home, app, outside):
        directory.mkdir()
    (root / ".lando.stop").touch()
    (app / ".lando.yml").write_text("""name: tab-demo
services:
  web:
    type: node:22
  cache:
    type: redis:7
tooling:
  lint:
    description: Run lint
    service: web
    cmd: echo lint
""")
    env = {
        "HOME": str(home),
        "PATH": os.environ["PATH"],
        "LANDO_USER_CONF_ROOT": str(home / "conf"),
        "LANDO_USER_CACHE_ROOT": str(home / "cache"),
        "LANDO_USER_DATA_ROOT": str(home / "data"),
        "LANDO_SYSTEM_PLUGIN_ROOT": str(home / "plugins"),
        "BLOOD_COMPLETION_INDEX": str(root / "index"),
    }
    return env, app, outside


def prepare(command, cwd, env):
    result = subprocess.run(command, cwd=cwd, env=env, capture_output=True, timeout=60)
    if result.returncode:
        raise RuntimeError((command, result.stdout, result.stderr))
    return result.stdout.decode().strip()


def refresh(reference, app, env):
    prepare([reference, "app:cache:refresh", "--format=json"], app, env)
    project = Path(__file__).resolve().with_name("project.ts")
    define = f'__LANDO_CORE_VERSION__="{VERSION}"'
    env["BLOOD_COMPLETION_SHA256"] = prepare(["bun", "--define", define, project, app], project.parents[3], env)


def snapshot(root):
    return {p: (p.stat().st_mtime_ns, p.stat().st_size) for p in root.rglob("*")}


def exercise(root, native, reference):
    env, app, outside = setup(root)
    count = comparisons = 0

    def check(cwd, argv, stdout="", error="", native_only=False):
        nonlocal count, comparisons
        compare = reference is not None and not native_only
        binaries = (native, reference) if compare else (native,)
        expected = (int(bool(error)), stdout.encode(), error.encode())
        for binary in binaries:
            before = snapshot(root)
            result = subprocess.run([binary, *argv], cwd=cwd, env=env, capture_output=True, timeout=10)
            actual = (result.returncode, result.stdout, result.stderr)
            if actual != expected:
                raise AssertionError((binary, cwd, argv, expected, actual))
            if binary == native and snapshot(root) != before:
                raise AssertionError(f"Native invocation modified fixture tree: {argv}")
        count += 1
        comparisons += int(compare)

    def tab(cwd, *words, rows="", fallback="none", shell="bash", after=(), native_only=False):
        argv = ["__internal:complete", "1", shell, str(len(words)), "lando", *words, *after]
        check(cwd, argv, f"lando-completion 1 {fallback}\n{rows}", native_only=native_only)

    check(outside, ["--version"], VERSION + "\n")
    check(outside, ["__internal:complete", "2"], error="Unsupported completion protocol version; expected 1.\n")
    check(outside, ["__internal:complete", "1", "pwsh"],
          error="Unsupported completion shell; expected one of: bash, zsh, fish, powershell.\n")
    for index in ("", "0", "01", "2", "+1", "1000000"):
        check(outside, ["__internal:complete", "1", "bash", index, "lando"],
              error="The completion word index must name a word after the program or the next one.\n")

    for shell in ("bash", "fish", "zsh", "powershell"):
        tab(outside, "hel", rows="help\tShow help for Lando or a command.\n", shell=shell)
    tab(outside, "--format=", rows="--format=text\n--format=json\n--format=table\n--format=yaml\n--format=ndjson\n")
    tab(outside, "--renderer=p", rows="--renderer=plain\tOne line per event.\n")
    tab(outside, "star", rows="start\tStart the current Lando app.\n", after=("--version",))
    tab(app, "app:sta", rows="app:start\tStart the current Lando app.\n")
    tab(outside, "unknownXYZ", "")
    check(app, ["__internal:complete", "1", "bash", "2", "lando", "unknownXYZ"],
          "lando-completion 1 files\n")
    nested = app / "nested"
    nested.mkdir()
    tab(nested, "unknownXYZ", "", fallback="files")
    (nested / ".lando.stop").touch()
    tab(nested, "unknownXYZ", "")
    for layer in ("", ".base", ".dist", ".upstream", ".local", ".user"):
        for extension in ("yml", "ts"):
            marker = nested / f".lando{layer}.{extension}"
            marker.write_text("name: nested\n" if extension == "yml" else 'throw Error("never load")')
            tab(nested, "unknownXYZ", "", fallback="files")
            marker.unlink()

    data = Path(env["LANDO_USER_DATA_ROOT"])
    for directory in (data / "global", data / "scratch" / "demo"):
        directory.mkdir(parents=True)
        (directory / ".lando.yml").write_text("name: excluded\n")
        tab(directory, "unknownXYZ", "")
    deep = app.joinpath(*(["d"] * 64))
    (deep / "d").mkdir(parents=True)
    tab(deep, "unknownXYZ", "", fallback="files")
    tab(deep / "d", "unknownXYZ", "")

    listing = "list\tList Lando apps applied across discovered providers on this host.\n"
    tab(app, "li", rows=listing)
    tab(app, "exec", "", fallback="files")
    tab(app, "logs", "--service", "")
    if reference:
        refresh(reference, app, env)
        # An additional layer invalidates the previously projected canonical file.
        layer = app / ".lando.local.yml"
        layer.write_text("name: layered\n")
        tab(app, "li", rows=listing)
        layer.unlink()
        sidecar = Path(env["BLOOD_COMPLETION_INDEX"])
        original = sidecar.read_bytes()
        sidecar.unlink()
        tab(app, "li", rows=listing, native_only=True)
        forged = json.loads(original)
        forged["services"] = ["web\ninjected"]
        sidecar.write_text(json.dumps(forged))
        tab(app, "exec", "", fallback="files", native_only=True)
        digest = env["BLOOD_COMPLETION_SHA256"]
        env["BLOOD_COMPLETION_SHA256"] = hashlib.sha256(sidecar.read_bytes()).hexdigest()
        tab(app, "exec", "", fallback="files", native_only=True)
        env["BLOOD_COMPLETION_SHA256"] = digest
        sidecar.write_bytes(original)
        tab(app, "li", rows="lint\tRun lint\n" + listing)
        tab(deep, "app:lin", rows="app:lint\tRun lint\n")
        tab(app, "exec", "", fallback="files", rows="cache\nweb\n")
        tab(app, "logs", "--service", "", rows="cache\nweb\n")
        tab(app, "logs", "-s", "w", rows="web\n")
        tab(app, "ssh", "--service=w", rows="--service=web\n")
        tab(app, "unknownXYZ", "")
        tab(app, "app:config", "get", "services.", rows="services.cache.\nservices.web.\n")
        tab(app, "exec", "web", "--", "", fallback="files")
        tab(app, "exec", "web", "", fallback="files")
        tab(app, "start", "--format=", rows="--format=text\n--format=json\n--format=yaml\n--format=ndjson\n")
        # Drive the actual Bash adapter with the native binary ahead of Lando.
        (root / "lando").symlink_to(native)
        script = prepare([reference, "completion", "bash"], outside, env)
        probe = """
COMP_LINE='lando li'
COMP_POINT=8
COMP_CWORD=1
COMP_WORDS=(lando li)
__lando_complete
printf '%s ' "${COMPREPLY[@]}"
"""
        reply = prepare(["bash", "--noprofile", "--norc", "-c", script + probe], app,
                        dict(env, PATH=str(root) + ":" + env["PATH"]))
        if reply != "lint list":
            raise AssertionError(reply)
        tab(outside, "li", rows=listing)
        # Losing or corrupting the real cache must make the projection unusable.
        cache = Path(env["LANDO_USER_CACHE_ROOT"])
        index, = cache.glob("apps/tooling-*/commands.bin")
        saved, info = index.read_bytes(), index.stat()
        index.unlink()
        tab(app, "li", rows=listing)
        index.write_bytes(b"X" + saved[1:])
        os.utime(index, ns=(info.st_atime_ns, info.st_mtime_ns))
        tab(app, "li", rows=listing)
        index.write_bytes(saved)
        os.utime(index, ns=(info.st_atime_ns, info.st_mtime_ns))
        tab(app, "li", rows="lint\tRun lint\n" + listing)
        # Identical size and mtime must not mask changed Landofile content.
        source = app / ".lando.yml"
        stat = source.stat()
        source.write_bytes(source.read_bytes().replace(b"lint", b"tidy"))
        os.utime(source, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        tab(app, "li", rows=listing)
        tab(app, "exec", "", fallback="files")
        tab(app, "unknownXYZ", "", fallback="files")
    scope = f"{comparisons} compared to compiled Lando" if reference else "fresh index checks skipped"
    print(f"Passed {count} cases ({scope})")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("native", type=Path)
    parser.add_argument("reference", type=Path, nargs="?")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        exercise(Path(directory), args.native.resolve(), args.reference and args.reference.resolve())
