#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
umask 077
rev=f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930
digest=d7a3db3e6713b6a379b1a4b982d849fef71138f808c184633a2ed5d8250c2890
engine=$PWD/cli/sdk_engine
[[ ! -L $engine ]] || exit 1
mkdir -p "$engine"
stage=$(mktemp -d "$engine/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [[ $(uname -m) != x86_64 || ${1:-linux-x64} != linux-x64 || ${LANDO_BUILD_SDK_ENGINE:-on} == off ]]; then
    ar rcs "$stage/libquickjs.a"
    mv -T "$stage/libquickjs.a" "$engine/libquickjs.a"
    rm -f "$engine/enabled.h"
    exit 0
fi
echo "$digest  vendor/quickjs.tar.gz" | sha256sum --check --status
key=$({ sha256sum sdk/runtime/build-product.sh; printf '%s' "${BLOOD_CC:-clang}"; } | sha256sum)
if [[ ! -f $engine/enabled.h || ! -f $engine/libquickjs.a || $(<"$engine/enabled.h") != "/* $key */" ]]; then
    tar --no-same-owner -xzf vendor/quickjs.tar.gz -C "$stage"
    src=$stage/quickjs-$rev
    echo "598fd7fc928e4350abce36e337ba5a1346923c5c692f5be92c3d8e29ddd7c18d  $src/LICENSE" | sha256sum --check --status
    python3 - "$src/quickjs.c" <<'PY'
from pathlib import Path
import re
import sys

source = Path(sys.argv[1])
body = source.read_text()
patch = {
    "#if !DIRECT_DISPATCH\n#define SWITCH(pc)": (
        "extern int lando_sdk_step(JSRuntime *rt);\n"
        "#define SDK_STEP() do { if (lando_sdk_step(rt)) { "
        "JS_ThrowInterrupted(ctx); goto exception; } } while (0)\n"
        "#if !DIRECT_DISPATCH\n#define SWITCH(pc)"
    ),
    "#define SWITCH(pc)      switch": "#define SWITCH(pc)      SDK_STEP(); switch",
    "#define SWITCH(pc)      goto": "#define SWITCH(pc)      SDK_STEP(); goto",
}
for before, after in patch.items():
    if body.count(before) != 1:
        raise SystemExit(f"QuickJS dispatch seam differs from pin: {before}")
    body = body.replace(before, after)
source.write_text(body)
units = ["quickjs", "dtoa", "libregexp", "libunicode", "cutils"]
notices = set()
for path in [*(source.parent / (u + ".c") for u in units), *source.parent.glob("*.h")]:
    notices.update(re.findall(r"Copyright \(c\).*", path.read_text()))
source.with_name("COPYRIGHTS").write_text("\n".join(sorted(notices)) + "\n")
PY
    (
        cd "$stage"
        "${BLOOD_CC:-clang}" -Os -D_GNU_SOURCE "-DCONFIG_VERSION=\"$(cat "$src/VERSION")\"" \
            -ffunction-sections -fdata-sections -c "$src"/{quickjs,dtoa,libregexp,libunicode,cutils}.c
        ar rcs libquickjs.a quickjs.o dtoa.o libregexp.o libunicode.o cutils.o
        mv -t "$engine" libquickjs.a "$src/quickjs.h" "$src/LICENSE" "$src/COPYRIGHTS"
        printf '/* %s */\n' "$key" > enabled.h
        mv -T enabled.h "$engine/enabled.h"
    )
fi
notices=${2:-dist/licenses/quickjs}
mkdir -p "$notices"
cp "$engine"/{LICENSE,COPYRIGHTS} "$notices/"
printf 'QuickJS revision %s\nArchive SHA-256 %s\nLocal modification: dispatch fuel hook.\n' \
    "$rev" "$digest" >"$notices/NOTICE"
if [[ $# == 2 ]]; then
    chmod 755 "$notices"
    chmod 644 "$notices"/{LICENSE,COPYRIGHTS,NOTICE}
fi
