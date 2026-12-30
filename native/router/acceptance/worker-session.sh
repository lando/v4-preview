#!/usr/bin/env bash
set -euo pipefail
trap 'echo "Worker check failed at line $LINENO" >&2' ERR
[[ $SSH_AUTH_SOCK == "$HOME/agent" && $GNUPGHOME == "$HOME/gpg" && -x $HOME/driver ]]
umask 077
mkdir "$GNUPGHOME"
gpg --batch --no-autostart --check-trustdb >/dev/null 2>&1
ssh-keygen -q -t ed25519 -N '' -C worker-key-canary -f "$HOME/key" >/dev/null 2>&1
ssh-add "$HOME/key" >/dev/null 2>&1
jq -c --arg h "$HOME" --arg helper "$1" --arg digest "$(sha256sum < "$1" | cut -d' ' -f1)" '
    .root=$h | .services.web.extensions["@lando/core/gpg-agent"]={forward:true} |
    .services.web.environment.LANDO_HOST_PROXY_TOKEN="worker-env-canary" |
    {plan:., home:$h, data_root:$h, helper_path:$helper, helper_digest:$digest,
     ssh_host:true, gpg_forward:true, gpg_socket:($h+"/gpg/S.gpg-agent.extra")}
' plan/fixtures/hugo.json > "$HOME/case"
cd "$HOME"
systemd-socket-activate --fdname=std:extra -l "$GNUPGHOME/S.gpg-agent" \
    -l "$GNUPGHOME/S.gpg-agent.extra" gpg-agent --supervised --homedir "$GNUPGHOME" >/dev/null 2>&1 &
agent=$!
cleanup() {
    if [[ -f saved-record ]]; then mv saved-record "$proxy/../worker.json"; fi
    ./driver retire-workers < case || echo "Worker cleanup failed" >&2
    kill "$agent" 2>/dev/null || :
    wait "$agent" || :
}
trap cleanup EXIT
until [[ -S $GNUPGHOME/S.gpg-agent.extra ]]; do
    (( SECONDS < 5 )) || exit 1
    sleep .01
done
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
        curl -qs --max-time 5 --unix-socket "$proxy/sock" --header @- --data-binary "@$1" \
            --output /dev/null --write-out '%{http_code}' http://localhost/_lando/host-proxy/configure
}
check() {
    local record pid
    for record in "${records[@]}"; do
        [[ $(stat -c %a "$record") == 600 ]]
        pid=$(jq -er .pid "$record")
        [[ /proc/$pid/exe -ef ./driver ]]
        jq -e --rawfile plan projected --rawfile err diagnostic --rawfile pub key.pub --rawfile argv "/proc/$pid/cmdline" \
            --rawfile env "/proc/$pid/environ" '
          [$plan,$err,$argv,$env] as $out |
          [.sessionId,.controlToken,.token // empty,($pub | split(" ")[1]),"worker-key-canary","worker-env-canary"] |
          all(.[]; . as $private | all($out[]; contains($private) | not))
        ' "$record" >/dev/null
    done
    [[ $(stat -c %a "$proxy/credentials") == 444 ]]
    [[ $(stat -c %a "$proxy/.generation") == 444 ]]
    SSH_AUTH_SOCK="$ssh/agent.sock" timeout 4 ssh-add -l >/dev/null 2>&1
    timeout 4 gpg-connect-agent --raw-socket "$gpg/S.gpg-agent" 'GETINFO restricted' /bye 2>/dev/null | grep -qx OK
    local status=0
    LANDO_HOST_PROXY_SOCKET="$proxy/sock" LANDO_HOST_PROXY_CREDENTIALS_FILE="$proxy/credentials" \
        timeout 5 "$proxy/../lando" info > response 2>&1 || status=$?
    [[ $status == 1 ]]
    grep -q allowlist response
}
check
# Replacing the extra socket after approval must not expose the unrestricted agent.
mv "$GNUPGHOME/S.gpg-agent.extra" "$GNUPGHOME/saved-extra"
ln -s S.gpg-agent "$GNUPGHOME/S.gpg-agent.extra"
reply=$(timeout 4 gpg-connect-agent --raw-socket "$gpg/S.gpg-agent" 'GETINFO restricted' /bye 2>/dev/null || :)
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
    SSH_AUTH_SOCK="$ssh/agent.sock" timeout 5 ssh-add -l >/dev/null 2>&1 &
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
cp "${records[0]}" saved-record
chmod 400 "${records[0]}"
if ./driver start-workers < case > projected 2> diagnostic; then exit 1; fi
chmod 600 "${records[0]}"
before=$(pids)
jq '.sessionId="foreign-session-canary"' saved-record > "${records[0]}"
if ./driver start-workers < case > projected 2> diagnostic; then exit 1; fi
mv saved-record "${records[0]}"
[[ $(pids) == "$before" ]]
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
