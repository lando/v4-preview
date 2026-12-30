#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh

oracle=${1:?pass the runtime directory produced by reference setup}
mirror=${2:-}
home=$(mktemp -d /tmp/bl-nft.XXXXXXXX)
mkdir "$home/bin"
for tool in dirname id systemd-run systemctl env uname newuidmap newgidmap; do
    ln -s "$(command -v "$tool")" "$home/bin/$tool"
done
printf '#!/bin/sh\nprintf "unexpected sudo\\n" >> "$HOME/sudo.log"\nexit 99\n' > "$home/bin/sudo"
chmod 0700 "$home/bin/sudo"

network=()
if [[ -n $mirror ]]; then
    mkdir -p "$home/.cache/lando"
    cp -a -- "$mirror/sources" "$home/.cache/lando/sources"
    network=(HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1)
fi
run() {
    env -i HOME="$home" PATH="$home/bin" USER="$(id -un)" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 "${network[@]}" "$@"
}
runtime="$home/.local/share/lando/runtime"
cleanup() {
    if [[ -S $runtime/run/podman.sock ]]; then
        run "$PWD/dist/setupcaller" shutdown
    fi
    test ! -S "$runtime/run/podman.sock"
    remove_scratch "$home"
}
trap cleanup EXIT
flags=(setup --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --format=json)
run "$PWD/dist/lando" "${flags[@]}" > "$home/setup.json"
run "$runtime/bin/nft" --version
cmp "$oracle/bin/nft" "$runtime/bin/nft"
cmp "$oracle/bin/.nft.version" "$runtime/bin/.nft.version"
diff -r "$oracle/lib/nft" "$runtime/lib/nft"
for file in "$oracle"/bin/{nft,.nft.version} "$oracle"/lib/nft/*; do
    test "$(stat -c %a "$file")" = "$(stat -c %a "$runtime/${file#"$oracle/"}")"
done

# The installed helper must survive a rerun with no package source.
before=$(stat -c %i "$runtime/bin/nft")
find "$home/.cache/lando/sources/file" -mindepth 1 -maxdepth 1 -exec mv -t "$home" -- '{}' +
network=(HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1)
run "$PWD/dist/lando" "${flags[@]}" > "$home/setup-repeat.json"
test "$before" = "$(stat -c %i "$runtime/bin/nft")"
test ! -e "$home/sudo.log"
printf 'Pinned nft artifacts matched reference bytes and modes without host nft.\n'
