"""Measure a trusted local Linux release build with its resolved ELF dependencies."""
import json
import re
import subprocess
import sys
from pathlib import Path

binary = Path(sys.argv[1]).resolve(strict=True)
report = subprocess.check_output(["ldd", str(binary)], text=True, env={"LC_ALL": "C"})
libraries = set()
for line in report.splitlines():
    if line.strip().startswith("linux-vdso"):
        continue
    match = re.search(r"(/.+) \(0x[0-9a-f]+\)$", line)
    if not match:
        raise SystemExit(f"Unresolved dependency: {line}")
    libraries.add(Path(match[1]).resolve(strict=True))
files = {str(path): path.stat().st_size for path in sorted(libraries)}
print(json.dumps({
    "binary": binary.stat().st_size,
    "libraries": files,
    "total": binary.stat().st_size + sum(files.values()),
}, indent=2))
