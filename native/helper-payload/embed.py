#!/usr/bin/env python3
"""Turn the built container helpers into a compressed C payload and Blood metadata."""
import argparse
import gzip
import hashlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def compress(data: bytes) -> bytes:
    return gzip.compress(data, compresslevel=9, mtime=0)


def c_array(name: str, data: bytes) -> str:
    rows = []
    for off in range(0, len(data), 16):
        rows.append(",".join(str(b) for b in data[off:off + 16]))
    return f"static const unsigned char {name}[] = {{\n" + ",\n".join(rows) + "\n};\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dist", default=str(ROOT / "core/container-helper/dist"))
    args = parser.parse_args()
    dist = Path(args.dist)
    arches = ["x64", "arm64"]
    c_parts = ['#include <stddef.h>', '#include <string.h>']
    meta = ["namespace helper_payload", ""]
    for index, arch in enumerate(arches):
        raw = (dist / f"linux-{arch}" / "lando-container-helper").read_bytes()
        packed = compress(raw)
        name = f"helper_{arch}"
        c_parts.append(c_array(name, packed))
        meta.append(f'pub const {arch.upper()}_DIGEST: str = "{hashlib.sha256(raw).hexdigest()}"')
        meta.append(f"pub const {arch.upper()}_SIZE: u64 = {len(raw)}")
        meta.append(f"pub const {arch.upper()}_COMPRESSED: u64 = {len(packed)}")
        meta.append("")
    c_parts.append("""
unsigned long long lando_router_helper_payload_len(unsigned int arch) {
    if (arch == 0) return (unsigned long long)sizeof(helper_x64);
    if (arch == 1) return (unsigned long long)sizeof(helper_arm64);
    return 0;
}

unsigned long long lando_router_helper_payload_copy(unsigned int arch, unsigned char *out, size_t out_len) {
    const unsigned char *src = NULL;
    size_t len = 0;
    if (arch == 0) { src = helper_x64; len = sizeof(helper_x64); }
    else if (arch == 1) { src = helper_arm64; len = sizeof(helper_arm64); }
    else return 0;
    if (out == NULL || out_len < len) return 0;
    memcpy(out, src, len);
    return (unsigned long long)len;
}
""")
    (HERE / "payload.c").write_text("\n".join(c_parts))
    (HERE / "payload_meta.blood").write_text("\n".join(meta))
    print("embedded", len(c_parts), "C sections into", HERE / "payload.c")


if __name__ == "__main__":
    main()
