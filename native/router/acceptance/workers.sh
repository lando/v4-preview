#!/usr/bin/env bash
# From native/: bash router/acceptance/workers.sh HELPER_BINARY SCRATCH
set -euo pipefail
cd "$(dirname "$0")/../.."
helper=$(realpath "$1")
test -x "$helper"
work=$(mktemp -d "$(realpath "$2")/workers.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
.local/blood/blood --frozen build router_driver.main --release -o "$work/driver"
env -i HOME="$work" GNUPGHOME="$work/gpg" PATH=/usr/bin:/bin XDG_RUNTIME_DIR="$work" \
    TMPDIR="$work" ssh-agent -a "$work/agent" bash router/acceptance/worker-session.sh "$helper"
