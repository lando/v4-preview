#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $(uname -sm) == "Linux x86_64" ]] || { echo "Linux x86-64 required" >&2; exit 1; }
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Blood 0.0.26 required" >&2; exit 1; }
mkdir -p dist
python3 -B embed.py >dist/catalog.tmp
mv dist/catalog.tmp app/catalog.blood
python3 -B embed.py preview >dist/preview.tmp
mv dist/preview.tmp preview/declarations.blood
blood check
blood build templates.main --release -o dist/templates
blood build preview.main --release -o dist/preview
wc -c dist/templates dist/preview
