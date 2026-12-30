#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh
reference=$(realpath -- "${1:?pass the reference lando executable}")
native=$PWD/dist/lando
caller=$PWD/dist/setupcaller
home=$(mktemp -d /tmp/bl-reference-https.XXXXXXXX)
mkdir "$home/fakes"
printf '#!/bin/sh\nexit 1\n' >"$home/fakes/sudo"
chmod 0700 "$home/fakes/sudo"

run() {
    env -i HOME="$home" PATH="$home/fakes:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 "$@"
}

started=false
cleanup() {
    if $started; then run "$reference" poweroff --keep-scratch; fi
    run "$caller" shutdown
    remove_scratch "$home"
}
trap cleanup EXIT

run "$native" setup --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --yes
data="$home/.local/share/lando"
ca="$home/.local/share/mkcert"
[[ $(<"$data/bin/.mkcert.version") == v1.4.4 ]]
[[ $(sha256sum "$data/bin/mkcert" | cut -d ' ' -f 1) == "$(<"$data/bin/mkcert.sha256")" ]]
[[ ! -e $ca/.lando-root-pending ]]

read -r http https < <(python3 -c '
import socket
with socket.socket() as a, socket.socket() as b:
    for sock in (a, b):
        sock.bind(("127.0.0.1", 0))
    print(a.getsockname()[1], b.getsockname()[1])
')
mkdir -p "$home/.config/lando" "$home/app"
printf 'router:\n  httpPort: %s\n  httpsPort: %s\n' "$http" "$https" >"$home/.config/lando/config.yml"
cd "$home/app"
cat >.lando.yml <<'YAML'
name: native-setup-https
services:
  web:
    type: compose
    image: nginx:alpine
    routes:
      - native-setup.test:80
YAML
started=true
run "$reference" start
run curl --fail --silent --show-error --max-time 10 --cacert "$ca/rootCA.pem" \
    --resolve "native-setup.test:$https:127.0.0.1" "https://native-setup.test:$https/" |
    grep 'Welcome to nginx'
