# shellcheck shell=bash
# Sourced by the live checks. Removes their temp folders on exit, also after a failure. A folder whose
# runtime still answers is kept: its processes would lose their files.
remove_scratch() {
    local folder socket
    for folder; do
        socket=$(find "$folder" -name podman.sock -type s -print -quit)
        if [[ -n $socket ]]; then
            printf 'Kept %s: its runtime still runs.\n' "$folder" >&2
            continue
        fi
        # Container storage holds files of mapped users, which only their namespace may remove.
        rm -rf -- "$folder" 2>/dev/null || unshare --map-auto --map-root-user rm -rf -- "$folder"
    done
}
