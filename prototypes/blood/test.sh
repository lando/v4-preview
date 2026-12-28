#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if (( $# > 1 )) || { (( $# == 1 )) && [[ $1 != /* || ! -f $1 || ! -x $1 ]]; }; then
  echo "Usage: ./test.sh [absolute-path-to-reference-lando]" >&2
  exit 2
fi
./build.sh
.local/blood/blood --frozen lint
.local/blood/blood --frozen test
bin=$PWD/dist/lando-blood
./plugin/check.sh "$bin"
"$bin" --help | grep -F 'Lando Blood prototype'
for request in start "validate --help"; do
  read -r -a words <<< "$request"
  status=0
  "$bin" "${words[@]}" || status=$?
  [[ "$status" == 2 ]] || { echo "Expected refusal for $request" >&2; exit 1; }
done
python3 completion/test.py "$bin" "$@"
bun validate/compare.ts "$bin" --unified
