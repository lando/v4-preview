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
    env -i HOME="$PWD" PATH="$root/fake:/usr/bin:/bin" LANDO_SYSTEM_PLUGIN_ROOT="$root/system" LANDO_TELEMETRY=0 "$native" "$@" --format=json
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
reject CommandInputValidationError update --rollback --channel=next --only=core --trust-git=x
jq -e '.error.field == "channel" and .error.reason == "invalid"' "$root/error" >/dev/null
[[ ! -e $data ]]
# Result keys are judged once there is a result, as in the reference: a command that failed reports its own error.
reject InstallOwnershipError update --rollback --json=bogus
reject InstallOwnershipError update --rollback
[[ ! -e $data/install ]]
mkdir -p "$data/bin"
chmod 755 "$data/bin"
printf 'package manager\n' >"$bin"
chmod 755 "$bin"
reject InstallOwnershipError meta:install
jq -e --arg path "$bin" '.error.reason == "no-record" and .error.destination == $path' "$root/error" >/dev/null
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
printf '{"version":2}\n' >"$receipt"
reject UpdatePermissionError update --rollback --dry-run
jq -e '.error.cause._tag == "InstallRecordError" and .error.cause.reason == "unsupported-version"' "$root/error" >/dev/null
mv "$receipt" "$root/newer"
run meta:install | jq -e --arg path "$bin" '.ok and .result.path == $path and .result.status == "installed" and .result.nextCommands[1] == "lando setup"' >/dev/null
cmp "$bin" "$native"
[[ $(stat -c %a "$receipt") == 600 && $(stat -c %a "$data/bin/.lando-install") == 700 ]]
jq -e --arg hash "$(sha256sum "$native" | cut -d' ' -f1)" --argjson size "$(stat -c %s "$native")" \
    '.version == 1 and (.data.executable.builds | length == 1 and .[0].sha256 == $hash and .[0].size == $size)' "$receipt" >/dev/null
# A first install writes the record byte for byte as the reference does.
jq --indent 2 . "$receipt" | cmp - "$receipt"
[[ $(jq -c '.data.executable.builds[0] | keys_unsorted' "$receipt") == '["version","size","sha256"]' ]]
[[ $(stat -c %a "$data/in-use.lck") == 600 ]]
before=$(stat -c %i "$bin" "$receipt")
run meta:install | jq -e '.ok and .result.status == "unchanged"' >/dev/null
reject JsonProjectionError meta:install --json=path.bad
reject JsonProjectionError meta:install --json=bogus
mkdir "$root/link"
ln -s "$bin" "$root/link/lando"
env -i HOME="$PWD" PATH="$root/fake:$root/link:/usr/bin:/bin" "$native" meta:install --json=nextCommands |
    jq -e '.result == {nextCommands:[]}' >/dev/null
env -i HOME="$PWD" PATH="$root/fake:/usr/bin:/bin" SHELL=/bin/fish "$native" meta:install --json=nextCommands |
    jq -e '.result.nextCommands | length == 1 and (.[0] | endswith("shellenv | source"))' >/dev/null
reject InstallOwnershipError meta:install --dir="$PWD/other"
reject UpdatePermissionError update --rollback
jq -e --arg path "$bin" '.error.path == $path' "$root/error" >/dev/null
[[ $(stat -c %i "$bin" "$receipt") == "$before" ]]
printf '!' >>"$bin"
reject InstallOwnershipError meta:install --allow-downgrade
reject InstallOwnershipError update --rollback
jq -e '.error.reason == "size-mismatch"' "$root/error" >/dev/null
[[ $(tail -c1 "$bin") == '!' ]]
mkdir "$root/herbs" "$root/spices"
for name in herbs spices; do
    printf '{"api":3,"name":"%s","version":"1.0.0","capabilities":[],"serviceTypes":[{"id":"%s","base":"l337","artifacts":{"default":"httpd:alpine"},"port":80,"resolution":{}}]}\n' \
        "$name" "$name" >"$root/$name/plugin.json"
done
run plugin:link "$root/spices" >"$root/link-result"
run plugin:add "$root/herbs" >"$root/add-result"
run plugin:trust herbs --digest="$(jq -r '.result.digest' "$root/add-result")" >/dev/null
run plugin:list >"$root/before"
run update --only=plugins --dry-run >"$root/plan"
run update --only=plugins --trust-git=herbs@not-a-grant >"$root/apply"
cmp "$root/plan" "$root/apply"
jq -e '.ok and .result.updatedPlugins == [] and .result.hasFailures == false and
    [.result.pluginResults[] | [.name,.status,.reason]] == [["herbs","held","selector-unknown"],["spices","held","linked"]]' "$root/apply" >/dev/null
run plugin:list >"$root/after"
cmp "$root/before" "$root/after"
printf 'Install ownership, verified receipt and idempotence passed\n'
