#!/usr/bin/env bash
set -euo pipefail
umask 077
work=$(realpath "$1")
shift
[[ $EUID != 0 && -x $work/driver && ! -e $work/agent.sock && ! -L $work/agent.sock ]]
env -i HOME="$work" GNUPGHOME="$work/gnupg" PATH=/usr/bin:/bin XDG_RUNTIME_DIR="$work" \
    TMPDIR="$work" LANDO_TELEMETRY=0 unshare -Urm ssh-agent -a "$work/agent.sock" bash -seu -- "$@" <<'SESSION'
[[ $SSH_AUTH_SOCK == "$HOME/agent.sock" && -S $SSH_AUTH_SOCK && $(realpath "$SSH_AUTH_SOCK") == "$SSH_AUTH_SOCK" ]]
mkdir "$GNUPGHOME" "$HOME/.ssh" "$HOME/empty"
# GnuPG may choose the user's runtime sockets even with a private GNUPGHOME.
mount --bind "$HOME/empty" /run/user
for name in agent-socket agent-extra-socket agent-ssh-socket agent-browser-socket dirmngr-socket keyboxd-socket; do
    path=$(gpgconf --list-dirs "$name")
    [[ $path == "$GNUPGHOME/"* && $(realpath -m "$path") == "$path" ]]
done
for path in "$HOME/.1password/agent.sock" "$HOME/yubikey-agent/yubikey-agent.sock"; do
    [[ $(realpath -m "$path") == "$path" && ! -e $path && ! -L $path ]]
done
gpg --batch --no-autostart --check-trustdb >/dev/null 2>&1
systemd-socket-activate --fdname=std:extra -l "$GNUPGHOME/S.gpg-agent" \
    -l "$GNUPGHOME/S.gpg-agent.extra" gpg-agent --supervised --homedir "$GNUPGHOME" >/dev/null 2>&1 &
agent=$!
trap 'kill "$agent" 2>/dev/null || :; wait "$agent" || :' EXIT
until [[ -S $GNUPGHOME/S.gpg-agent.extra ]]; do
    (( SECONDS < 5 )) || exit 1
    sleep .01
done
for path in "$GNUPGHOME/S.gpg-agent" "$GNUPGHOME/S.gpg-agent.extra"; do
    [[ -S $path && $(realpath "$path") == "$path" ]]
done
ssh-keygen -q -t ed25519 -N '' -C canary-worker-key -f "$HOME/key" >/dev/null 2>&1
"$@" </dev/null
SESSION
