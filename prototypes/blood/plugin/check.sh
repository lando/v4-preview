#!/usr/bin/env bash
set -euo pipefail
binary=$1
libraries=$(readelf -d "$binary")
if [[ "$libraries" == *libquickjs* ]]; then echo "QuickJS was linked dynamically." >&2; exit 1; fi
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
"$binary" demo:greet Ada >actual 2>error
printf '%s\n' '{"api":1,"message":"Hello, Ada!"}' | cmp - actual
[[ ! -s error ]]
refuse() {
  local expected=$1 status=0
  shift
  "$binary" "$@" >actual 2>error || status=$?
  [[ $status == 2 && ! -s actual ]]
  printf '%s\n' "$expected" | cmp - error
}
refuse "CommandRefused: use demo:greet" demo:unknown Ada
refuse "InvalidName: use 1-32 ASCII letters" demo:greet 'Ada!'
refuse "Usage: demo:greet NAME" demo:greet
