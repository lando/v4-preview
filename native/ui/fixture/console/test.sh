#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/consoleprobe"
for source in *.blood.in; do
    cp "$source" "$stage/consoleprobe/${source%.in}"
done
# Exercise only the pure UI6 decoder. The temporary package has no FFI
# declaration or capabilities, so accidentally pulling in host I/O fails.
sed -e '/^priv fn paint(/,$d' -e 's/^namespace hostprobe$/namespace consoleprobe/' \
    -e 's/Menu/ByteMenu/g' -e 's/decode/decode_byte/g' \
    ../host.blood.in > "$stage/consoleprobe/bytes.blood"
cd "$stage"
echo 'Workspace { toolchain: "0.0.26", members: ["consoleprobe"] }' > workspace.blood
echo 'Package { name: "consoleprobe", entry: "consoleprobe.main", caps: [] }' > consoleprobe/package.blood
blood check --offline
blood test --offline --engine vm
blood test --offline --release
blood build consoleprobe.main --offline --release --opt z -o "$stage/model"
"$stage/model"

if [[ ${1:-} == --cross ]]; then
    for arch in x86_64 aarch64; do
        target="$arch-pc-windows-msvc"
        blood build consoleprobe.main --offline --release --target "$target" --emit ir -o "$target"
        for shard in "$target"/*.ll; do
            grep -Fxq "target triple = \"$target\"" "$shard"
            # Clang appends its default MSVC version to the checked target.
            clang-19 -Wno-override-module --target="$target" -c "$shard" -o "$shard.obj"
        done
        python3 - "$target" <<'PY'
from pathlib import Path
import sys

target = Path(sys.argv[1])
machine = {"x86_64": 0x8664, "aarch64": 0xaa64}[target.name.split("-")[0]]
objects = list(target.glob("*.ll.obj"))
if not objects or any(int.from_bytes(p.read_bytes()[:2], "little") != machine for p in objects):
    raise SystemExit("Missing or incorrect COFF machine")
print(f"{target.name}: verified {len(objects)} COFF objects")
PY
    done
fi
