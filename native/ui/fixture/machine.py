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
masked = subprocess.run([binary, "redact"], capture_output=True, env={}, timeout=5)
assert masked.returncode == 0 and not masked.stderr
for marker in ["faux-A", "faux-B", "é☃", "ababa", "babac", "123", "hidden words",
               "demo-1", "demo-2", "demo-3", "private-fixture", "日本", "Ab7-xy"]:
    assert marker.encode() not in masked.stdout, "synthetic marker escaped"
redacted = masked.stdout.splitlines(keepends=True)
assert len(redacted) == 20 + len('before faux-A after\npassword="hidden words"; done')
assert len(set(redacted[19:])) == 1
assert json.loads(redacted[19])["chunk"] == "before [redacted] after\npassword=[redacted]; done"
print(f"Redaction probe passed {len(redacted)} synthetic checks")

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

Path("redact.ts").write_bytes(Path(__file__).with_name("redact.ts").read_bytes())
expected = subprocess.check_output(["bun", "--no-install", "redact.ts"],
                                   env={"PATH": os.environ["PATH"], "HOME": os.getcwd()})
reference = expected.splitlines(keepends=True)
assert len(redacted) == len(reference)
for index, (actual, wanted) in enumerate(zip(redacted, reference)):
    assert actual == wanted, f"redaction mismatch at case {index}"
print(f"Matched {len(reference)} SDK redaction cases byte for byte")

Path("tasks.ts").write_bytes(Path(__file__).with_name("tasks.ts").read_bytes())
scenarios = json.loads(subprocess.check_output(
    ["bun", "--no-install", "tasks.ts", repo], env={"PATH": os.environ["PATH"], "HOME": os.getcwd()}))
snapshot = subprocess.run([binary, "task-snapshot"], capture_output=True, check=True, env={}, timeout=5)
assert not snapshot.stderr
actual = [json.loads(line) for line in snapshot.stdout.splitlines()]
expected = [[line, frame] for case in scenarios for line, frame in zip(case["plain"], case["frames"], strict=True)]
assert len(actual) == len(expected) == 14
for index, (observed, wanted) in enumerate(zip(actual, expected)):
    assert observed == wanted, (index, observed, wanted)
print("Matched 14 plain deltas and 14 task frames against the SDK and renderer-lando")

viewport = subprocess.run([binary, "viewport"], capture_output=True, check=True, env={}, timeout=5)
assert not viewport.stderr
samples = [json.loads(line) for line in viewport.stdout.splitlines()]
assert len(samples) == 30 + 14 * 4
Path("prompt.ts").write_bytes(Path(__file__).with_name("prompt.ts").read_bytes())
prompts = subprocess.check_output(["bun", "--no-install", "prompt.ts", repo],
                                  env={"PATH": os.environ["PATH"], "HOME": os.getcwd()})
for sample, line in zip(samples[:30], prompts.splitlines(), strict=True):
    panel = sample.pop("panel")
    text = panel.pop("text")
    assert text.pop("issue") == ["Select one"]
    assert {**text, **panel, **sample} == json.loads(line), (text, sample, line)
offset = 30
for number, case in enumerate(scenarios):
    for index, frames in enumerate(case["wrapped"]):
        assert samples[offset:offset + 3] == frames, (number, index, samples[offset:offset + 3], frames)
        # The progress detail exceeds the four-row budget before any cursor paint.
        patch = samples[offset + 3]
        if number == 1:
            expected_patch = "" if index < 2 else "".join(
                "\r\033[2K" + row + "\r\n" for row in case["frames"][index])
            assert patch == expected_patch
        else:
            assert patch == case["plain"][index]
        offset += 4
assert offset == len(samples)
print("Matched 30 prompt presentations, 42 wrapped frames and plain overflow narration")
