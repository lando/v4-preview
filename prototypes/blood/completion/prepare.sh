#!/bin/sh
# Generate Blood constants from this checkout's descriptors, never from a fixture.
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp ./catalog.XXXXXX)
trap 'rm -f "$tmp"' EXIT
bun --define '__LANDO_CORE_VERSION__="4.0.0-dev+c16b33879"' project.ts --catalog > "$tmp"
mv "$tmp" catalog.blood
