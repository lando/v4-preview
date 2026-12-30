#!/usr/bin/env bash
# From native/: bash router/acceptance/overlays.sh REFERENCE_ROOT RECIPE_CORPUS SCRATCH
set -euo pipefail
cd "$(dirname "$0")/../.."
reference=$(realpath "$1")
recipes=$(realpath "$2")
scratch=$(realpath "$3")
bun=$(command -v bun)
work=$(mktemp -d "$scratch/agents.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
.local/blood/blood --frozen build router_driver.main --release -o "$work/driver"
bash router/acceptance/agents.sh "$work" "$bun" router/acceptance/overlays.ts "$reference" "$recipes"
