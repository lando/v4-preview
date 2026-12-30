"""Smoke the tracked integrated CLI in a disposable source tree and install."""

import io
import json
import os
import runpy
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from toolchain import HERE, build, check_version, compiler, host, verify

# pkg/yaml and pkg/tar at anomalyco/blood 5e39bf1df33b6f948a10ad29dc8060682bf0233d.
LOCK_SHA256 = "1741d815859e153d3c7a15524347546ef31ab1ef9eec97dbfcd9dc2e7186d948"
FETCH_MEMBERS = (
    (".local/config", "746e44cb06d19e33a51f69231e9a164450787babf0c99d586a87a62eaef5f7fd"),
    ("sdk", "2d852df73f534f709376b5e6996317806746fa99843c92b287f608faba147ebd"),
)
COMPLETION = b"lando-completion 1 none\nstart\tStart the current Lando app.\n"
STAMP = "4.0.0-dev+native"
VERSION_HELP = (
    b"Print the Lando version.\n\nlando version runs meta:version (built-in alias).\n\n"
    b"USAGE\n  lando version\n\nALIASES\n  meta:version\n\n"
    b"Global flags (--format (text, json, yaml), --json [fields], --jq, --renderer, "
    b"--color, --verbose, --log-level, --debug, --trace) work anywhere before `--`.\n"
)


def prepare(root, *, revision=None):
    repo = HERE.parents[1]
    if revision is None:
        revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
    print(f"Integrated CLI source {revision}")
    data = subprocess.check_output(["git", "archive", revision, ".bun-version", "native"], cwd=repo)
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        archive.extractall(root, filter="data")
    # Bound Blood's checkout discovery even if the temp parent belongs to a repo.
    subprocess.run(["git", "init", "--quiet", str(root)], check=True)
    workspace = root / "native"
    subprocess.run(
        [sys.executable, "-I", "-B", "-X", "utf8", "configure.py"], cwd=workspace,
        env={**runtime_env(root), "LANDO_CORE_VERSION": STAMP}, check=True,
    )
    normalize_generated(workspace)
    return workspace


def normalize_generated(workspace):
    # configure.py writes host newlines to generated CLI and staged members.
    files = [workspace / "cli" / f"{name}.blood" for name in ("catalog", "routes", "stamp")]
    for member in ("config", "configcli", "discovery", "app", "provider", "selection", "identity", "doctorread", "templates"):
        files.extend((workspace / ".local" / member).glob("*.blood"))
    files.extend(workspace / ".local/templates" / name for name in ("publish.c", "darwin_preview.h"))
    for generated in files:
        generated.write_bytes(generated.read_bytes().replace(b"\r\n", b"\n"))


def runtime_env(root):
    env = {
        "HOME": str(root), "USERPROFILE": str(root), "NO_COLOR": "1",
        "TEMP": str(root), "TMP": str(root), "TMPDIR": str(root),
        "LANDO_CONFIG__TELEMETRY__ENABLED": "0",
    }
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    return env


def fetch_packages(workspace: Path, cache: Path) -> None:
    """Expose only the two reviewed member manifests and lock to the online resolver."""
    source = workspace.parent / "package fetch"
    source.mkdir()
    (source / "package.lock").write_bytes((workspace / "package.lock").read_bytes())
    verify(source / "package.lock", LOCK_SHA256)
    verify(workspace / "config/package.blood", "2484c385a694b82ab534c31e3704b931111aaef499db98f290f64b6cb37a6e9c")
    verify(workspace / "config/package.lock", "edbb289a17b683818d7d1a02a7dfe43f0d701024471cefd50783e3323d1e668b")
    (source / "workspace.blood").write_bytes(b'Workspace { toolchain: "0.0.26", members: ["config", "sdk"] }\n')
    for member, digest in FETCH_MEMBERS:
        dest = source / Path(member).name / "package.blood"
        dest.parent.mkdir()
        dest.write_bytes((workspace / member / "package.blood").read_bytes())
        verify(dest, digest)
    cache.mkdir()
    target = host()
    exe = compiler(HERE / ".local" / target, target)
    check_version(exe)
    env = {
        **runtime_env(cache), "PATH": os.environ["PATH"], "BLOOD_TOOLCHAIN": "local",
        "BLOOD_PKG_CACHE": str(cache), "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
    }
    if os.name == "nt":
        # Use the Windows trust store without loading system Git configuration.
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="http.sslBackend", GIT_CONFIG_VALUE_0="schannel")
    for key in ("HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "GIT_SSL_CAINFO"):
        if key in os.environ:
            env[key] = os.environ[key]
    # --frozen only validates existing receipts. Populate the empty cache first.
    subprocess.run([exe, "pkg", "fetch"], cwd=source, env=env, check=True, timeout=180)
    verify(source / "package.lock", LOCK_SHA256)
    subprocess.run([exe, "--frozen", "pkg", "fetch", "--offline"], cwd=workspace,
                   env={**env, "BLOOD_OFFLINE": "1"}, check=True, timeout=60)


def smoke(binary, cwd, *, target=None):
    def invoke(*args):
        return subprocess.run(
            [binary, *args], cwd=cwd, env=runtime_env(cwd), stdin=subprocess.DEVNULL,
            capture_output=True, timeout=20,
        )

    for args, expected in [(("--version",), f"{STAMP}\n".encode()), (("version", "--help"), VERSION_HELP)]:
        result = invoke(*args)
        if (result.returncode, result.stdout, result.stderr) != (0, expected, b""):
            raise SystemExit(f"Integrated CLI failed {args}: exit {result.returncode}, unexpected output")
    print("Integrated CLI --version and version --help passed byte-for-byte")

    result = invoke("--help")
    if result.returncode or result.stderr or b"\nCOMMON\n" not in result.stdout:
        raise SystemExit("Integrated root help failed")
    label = (target or host()).replace("windows-", "win32-")
    header_ok = result.stdout.startswith(f"Lando  {STAMP}  {label}\n".encode())
    platform = invoke("version", "--json=platform")
    expected = {"platform": label.split("-")[0]}
    platform_ok = (platform.returncode == 0 and not platform.stderr
                   and json.loads(platform.stdout).get("result") == expected)

    completion = invoke("__internal:complete", "1", "bash", "1", "lando", "star")
    if (completion.returncode, completion.stdout, completion.stderr) != (0, COMPLETION, b""):
        raise SystemExit("Unexpected bash start completion")
    print("Bash start completion matched byte-for-byte")

    if not header_ok or not platform_ok:
        raise SystemExit(f"Integrated CLI platform mismatch on {label}. "
                         f"Root help matched: {header_ok}. Version platform matched: {platform_ok}.")
    print(f"Integrated root help and version platform matched {label}")
    if label.startswith("darwin-"):
        fixture = HERE.parent / "templates/app/test-darwin-preview.py"
        runpy.run_path(str(fixture))["qualify"](binary)


def run(inspect_binary=None):
    with tempfile.TemporaryDirectory(prefix="Lando product ") as tmp:
        root = Path(tmp).resolve()
        workspace = prepare(root / "source")
        cache = root / "verified packages"
        fetch_packages(workspace, cache)
        binary = build(workspace, "lando.main", host(), root / "installed CLI", pkg_cache=cache)
        cwd = root / "empty app"
        cwd.mkdir()
        if inspect_binary is not None:
            inspect_binary(binary)
        smoke(binary, cwd)
