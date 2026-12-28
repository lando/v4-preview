"""Exercise the metadata contract and the code-free reference subset."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from build import build
from comparison import check, _fixture, _snapshot, _wire
from documents import check_documents

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from compare_metadata import verify_reference


def refusals(binary, root):
    _, _, roots = _fixture(str(root))
    data = _snapshot("app", roots, "Run fx:dump.")

    def reject(payload, *args, status=1):
        result = subprocess.run([binary, *args], input=payload, capture_output=True, env={}, cwd=root, timeout=5)
        if (result.returncode, result.stdout, result.stderr) != (status, b"", b""):
            raise AssertionError((args, result.returncode, result.stdout[:100], result.stderr[:100]))

    for args in (("help", "fx:dump"), ("fx:dump", "--help"), ("fx:dump", "--help", "--format=json"),
                 ("fx:dump",), ("plugin:trust", "grant"), ("__internal:complete", "1", "bash", "1", "lando", "db:")):
        reject(data, *args, status=2)
    for payload in (b"", b"\xff", b"{}" + b" " * 1048576, data + b"{}", data.replace(b'"app"', b'"external"')):
        reject(payload, "__internal:metadata")
    raw = json.loads(data)["sources"][0]["registry"]
    for registry in ("", "null", "[]", "{}", raw + "{}", raw[:-1] + "," + raw[1:],
                     raw.replace("1.0.0", "2.0.0"), raw.replace("/plugins/", "/plugins/../"),
                     raw.replace('"path":', '"unknown": true, "path":')):
        request = json.loads(data)
        request["sources"][0]["registry"] = registry
        reject(_wire(request), "__internal:metadata")
    for old, new in (('"api": 4', '"api": 5'), ('"api": 4', '"api": 3, "api": 4'),
                     ('"summary":', '"hidden": true, "summary":'), ("index.ts", "../entry.ts"),
                     ("Run fx:dump.", r"Run\u001b[1m"), ("Run fx:dump.", "x" * 161),
                     ("@example/fx", "@example/other"), ("1.0.0", "1.0.1")):
        request = json.loads(data)
        pkg = request["sources"][0]["packages"][0]
        assert old in pkg["body"]
        pkg["body"] = pkg["body"].replace(old, new)
        reject(_wire(request), "__internal:metadata")
    print("28 release refusals passed")
    check_documents(root, binary, roots)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("reference", type=Path)
    args = parser.parse_args()
    verify_reference(args.source, args.reference)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        binary = build(root)
        print("Standalone probe bytes", binary.stat().st_size)
        refusals(binary, root)
        check(binary, args.reference)


if __name__ == "__main__":
    main()
