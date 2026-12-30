#!/usr/bin/env bash
# Build an opt-in Linux CLI from the current committed tree, outside the checkout.
set -euo pipefail
umask 077
[[ $# == 2 && $(uname -sm) == "Linux x86_64" ]] || {
    echo 'Usage on Linux x86_64: build-product.sh PINNED_ARCHIVE NEW_OUTPUT_DIRECTORY' >&2
    exit 2
}
archive=$(realpath -e -- "$1")
output=$(realpath -m -- "$2")
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
case "$output/" in "$root/"*) echo 'Choose an output outside the source checkout.' >&2; exit 2;; esac
toolchain=$(realpath -e "$root/native/.local/blood")
rev=f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930
digest=d7a3db3e6713b6a379b1a4b982d849fef71138f808c184633a2ed5d8250c2890
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
cp -- "$archive" "$stage/quickjs.tar.gz"
echo "$digest  $stage/quickjs.tar.gz" | sha256sum -c -
tar --no-same-owner -xzf "$stage/quickjs.tar.gz" -C "$stage"
mkdir "$stage/product"
git -C "$root" archive --format=tar HEAD | tar -xf - -C "$stage/product"
src=$stage/quickjs-$rev
cmp "$src/LICENSE" "$stage/product/prototypes/blood/plugin/QUICKJS-LICENSE"
engine=$stage/product/native/cli/sdk_engine
mkdir "$engine"
python3 - "$src/quickjs.c" "$stage/product/native/cli/package.blood" <<'PY'
from pathlib import Path
import sys

source, manifest = map(Path, sys.argv[1:])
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
body = manifest.read_text()
# Replace only the reviewed CLI common link stanza in the disposable
# build. Preserve all FFI symbols, sources, target stanzas and dependencies.
common = ('        common: Link { c_sources: ["names.c", "raw_observation.c", '
          '"completion_lookup.c", "worktree_git.c", "doctor_host.c", "sdk_eval.c", "config_edit.c"] }')
lines = body.splitlines(keepends=True)
matching = [i for i, line in enumerate(lines) if line == common + "\n"]
if len(matching) != 1:
    raise SystemExit("Review the CLI common link configuration")
lines[matching[0]] = common[:-2] + ', lib_dirs: ["sdk_engine"], libs: ["quickjs", "m"] }\n'
manifest.write_text("".join(lines))
PY
(
    cd "$engine"
    clang -Os -D_GNU_SOURCE "-DCONFIG_VERSION=\"$(cat "$src/VERSION")\"" \
        -ffunction-sections -fdata-sections -c "$src"/{quickjs,dtoa,libregexp,libunicode,cutils}.c
    ar rcs libquickjs.a quickjs.o dtoa.o libregexp.o libunicode.o cutils.o
    cp "$src/quickjs.h" .
    printf '/* Built from the verified QuickJS archive. */\n' >enabled.h
)
mkdir -p "$stage/product/native/.local"
ln -s "$toolchain" "$stage/product/native/.local/blood"
bash "$stage/product/native/build.sh"
dist=$stage/product/native/dist
mkdir "$dist/licenses/quickjs"
cp "$src/LICENSE" "$dist/licenses/quickjs/LICENSE"
printf 'QuickJS revision %s\nArchive SHA-256 %s\nLocal modification: per-bytecode dispatch fuel hook.\n' \
    "$rev" "$digest" >"$dist/licenses/quickjs/NOTICE"
mkdir -- "$output"
cp -R "$dist/." "$output/"
