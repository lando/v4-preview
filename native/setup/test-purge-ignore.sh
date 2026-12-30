#!/usr/bin/env bash
set -euo pipefail
native=$(realpath "${1:-dist/lando}")
root=$(mktemp -d "${TMPDIR:-/tmp}/ignore.XXXXXX")
trap 'rm -r -- "$root"' EXIT
mkdir "$root/fake"
printf '#!/bin/sh\nexit 1\n' >"$root/fake/sudo"
chmod 700 "$root/fake/sudo"
hash() { sha256sum | cut -d' ' -f1; }
for kind in empty separator surrounded edited foreign symlink parent-link config-link readonly unsafe-ancestor; do
    home=$root/$kind/home
    data=$home/.local/share/lando
    mkdir -p "$data" "$home/rules" "$home/.config/git"
    printf 'personal\n' >"$home/.config/git/ignore"
    printf '[core]\n excludesFile = ~/rules/custom\n' >"$home/.gitconfig"
    file=$home/rules/custom
    owner=$(printf %s "$data" | hash)
    if [[ $kind == foreign ]]; then owner=$(printf %s "$root/other" | hash); fi
    sep=
    if [[ $kind == separator || $kind == surrounded ]]; then sep=$'\n'; fi
    digest=$(printf '%s%s.lando.local.yml\n' "$owner" "$sep" | hash)
    printf '%s' "${sep:+keep}" >"$root/expected"
    cp "$root/expected" "$file"
    printf '%s# >>> LANDO4 gitignore %s %s >>>\n.lando.local.yml\n# <<< LANDO4 gitignore <<<\n' \
        "$sep" "$owner" "$digest" >>"$file"
    chmod 640 "$file"
    outcome=skipped
    case $kind in
        empty|separator) outcome=completed ;;
        surrounded)
            printf '\r\nkeep too' >>"$file"
            printf '\n\r\nkeep too' >>"$root/expected"
            outcome=completed ;;
        edited) sed -i 's/\.local/.edited/' "$file"; outcome=manual ;;
        foreign) outcome=manual ;;
        symlink) mv "$file" "$home/target"; ln -s ../target "$file" ;;
        parent-link) mv "$home/rules" "$home/target"; ln -s target "$home/rules" ;;
        config-link) mv "$home/.gitconfig" "$home/source"; ln -s source "$home/.gitconfig" ;;
        readonly) chmod 400 "$file" ;;
        unsafe-ancestor) chmod 777 "$root/$kind" ;;
    esac
    if [[ $outcome != completed ]]; then cp "$file" "$root/expected"; fi
    before=$(stat -Lc '%d:%i' "$file")
    (cd "$home"; exec env -i HOME="$home" PATH="$root/fake:/usr/bin:/bin" LANDO_TELEMETRY=0 \
        "$native" uninstall --purge --yes --format=json) >"$root/result"
    jq -e --arg outcome "$outcome" '.ok and any(.result.steps[]; .id=="git-global-ignore" and .outcome==$outcome)' \
        "$root/result" >/dev/null
    cmp "$file" "$root/expected"
    cmp "$home/.config/git/ignore" <(printf 'personal\n')
    if [[ $outcome == completed ]]; then
        [[ $(stat -Lc '%d:%i' "$file") != "$before" && $(stat -c %a "$file") == 640 ]]
    else
        [[ $(stat -Lc '%d:%i' "$file") == "$before" ]]
    fi
done
echo "Purge preserved Git excludes bytes, modes and unowned files"
