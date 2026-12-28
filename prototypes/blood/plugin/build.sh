#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
rev=f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930
digest=d7a3db3e6713b6a379b1a4b982d849fef71138f808c184633a2ed5d8250c2890
mkdir -p .build
archive=.build/quickjs-$rev.tar.gz
if [[ ! -f "$archive" ]]; then
  curl -fsSL "https://codeload.github.com/bellard/quickjs/tar.gz/$rev" -o "$archive.part"
  mv "$archive.part" "$archive"
fi
echo "$digest  $archive" | sha256sum -c -
(
  cd .build
  tar -xzf "quickjs-$rev.tar.gz"
  src=quickjs-$rev
  cmp "$src/LICENSE" ../QUICKJS-LICENSE
  cp "$src/quickjs.h" .
  clang -Os -D_GNU_SOURCE "-DCONFIG_VERSION=\"$(cat "$src/VERSION")\"" \
    -ffunction-sections -fdata-sections -c "$src"/{quickjs,dtoa,libregexp,libunicode,cutils}.c
  ar rcs libquickjs.a quickjs.o dtoa.o libregexp.o libunicode.o cutils.o
)
bun embed.ts
blood --frozen check
blood --frozen test
blood lint
blood --frozen build --release -o .build/plugin
.build/plugin demo:greet Ada > .build/actual
printf '%s\n' '{"api":1,"message":"Hello, Ada!"}' | cmp - .build/actual
status=0
.build/plugin other Ada > .build/actual 2> .build/error || status=$?
[[ $status == 2 && ! -s .build/actual ]]
grep -q '^CommandRefused:' .build/error
