#!/usr/bin/env bash
# Live Linux differential. Use the reference setup (including Git integration)
# and real provider state, never a prepared native home or the host's sudo.
set -euo pipefail
. "$(dirname -- "$0")/scratch.sh"
native=$(realpath "${1:-dist/lando}")
reference=$(realpath "${2:-$HOME/projects/core4-worktrees/ts-oracle-main/core/dist/lando}")
root=$(mktemp -d "${TMPDIR:-/tmp}/ref-purge.XXXXXX")
mkdir "$root/fake"
printf '#!/bin/sh\nexit 1\n' >"$root/fake/sudo"
chmod 700 "$root/fake/sudo"
run() {
    local home=$1
    shift
    (cd "$home/apps/${app:-db}" && exec env -i HOME="$home" PATH="$root/fake:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 TERM=dumb LANG=C.UTF-8 "$@")
}
data=.local/share/lando
socket=$data/runtime/run/podman.sock
api() { curl -qfsS --max-time 15 --unix-socket "$home/$socket" "$@"; }
cleanup() {
    for target in "$root/a" "$root/b"; do
        if [[ -S $target/$socket ]]; then
            run "$target" "$reference" uninstall --purge --yes >"$target.cleanup" || true
        fi
    done
    remove_scratch "$root"
}
trap cleanup EXIT
preview() {
    local code=0
    run "$home" "$1" uninstall "${@:3}" >"$2" 2>&1 || code=$?
    [[ $code == 1 ]]
}
port=$((41000 + RANDOM % 18000))
for name in a b; do
    home=$root/$name
    mkdir -m700 "$home"
    mkdir -p "$home/apps/db" "$home/apps/old" "$home/.config/other"
    echo personal >"$home/user-file"
    echo personal >"$home/.config/other/y"
    echo project >"$home/apps/db/user.txt"
    printf 'name: previous\nservices:\n  data:\n    type: redis\n' >"$home/apps/old/.lando.yml"
    cat >"$home/apps/db/.lando.yml" <<'YAML'
name: pdb
services:
  data:
    type: redis
  web:
    type: node:22
    command: sleep infinity
YAML
    run "$home" "$reference" setup --provider=lando --skip-install-ca --skip-proxy \
        --skip-shell-integration --no-interactive --yes >"$home.setup"
    printf 'router:\n  httpPort: %d\n  httpsPort: %d\n' "$port" "$((port+1))" >>"$home/.config/lando/config.yml"
    port=$((port+2))
    file=$home/.config/git/ignore
    { printf 'before\r\n'; cat "$file"; printf 'after'; } >"$file.new"
    chmod 640 "$file.new"
    mv "$file.new" "$file"
    app=old run "$home" "$reference" start --format=json >"$home.old"
    app=old run "$home" "$reference" destroy --keep-data --yes --format=json >"$home.destroy"
    api --json '{"Name":"handmade"}' http://localhost/v1.44/volumes/create >"$home.volume"
    api --json '{"name":"handmade-pod","no_infra":true}' http://localhost/v6.0.0/libpod/pods/create >"$home.pod"
    api --json '{"Image":"docker.io/library/redis:8","Cmd":["sleep","1800"]}' \
        'http://localhost/v1.44/containers/create?name=handmade' >"$home.container"
    api -X POST http://localhost/v1.44/containers/handmade/start
    run "$home" "$reference" start --format=json >"$home.start"
    api http://localhost/v6.0.0/libpod/volumes/json | jq -e \
        'any(.[]; .Name == "handmade") and any(.[]; .Name | startswith("lando-previous--"))'
    sha256sum "$home/$data/plugin-state/@lando/provider-lando/applied-plans/"*.json \
        "$file" "$home/user-file" "$home/.config/other/y" "$home/apps/db/user.txt" >"$home.sha"
    preview "$reference" "$home.ref"
    preview "$native" "$home.nat"
    cmp "$home.ref" "$home.nat"
    preview "$reference" "$home.ref" --purge
    preview "$native" "$home.nat" --purge
    diff -u <(grep -E '^- (docker|podman|lando) \(' "$home.ref") <(grep -E '^- (docker|podman|lando) \(' "$home.nat")
    for cli in "$reference" "$native"; do
        run "$home" "$cli" uninstall --purge --dry-run --format=json >"$home.preview"
        jq -e '.result | (.engines | length) == 3 and .engines[-1].inspection.counts.pod == 1 and
            any(.steps[]; .id == "git-global-ignore" and .status == "owned")' "$home.preview"
        jq -S '.result.engines' "$home.preview" >"$home.counts"
        if [[ $cli == "$reference" ]]; then cp "$home.counts" "$home.expected"; else cmp "$home.expected" "$home.counts"; fi
    done
    sha256sum --check "$home.sha"
done
for name in a b; do
    home=$root/$name
    cli=$native
    if [[ $name == b ]]; then cli=$reference; fi
    for mode in default keep-data purge; do
        flags=()
        if [[ $mode != default ]]; then flags+=("--$mode"); fi
        run "$home" "$cli" uninstall "${flags[@]}" --yes --format=json >"$home.$mode"
        jq -e '.ok and (.result.failed == false)' "$home.$mode"
        jq -S '.result | [.mode, [.steps[] | [.id,.status,.outcome,.destructive]]]' "$home.$mode" >"$home.$mode.steps"
        if [[ $mode != purge ]]; then sha256sum --check "$home.sha"; fi
    done
    [[ ! -e $home/$data && ! -e $home/.cache/lando && ! -e $home/.config/lando ]]
    cmp <(printf 'before\r\nafter') "$home/.config/git/ignore"
    [[ $(stat -c %a "$home/.config/git/ignore") == 640 ]]
    grep -E '/(user-file|other/y|db/user.txt)$' "$home.sha" | sha256sum --check
    find "$home" -printf '%m %y %P\n' | LC_ALL=C sort >"$home.tree"
    if [[ $name == a ]]; then
        sha256sum --check "$root/b.sha"
        home=$root/b api http://localhost/v1.44/containers/handmade/json | jq -e '.State.Running'
    fi
done
for result in default.steps keep-data.steps purge.steps tree; do diff -u "$root/a.$result" "$root/b.$result"; done
echo "Reference setup, private leftovers, engine previews, uninstall steps and residual trees passed"
