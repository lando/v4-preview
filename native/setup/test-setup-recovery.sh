#!/usr/bin/env bash
set -euo pipefail
umask 022
cd -- "$(dirname -- "$0")/.."
. setup/scratch.sh
mirror=${1:?pass a verified setup source-cache mirror}
first=${2:-1}
[[ $first =~ ^[1-9][0-9]*$ ]]
# LANDO_SETUP_SCRATCH names a folder that keeps the captures.
summary=$(mktemp -d "${LANDO_SETUP_SCRATCH:-/tmp}/setup-recovery.XXXXXXXX")
root=$(mktemp -d /tmp/setup-recovery.XXXXXXXX)
binary=$PWD/dist/lando
shim=$summary/checkpoint.so
clang -Wall -Wextra -Werror -shared -fPIC setup/test-write-boundaries.c -ldl -o "$shim"
mkdir "$root/bin"
for tool in sudo loginctl update-ca-certificates nft sysctl; do
    printf '#!/bin/sh\nprintf "unexpected host command\\n" >> "$HOME/privileged.log"\nexit 99\n' > "$root/bin/$tool"
    chmod 0700 "$root/bin/$tool"
done
printf '#!/bin/sh\nprintf "missing\\n"\n' > "$root/bin/powershell.exe"
chmod 0700 "$root/bin/powershell.exe"

run() {
    env -i HOME="$home" PATH="$root/bin:/usr/bin:/bin:/usr/sbin:/sbin" USER="$(id -un)" TERM=dumb \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 \
        HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1 "$@"
}
new_home() {
    home="$root/$1"
    mkdir -m 0700 "$home"
    mkdir -p "$home/.cache/lando"
    cp -a --reflink=auto -- "$mirror/sources" "$home/.cache/lando/sources"
    data="$home/.local/share/lando"
    ca="$home/.local/share/mkcert"
}
stop() {
    if [[ -S ${data:-}/runtime/run/podman.sock ]]; then run "$PWD/dist/setupcaller" shutdown; fi
}
cleanup() {
    stop
    remove_scratch "$root"
    if [[ -z ${LANDO_SETUP_SCRATCH:-} ]]; then remove_scratch "$summary"; fi
}
retire_home() {
    stop
    [[ $home == "$root/"* && ! -S $data/runtime/run/podman.sock ]]
    remove_scratch "$home"
}
trap cleanup EXIT
flags=(setup --skip-install-ca --skip-proxy --skip-shell-integration --no-interactive --format=json)

snapshot() {
    local cert_public key_public
    python3 - "$home" <<'PY'
import hashlib
import json
import sys
from pathlib import Path

home = Path(sys.argv[1])
data = home / ".local/share/lando"
runtime = data / "runtime"
readiness = json.loads((data / "setup/readiness.json").read_bytes())
assert readiness["status"] == "ready"
del readiness["updatedAt"]
pid = readiness["runtimeService"].pop("pid")
launch = json.loads((runtime / "run/podman.pid.launch.json").read_bytes())
assert launch.pop("pid") == pid == int((runtime / "run/podman.pid").read_text())
assert Path(launch["env"]["XDG_RUNTIME_DIR"]).is_dir()
launch["env"]["XDG_RUNTIME_DIR"] = "<PRIVATE-RUNTIME>"
state = data / "plugin-state/@lando/provider-lando"
generation = json.loads((state / "runtime-generation.json").read_bytes())
boot, namespace = generation["data"].splitlines()
assert boot == Path("/proc/sys/kernel/random/boot_id").read_text().strip()
assert namespace.startswith("pid:[")
generation["data"] = "<BOOT-AND-PID-NAMESPACE>"
receipt = json.loads((state / "runtime-shutdown.json").read_bytes())
assert receipt["data"]["generation"] and receipt["data"]["bootId"] == boot
receipt["data"]["generation"] = "<GENERATION>"
print(json.dumps(readiness, sort_keys=True).replace(str(home), "<HOME>"))
print(json.dumps([launch, generation, receipt], sort_keys=True).replace(str(home), "<HOME>"))
for parent in (runtime / "bin", runtime / "config", runtime / "lib", data / "bin", data / "providers"):
    for path in sorted(parent.rglob("*")):
        if path.is_symlink():
            contents = str(path.readlink()).encode()
        elif path.is_file():
            contents = path.read_bytes().replace(bytes(home), b"<HOME>")
        else:
            continue
        print(path.relative_to(data), oct(path.lstat().st_mode), hashlib.sha256(contents).hexdigest())
for path in sorted((home / ".local/share/mkcert").iterdir()):
    print(path.name, oct(path.lstat().st_mode))
PY
    cert_public=$(openssl x509 -in "$ca/rootCA.pem" -pubkey -noout)
    key_public=$(openssl pkey -in "$ca/rootCA-key.pem" -pubout)
    [[ -n $cert_public && $cert_public == "$key_public" ]]
    [[ ! -e $home/privileged.log ]]
    [[ -z $(find "$data/runtime" -maxdepth 1 \( -name '.stage-*' -o -name 'bin.previous-*' \) -print) ]]
    [[ ! -e $ca/.lando-root-pending ]]
}

new_home control
run env LD_PRELOAD="$shim" LANDO_SETUP_CRASH_BINARY="$binary" "$binary" "${flags[@]}" \
    >"$summary/control.json" 2>"$summary/control.trace"
snapshot >"$summary/control.state"
retire_home
grep '^setup publication ' "$summary/control.trace" >"$summary/publications"
test "$(wc -l <"$summary/publications")" -ge "$first"
while read -r _ _ point operation path; do
    if (( point < first )); then continue; fi
    new_home "$point"
    status=0
    run env LD_PRELOAD="$shim" LANDO_SETUP_CRASH_BINARY="$binary" LANDO_SETUP_CRASH_AT="$point" \
        "$binary" "${flags[@]}" >"$summary/$point.interrupted.json" 2>"$summary/$point.trace" || status=$?
    test "$status" = 137
    if [[ $path == .cache/lando/sources/.leases/* ]]; then
        grep -qF "setup publication $point $operation .cache/lando/sources/.leases/" "$summary/$point.trace"
    else
        grep -qxF "setup publication $point $operation $path" "$summary/$point.trace"
    fi
    previous=
    if [[ -f $ca/rootCA.pem ]]; then previous=$(sha256sum "$ca/rootCA.pem"); fi
    run "$binary" "${flags[@]}" >"$summary/$point.recovered.json"
    if [[ -n $previous ]]; then sha256sum --status -c <<<"$previous"; fi
    snapshot >"$summary/$point.state"
    diff -u "$summary/control.state" "$summary/$point.state"
    retire_home
    printf 'Recovered after publication %s (%s %s)\n' "$point" "$operation" "$path"
done <"$summary/publications"
printf 'Setup recovery matches the uninterrupted installation.\n'
