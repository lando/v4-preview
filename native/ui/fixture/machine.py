"""Run the compiled probe in a clean environment. Compare SDK bytes when requested."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

binary = sys.argv[1]
result = subprocess.run([binary, "machine"], capture_output=True, check=True, env={}, timeout=5)
assert not result.stderr and b"private-fixture" not in result.stdout
lines = result.stdout.splitlines(keepends=True)
assert len(lines) == 30
report = json.loads(lines[-1])
assert report == {
    "_tag": "message.error", "code": "StartError", "commandId": "app:start",
    "body": "Failed.\nMissing.", "remediation": "Retry.", "logsDir": "/cache/logs",
    "cacheDir": "/cache/", "cause": "IOError", "path": "/inner",
    "timestamp": "2025-01-03T14:28:57.508Z",
}, report
for i in range(0, 18, 3):
    model = json.loads(lines[i])
    assert json.loads(lines[i + 1]) == {"_tag": "result", "envelope": model}
    assert json.loads(lines[i + 2]).startswith("apiVersion: v4\n")
assert len(json.loads(lines[9])["warnings"]) == 100
assert json.loads(lines[12])["warnings"][-1]["context"] == {"omitted": "2"}
print("Machine probe passed projected diagnostic, envelope, warning and frame checks")
repo = Path(__file__).resolve().parents[3]
modules = Path(os.environ.get("UI_SDK_MODULES", repo / "node_modules"))
if "UI_SDK_MODULES" not in os.environ and not (modules / "effect").exists():
    print("SKIP live SDK comparison. Set UI_SDK_MODULES to the bootstrapped node_modules directory.")
    sys.exit(0)

# Always run this checkout's SDK. Only its pinned dependencies come from
# the installation. Keep module resolution and the Bun cache in scratch.
deps = Path("node_modules")
sdk = deps / "@lando" / "sdk"
sdk.mkdir(parents=True)
shutil.copyfile(repo / "sdk/package.json", sdk / "package.json")
shutil.copytree(repo / "sdk/src", sdk / "src")
for name in ["effect", "semver"]:
    package = (modules / name).resolve(strict=True)
    manifest = json.loads((package / "package.json").read_bytes())
    assert manifest["name"] == name
    if name == "effect":
        assert manifest["version"] == "4.2.1"
    (deps / name).symlink_to(package)
Path("oracle.ts").write_bytes(Path(__file__).with_suffix(".ts").read_bytes())
oracle = subprocess.check_output(["bun", "--no-install", "oracle.ts"], env={"PATH": os.environ["PATH"], "HOME": os.getcwd()})
expected = oracle.splitlines(keepends=True)
assert len(expected) == len(lines) - 1
for index, (actual, reference) in enumerate(zip(lines, expected)):
    assert actual == reference, (index, actual[:800], reference[:800])
print(f"Matched {len(expected)} live SDK outputs byte for byte")
