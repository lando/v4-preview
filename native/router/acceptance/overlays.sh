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
env -i PATH=/usr/bin:/bin HOME="$work" GNUPGHOME="$work/gnupg" XDG_RUNTIME_DIR="$work" \
    TMPDIR="$work" LANDO_TELEMETRY=0 bash -eu -c '
    umask 077
    mkdir "$GNUPGHOME" "$HOME/.ssh"
    # Bind both sockets here: gpgconf can select /run/user even with a private homedir.
    systemd-socket-activate --fdname=std:extra -l "$GNUPGHOME/S.gpg-agent" \
        -l "$GNUPGHOME/S.gpg-agent.extra" gpg-agent --supervised --homedir "$GNUPGHOME" \
        >/dev/null 2>&1 &
    agent=$!
    trap "kill $agent 2>/dev/null || :; wait $agent || :" EXIT
    ssh-keygen -q -t ed25519 -N "" -C canary-agent-comment -f "$HOME/key" >/dev/null 2>&1
    ssh-agent -a "$HOME/agent" "$1" router/acceptance/overlays.ts "$2" "$3"
' -- "$bun" "$reference" "$recipes"
