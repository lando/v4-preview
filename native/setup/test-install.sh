#!/usr/bin/env bash
set -euo pipefail
native=$(realpath "${1:-dist/lando}")
root=$(mktemp -d "${TMPDIR:-/tmp}/install.XXXXXX")
trap 'rm -r -- "$root"' EXIT
mkdir "$root/fake" "$root/home"
printf '#!/bin/sh\nexit 1\n' >"$root/fake/sudo"
chmod 700 "$root/fake/sudo"
cd "$root/home"
run() {
    env -i HOME="$PWD" PATH="$root/fake:/usr/bin:/bin" LANDO_TELEMETRY=0 "$native" "$@" --format=json
}
reject() {
    local tag=$1
    shift
    if run "$@" >"$root/error"; then return 1; fi
    jq -e --arg tag "$tag" '.ok == false and .error._tag == $tag' "$root/error" >/dev/null
}
data=$PWD/.local/share/lando
receipt=$data/install/record.json
bin=$data/bin/lando
reject NativeUnsupportedError update --check --channel=stable
jq -e '.error.channel == "stable"' "$root/error" >/dev/null
[[ ! -e $data ]]
reject InstallOwnershipError update
mkdir -p "$data/bin"
chmod 755 "$data/bin"
printf 'package manager\n' >"$bin"
chmod 755 "$bin"
reject InstallOwnershipError meta:install
[[ $(<"$bin") == "package manager" && ! -e $receipt ]]
mv "$bin" "$root/foreign"
ln -s "$root/foreign" "$bin"
reject InstallOwnershipError meta:install
[[ -L $bin && $(<"$root/foreign") == "package manager" ]]
unlink "$bin"
ln -s "$root" elsewhere
reject UpdatePermissionError meta:install --dir=elsewhere/subdir
reject UpdatePermissionError meta:install --dir="$data/runtime"
[[ ! -e $root/subdir && ! -e $data/runtime ]]
mkdir "$data/plugins"
printf '{"legacy":{"path":"/invalid"}}\n' >"$data/plugins/registry.json"
reject UpdatePermissionError meta:install
[[ ! -e $bin && ! -e $receipt ]]
mv "$data/plugins/registry.json" "$root/legacy"
run meta:install | jq -e --arg path "$bin" '.ok and .result.path == $path and .result.status == "installed"' >/dev/null
cmp "$bin" "$native"
[[ $(stat -c %a "$receipt") == 600 && $(stat -c %a "$data/bin/.lando-install") == 700 ]]
jq -e --arg hash "$(sha256sum "$native" | cut -d' ' -f1)" --argjson size "$(stat -c %s "$native")" \
    '.version == 1 and (.data.executable.builds | length == 1 and .[0].sha256 == $hash and .[0].size == $size)' "$receipt" >/dev/null
before=$(stat -c %i "$bin" "$receipt")
run meta:install | jq -e '.ok and .result.status == "unchanged"' >/dev/null
reject InstallOwnershipError meta:install --dir="$PWD/other"
for channel in dev stable next; do
    reject NativeUnsupportedError update --channel="$channel" --check
    jq -e --arg channel "$channel" '.error.channel == $channel' "$root/error" >/dev/null
done
reject NativeUnsupportedError update --only=core
reject UpdatePermissionError update --rollback
[[ $(stat -c %i "$bin" "$receipt") == "$before" ]]
printf '!' >>"$bin"
reject InstallOwnershipError meta:install --allow-downgrade
reject InstallOwnershipError update --rollback
[[ $(tail -c1 "$bin") == '!' ]]
printf 'Install ownership, verified receipt, idempotence and release trust gate passed\n'
