#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
cc -std=c11 -Wall -Wextra -Werror -pedantic names_test.c -o "$out/names-test"
env -i "$out/names-test"
../workspace.sh host "$out/host"
python3 test.py "$out/host" "${1:-../../../core/dist/lando}"
