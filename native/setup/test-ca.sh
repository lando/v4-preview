#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh
reference=${1:?pass the reference lando executable}
native=$PWD/dist/lando
caller=$PWD/dist/setupcaller
probe=$PWD/dist/ca-fetch-probe
home=$(mktemp -d /tmp/bl-ca.XXXXXXXX)
peer=$(mktemp -d /tmp/bl-ca.XXXXXXXX)
mkdir "$home/fakes"
printf '#!/bin/sh\nexit 1\n' >"$home/fakes/sudo"
chmod 0700 "$home/fakes/sudo"

run() {
    local selected_home=$1 root=$2
    shift 2
    env -i HOME="$selected_home" CAROOT="$root" PATH="$home/fakes:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 "$@"
}

stop_both() {
    run "$home" '' "$caller" shutdown
    run "$peer" '' "$caller" shutdown
}
cleanup() {
    stop_both
    remove_scratch "$home" "$peer"
}
trap cleanup EXIT

flags=(setup --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --yes)
default="$home/.local/share/mkcert"
run "$home" '' "$native" "${flags[@]}" >"$home/native.log" &
first=$!
run "$peer" "$default" "$native" "${flags[@]}" >"$peer/native.log" &
second=$!
wait "$first"
wait "$second"
[[ -s $default/rootCA.pem && -s $default/rootCA-key.pem && $(stat -c '%a' "$default/rootCA-key.pem") == 600 ]]
[[ ! -e $default/.lando-root-pending ]]
before=$(sha256sum "$default/rootCA.pem" "$default/rootCA-key.pem")
stop_both
printf 'Two native setups shared one CA across separate empty homes.\n'

run "$home" '' "$reference" "${flags[@]}"
mkcert="$home/.local/share/lando/bin/mkcert"
[[ $(run "$home" '' env TRUST_STORES=none "$mkcert" -CAROOT) == "$default" ]]
run "$home" '' env TRUST_STORES=none "$mkcert" -cert-file "$home/issued-by-reference.pem" \
    -key-file "$home/reference-leaf-key.pem" app.test
openssl verify -CAfile "$default/rootCA.pem" -verify_hostname app.test "$home/issued-by-reference.pem"
[[ $(sha256sum "$default/rootCA.pem" "$default/rootCA-key.pem") == "$before" ]]

mv -- "$default/rootCA-key.pem" "$home/saved-native-key.pem"
mkdir -m 700 "$default/.lando-root-pending"
cert=$(sha256sum "$default/rootCA.pem")
run "$home" '' "$native" "${flags[@]}"
[[ ! -e $default/rootCA-key.pem && $(sha256sum "$default/rootCA.pem") == "$cert" ]]
[[ ! -e $default/.lando-root-pending ]]
mv -- "$home/saved-native-key.pem" "$default/rootCA-key.pem"
printf 'A certificate-only CAROOT was preserved; no new private key was made.\n'

ref_root="$home/ref-ca"
run "$home" "$ref_root" "$reference" "${flags[@]}"
before=$(sha256sum "$ref_root/rootCA.pem" "$ref_root/rootCA-key.pem")
run "$home" "$ref_root" "$native" "${flags[@]}"
run "$home" "$ref_root" "$probe" sign "$ref_root/rootCA.pem" "$ref_root/rootCA-key.pem" >"$home/issued-by-native.pem"
openssl verify -CAfile "$ref_root/rootCA.pem" -verify_hostname app.test "$home/issued-by-native.pem"
[[ $(sha256sum "$ref_root/rootCA.pem" "$ref_root/rootCA-key.pem") == "$before" ]]

interrupted="$peer/interrupted"
status=0
run "$peer" "$interrupted" strace -o "$peer/links.log" -e trace=link,linkat \
    -e inject=link,linkat:error=EINTR:signal=SIGKILL:when=2 "$native" "${flags[@]}" || status=$?
[[ $status == 137 && -s $interrupted/rootCA.pem && ! -e $interrupted/rootCA-key.pem ]]
cert=$(sha256sum "$interrupted/rootCA.pem")
run "$peer" "$interrupted" "$native" "${flags[@]}"
[[ $(sha256sum "$interrupted/rootCA.pem") == "$cert" && -s $interrupted/rootCA-key.pem ]]
[[ ! -e $interrupted/.lando-root-pending ]]
run "$peer" "$interrupted" "$probe" sign "$interrupted/rootCA.pem" "$interrupted/rootCA-key.pem" >"$peer/after-kill.pem"
openssl verify -CAfile "$interrupted/rootCA.pem" -verify_hostname app.test "$peer/after-kill.pem"
printf 'SIGKILL between CA publication links recovered the original certificate and matching key.\n'
