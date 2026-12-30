#!/usr/bin/env bash
set -euo pipefail
trap 'echo "Worker check failed at line $LINENO" >&2' ERR
[[ $SSH_AUTH_SOCK == "$HOME/agent.sock" && $GNUPGHOME == "$HOME/gnupg" && -x $HOME/driver ]]
[[ -S $SSH_AUTH_SOCK && $(realpath "$SSH_AUTH_SOCK") == "$SSH_AUTH_SOCK" ]]
umask 077
ssh-add "$HOME/key" >/dev/null 2>&1
jq -c --arg h "$HOME" --arg helper "$1" --arg digest "$(sha256sum < "$1" | cut -d' ' -f1)" '
    .root=$h | .services.web.extensions["@lando/core/gpg-agent"]={forward:true} |
    .services.web.environment.LANDO_HOST_PROXY_TOKEN="worker-env-canary" |
    {plan:., home:$h, data_root:$h, helper_path:$helper, helper_digest:$digest,
     ssh_host:true, ssh_socket:($h+"/agent.sock"), gpg_forward:true, gpg_socket:($h+"/gnupg/S.gpg-agent.extra")}
' plan/fixtures/hugo.json > "$HOME/case"
cd "$HOME"
cleanup() {
    if [[ -f saved-record && $(jq -r .pid saved-record) == "$(jq -r .pid "${records[0]}")" ]]; then
        mv saved-record "${records[0]}"
    fi
    if [[ -f saved-relay && $(jq -r .pid saved-relay) == "$(jq -r .pid "$relay_record")" ]]; then
        mv saved-relay "$relay_record"
    fi
    ./driver retire-workers < case || echo "Worker cleanup failed" >&2
}
trap cleanup EXIT
start() {
    ./driver start-workers < case > projected 2> diagnostic || {
        echo "Worker start failed ($?)" >&2
        grep -Eo 'UnsafeState|Lock|Launch|Identity|Shutdown|Delivery|Overlay' diagnostic >&2
        return 1
    }
}
start
proxy=$(realpath run/*/container)
ssh=$(realpath run/*-ssh-agent/socket)
gpg=$(realpath run/*-gpg-agent/socket)
records=("$proxy/../worker.json" "$ssh/../worker.json" "$gpg/../worker.json")
pids() { jq -r '.pid' "${records[@]}"; }
bindings() { stat -c '%d:%i' "$proxy" "$ssh" "$gpg" "$proxy/.generation"; }
configure() {
    jq -r '"authorization: Bearer \(.token)", "x-lando-host-proxy-control: \(.controlToken)",
           "x-lando-host-proxy-session: \(.sessionId)", "x-lando-host-proxy-app: \(.appId)"' "${records[0]}" |
        curl -qs --max-time 5 --unix-socket "${proxy#"$HOME"/}/sock" --header @- --data-binary "@$1" \
            --output /dev/null --write-out '%{http_code}' http://localhost/_lando/host-proxy/configure
}
check() {
    local record pid path
    for path in "$proxy/sock" "$ssh/agent.sock" "$gpg/S.gpg-agent"; do
        [[ $path == "$HOME/"* && -S $path && $(realpath "$path") == "$path" ]]
    done
    for record in "${records[@]}"; do
        [[ $(stat -c %a "$record") == 600 ]]
        pid=$(jq -er .pid "$record")
        [[ /proc/$pid/exe -ef ./driver ]]
        jq -e --rawfile plan projected --rawfile err diagnostic --rawfile pub key.pub --rawfile argv "/proc/$pid/cmdline" \
            --rawfile env "/proc/$pid/environ" '
          [$plan,$err,$argv,$env] as $out |
          [.sessionId,.controlToken,.token // empty,($pub | split(" ")[1]),"canary-worker-key","worker-env-canary"] |
          all(.[]; . as $private | all($out[]; contains($private) | not))
        ' "$record" >/dev/null
    done
    [[ $(stat -c %a "$proxy/credentials") == 444 ]]
    [[ $(stat -c %a "$proxy/.generation") == 444 ]]
    SSH_AUTH_SOCK="${ssh#"$HOME"/}/agent.sock" timeout 4 ssh-add -l >/dev/null 2>&1
    timeout 4 gpg-connect-agent --raw-socket "${gpg#"$HOME"/}/S.gpg-agent" 'GETINFO restricted' /bye 2>/dev/null | grep -qx OK
    local status=0
    LANDO_HOST_PROXY_SOCKET="${proxy#"$HOME"/}/sock" LANDO_HOST_PROXY_CREDENTIALS_FILE="$proxy/credentials" \
        timeout 5 "$proxy/../lando" info > response 2>&1 || status=$?
    [[ $status == 1 ]]
    grep -q allowlist response
}
check
# Replacing the extra socket after approval must not expose the unrestricted agent.
mv "$GNUPGHOME/S.gpg-agent.extra" "$GNUPGHOME/saved-extra"
ln -s S.gpg-agent "$GNUPGHOME/S.gpg-agent.extra"
reply=$(timeout 4 gpg-connect-agent --raw-socket "${gpg#"$HOME"/}/S.gpg-agent" 'GETINFO restricted' /bye 2>/dev/null || :)
[[ -z $reply ]]
mv -T "$GNUPGHOME/saved-extra" "$GNUPGHOME/S.gpg-agent.extra"
check
jq 'del(.events)' projected > topology
jq '.root += "/other"' topology > foreign
[[ $(configure topology) == 200 && $(configure foreign) == 503 ]]
cp projected initial
cp "$proxy/.generation" generation
mounted=$(bindings)
before=$(pids)
start
[[ $(pids) == "$before" ]]
clients=()
for _ in {1..8}; do
    SSH_AUTH_SOCK="${ssh#"$HOME"/}/agent.sock" timeout 5 ssh-add -l >/dev/null 2>&1 &
    clients+=("$!")
done
for client in "${clients[@]}"; do wait "$client"; done
for record in "${records[@]}"; do
    pid=$(jq -er .pid "$record")
    [[ /proc/$pid/exe -ef ./driver ]]
    kill -KILL "$pid"
    timeout 5 tail --pid="$pid" -s .02 -f /dev/null
    start
    [[ $(jq -er .pid "$record") != "$pid" && $(bindings) == "$mounted" ]]
    cmp -s generation "$proxy/.generation"
    cmp -s initial projected
    check
done
before=$(pids)
chmod 400 "${records[0]}"
start
[[ $(pids) == "$before" ]]
chmod 600 "${records[0]}"
old_proxy=$(jq -er .pid "${records[0]}")
cp "${records[0]}" saved-record
jq '.sessionId="foreign-session-canary"' saved-record > "${records[0]}"
start
[[ $(jq -er .pid "${records[0]}") != "$old_proxy" && $(bindings) == "$mounted" ]]
timeout 5 tail --pid="$old_proxy" -s .02 -f /dev/null
rm saved-record
for relay_record in "${records[@]:1}"; do
    cp "$relay_record" saved-relay
    jq '.sessionId="foreign-session-canary"' saved-relay > "$relay_record"
    cp "$relay_record" foreign-relay
    if ./driver start-workers < case > projected 2> diagnostic; then exit 1; fi
    cmp -s "$relay_record" foreign-relay
    kill -0 "$(jq -er .pid "$relay_record")"
    mv saved-relay "$relay_record"
done
start
check
./driver stop-workers < case
[[ $(bindings) == "$mounted" && ! -e $proxy/credentials && ! -S $proxy/sock && ! -S $ssh/agent.sock && ! -S $gpg/S.gpg-agent ]]
jq '.helper_digest="wrong-digest"' case > invalid
if ./driver start-workers < invalid > projected 2> diagnostic; then exit 1; fi
grep -q 'WorkerError.Delivery' diagnostic
[[ ! -S $ssh/agent.sock && ! -S $gpg/S.gpg-agent && ! -e ${records[1]} && ! -e ${records[2]} ]]
start
cmp -s initial projected
check
mkdir -m 700 run/tunnels run/misplaced
cp "${records[0]}" run/misplaced/worker.json
printf 'unrelated\n' > run/tunnels/worker.json
if ./driver stop-all-workers "$HOME"; then exit 1; fi
[[ -s run/misplaced/worker.json && -s run/tunnels/worker.json ]]
[[ $(bindings) == "$mounted" && ! -e $proxy/credentials && ! -S $proxy/sock && ! -S $ssh/agent.sock && ! -S $gpg/S.gpg-agent ]]
for record in "${records[@]}"; do [[ ! -e $record ]]; done
rm run/{misplaced,tunnels}/worker.json
rmdir run/{misplaced,tunnels}
start
./driver stop-all-workers "$HOME"
./driver stop-all-workers "$HOME"
for record in "${records[@]}"; do [[ ! -e $record ]]; done
start
cmp -s initial projected
./driver retire-workers < case
[[ -z $(find run -mindepth 1 -print -quit) ]]
echo 'Worker sessions: warm reuse, parallel SSH, restricted GPG, Go client, refresh, recovery, privacy, rollback, stop and retirement passed'
