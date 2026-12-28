#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$(blood --version)" in
  "blood 0.0.26 "*) ;;
  *) echo "Use Blood 0.0.26" >&2; exit 1 ;;
esac
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
./workspace.sh verify "$out/discovery"
python3 test.py "$out/discovery" "${1:-../../core/dist/lando}"
