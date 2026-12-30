#!/usr/bin/env bash
set -euo pipefail
native=$(realpath "${1:-dist/lando}")
# The config editor rejects group-writable ancestors, including a shared TMPDIR.
root=$(mktemp -d /tmp/lando-remotes.XXXXXX)
trap 'rm -r -- "$root"' EXIT
mkdir -m 700 "$root/fake" "$root/home" "$root/app"
printf '#!/bin/sh\nexit 1\n' >"$root/fake/sudo"
chmod 700 "$root/fake/sudo"
cd "$root/app"
cli() {
    env -i HOME="$root/home" PATH="$root/fake:/usr/bin:/bin" LANDO_TELEMETRY=0 "$native" "$@"
}
run() {
    cli "$@" --format=json
}
reject() {
    local code=$1 tag=$2
    shift 2
    local rc=0
    run "$@" >"$root/error" || rc=$?
    [[ $rc == "$code" ]]
    jq -e --arg tag "$tag" '.ok == false and .error._tag == $tag' "$root/error" >/dev/null
}
reject 2 CommandInputValidationError app:remote:remove
printf 'name: demo\nservices:\n  web:\n    type: node:22\n' >.lando.yml
chmod 600 .lando.yml
cp .lando.yml "$root/original"
reject 1 RemoteProviderUnavailableError app:pull
jq -e '.error | (has("requested") | not) and (.installOptions | length == 2)' "$root/error" >/dev/null
run app:remote:add | jq -e '.result.remote == "default" and .result.config.source == "local"' >/dev/null
for cmd in app:remote:test app:remote:setup app:remote:env:list app:pull app:push; do
    reject 1 RemoteProviderUnavailableError "$cmd"
    jq -e '.error.requested == "local"' "$root/error" >/dev/null
done
run app:remote:add stage ssh --set host=example.test | jq -e '.result.config.host == "example.test"' >/dev/null
cp .lando.yml "$root/two"
reject 1 RemoteError app:remote:test
reject 1 RemoteError app:push unknown@prod
jq -e '.error.remote == "unknown"' "$root/error" >/dev/null
reject 1 RemoteProviderUnavailableError app:pull stage@prod --only=database
jq -e '.error.requested == "ssh"' "$root/error" >/dev/null
reject 1 RemoteProviderUnavailableError app:push stage@prod --remote=default --force --yes
jq -e '.error.requested == "local"' "$root/error" >/dev/null
reject 2 CommandInputValidationError app:remote:remove
cli app:remote:remove stage --json | jq -e 'index("config") != null' >/dev/null
reject 2 UnknownCliFlagError app:remote:remove stage --preview
reject 1 JsonProjectionError app:remote:remove stage --json=bogus
cmp "$root/two" .lando.yml
run app:remote:remove --remote=stage | jq -e '.result.config == {"source":"ssh","host":"example.test"}' >/dev/null
run app:remote:list | jq -e '.result == [{"name":"default","config":{"source":"local"}}]' >/dev/null
run app:remote:remove default | jq -e '.result.remote == "default"' >/dev/null
cmp "$root/original" .lando.yml
reject 1 RemoteError app:remote:remove default
run app:remote:add qa.local local --set password=fixture-secret | jq -e '.result.config.password == "[redacted]"' >/dev/null
run app:remote:remove qa.local | jq -e '.result.config.password == "[redacted]"' >/dev/null
cmp "$root/original" .lando.yml
printf 'remotes: !override\n  prod:\n    source: ssh\n' >>.lando.yml
cp .lando.yml "$root/override"
reject 1 RemoteError app:remote:remove prod
cmp "$root/override" .lando.yml
cp "$root/original" .lando.yml
printf 'remotes:\n  testing:\n    source: pantheon\n' >.lando.local.yml
chmod 600 .lando.local.yml
cp .lando.local.yml "$root/local"
reject 1 RemoteError app:remote:remove testing
cmp "$root/local" .lando.local.yml
cmp "$root/original" .lando.yml
echo 'Remote selection, provider admission and guarded removal passed'
