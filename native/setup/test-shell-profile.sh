#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
reference=${1:?pass the reference source worktree}
native=$PWD/dist/lando
caller=$PWD/dist/setupcaller
bun=$(command -v bun)
home=$(mktemp -d /tmp/opencode/bl-profile.XXXXXXXX)
mkdir "$home/fakes"
printf '#!/bin/sh\nexit 1\n' >"$home/fakes/sudo"
chmod 0700 "$home/fakes/sudo"
data="$home/.local/share/lando"

run() {
    env -i HOME="$home" SHELL=/bin/bash PATH="$home/fakes:/usr/bin:/bin:/usr/sbin:/sbin" \
        XDG_RUNTIME_DIR="/run/user/$(id -u)" LANDO_TELEMETRY=0 "$@"
}
trap 'run "$caller" shutdown' EXIT

oracle() {
    local profile=$1
    (
        cd -- "$reference"
        run env LANDO_SHELL_PROFILE="$profile" ORACLE_DATA="$data" ORACLE_EXE="$native" "$bun" -e '
            import { Effect } from "effect";
            import { layer } from "./engine/src/services/file-system.ts";
            import { installShellProfileBlock, landoShellenvBlock } from "./engine/src/host/shell-profile.ts";
            import { renderShellenv, shellProfileShellenvShell } from "./core/src/cli/commands/shellenv.ts";
            const { ORACLE_DATA, ORACLE_EXE, LANDO_SHELL_PROFILE } = process.env;
            const body = renderShellenv(shellProfileShellenvShell("linux", process.env), ORACLE_DATA, ORACLE_EXE);
            console.log(await Effect.runPromise(
                installShellProfileBlock(LANDO_SHELL_PROFILE, landoShellenvBlock(body), ORACLE_DATA)
                    .pipe(Effect.provide(layer))
            ));
        '
    )
}

apply() {
    run env "LANDO_SHELL_PROFILE=${1:-}" "$native" setup --skip-install-ca --skip-proxy --yes --format=json >/dev/null
}

compare() {
    cmp -- "$1" "$2"
    [[ $(stat -c %a "$1") == "$(stat -c %a "$2")" ]]
}

umask 027
profile="$home/.bashrc"
expected="$home/ref/bashrc"
apply
[[ $(oracle "$expected") == appended ]]
compare "$profile" "$expected"
original=$(stat -c '%i:%Y' "$profile")
apply
[[ $(oracle "$expected") == present && $(stat -c '%i:%Y' "$profile") == "$original" ]]
compare "$profile" "$expected"
printf 'Default Bash profile: missing file and unchanged rerun matched bytes and mode.\n'

for file in "$profile" "$expected"; do
    sed -i 's/_lando_shellenv_tail=.*/# edited Lando block/' "$file"
    printf '\n# user line outside the block\n' >>"$file"
    chmod 0604 "$file"
done
apply
[[ $(oracle "$expected") == refreshed ]]
compare "$profile" "$expected"
printf 'Edited block: refreshed in place, preserved surrounding bytes and mode.\n'

custom="$home/dotfiles/config.fish"
fish_expected="$home/ref/config.fish"
apply "$custom"
[[ $(oracle "$fish_expected") == appended ]]
compare "$custom" "$fish_expected"
printf '# >>> LANDO4 shellenv >>>\nuser-kept-bytes\n' >>"$custom"
printf '# >>> LANDO4 shellenv >>>\nuser-kept-bytes\n' >>"$fish_expected"
apply "$custom"
[[ $(oracle "$fish_expected") == malformed ]]
compare "$custom" "$fish_expected"
printf 'LANDO_SHELL_PROFILE: fish syntax and an unmatched marker matched the reference.\n'
