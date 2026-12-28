#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077
rev=f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930
digest=d7a3db3e6713b6a379b1a4b982d849fef71138f808c184633a2ed5d8250c2890
[[ ! -L .build ]] || { echo "Refusing a symlinked plugin build directory." >&2; exit 1; }
mkdir -p .build
stage=$(mktemp -d "$PWD/.build/quickjs.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
archive=$PWD/.build/quickjs-$rev.tar.gz
if [[ ! -f "$archive" ]]; then
  curl -q -fsSL --proto '=https' "https://codeload.github.com/bellard/quickjs/tar.gz/$rev" -o "$stage/download"
  echo "$digest  $stage/download" | sha256sum -c -
  mv -T "$stage/download" "$archive"
fi
echo "$digest  $archive" | sha256sum -c -
tar --no-same-owner -xzf "$archive" -C "$stage"
src=$stage/quickjs-$rev
cmp "$src/LICENSE" QUICKJS-LICENSE
if [[ ${1:-} == --fetch ]]; then exit 0; fi
[[ ! -e .build/libquickjs.so && ! -L .build/libquickjs.so ]] || {
  echo "Refusing a shared QuickJS library in .build." >&2
  exit 1
}
(
  cd "$stage"
  src=quickjs-$rev
  clang -Os -D_GNU_SOURCE "-DCONFIG_VERSION=\"$(cat "$src/VERSION")\"" \
    -ffunction-sections -fdata-sections -c "$src"/{quickjs,dtoa,libregexp,libunicode,cutils}.c
  ar rcs libquickjs.a quickjs.o dtoa.o libregexp.o libunicode.o cutils.o
)
mv -T "$stage/libquickjs.a" .build/libquickjs.a
mv -T "$src/quickjs.h" .build/quickjs.h
bun embed.ts
