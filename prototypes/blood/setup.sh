#!/usr/bin/env bash
# Blood v0.0.26, anomalyco/blood commit 5e39bf1df33b6f948a10ad29dc8060682bf0233d.
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }

[[ $(uname -sm) == "Linux x86_64" ]] || fail "This installer supports Linux x86-64 only."
info=$(clang --version) || fail "Put Clang 16 or newer on PATH as clang."
[[ $info =~ clang[[:space:]]version[[:space:]]([0-9]+) ]] && (( BASH_REMATCH[1] >= 16 )) ||
  fail "Clang 16 or newer is required."

local_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)/.local
dest=$local_dir/blood
[[ ! -L $local_dir ]] || fail "Refusing a symlinked .local directory."
[[ ! -e $dest && ! -L $dest ]] || fail "Refusing to overwrite $dest."
mkdir -p -- "$local_dir"
stage=$(mktemp -d "$local_dir/setup.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT

printf '#include <stdio.h>\nint main(void) { return 0; }\n' |
  clang -x c - -o "$stage/probe" || fail "Clang needs working C headers and a linker."

archive=$stage/release.tar.gz
if [[ -n ${BLOOD_ARCHIVE:-} ]]; then
  [[ -f $BLOOD_ARCHIVE ]] || fail "BLOOD_ARCHIVE must name a regular file."
  cp -- "$BLOOD_ARCHIVE" "$archive"
else
  curl -q --fail --show-error --silent --location --proto '=https' --output "$archive" \
    https://github.com/anomalyco/blood/releases/download/v0.0.26/blood-0.0.26-linux-x86_64.tar.gz
fi
digest=48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6
actual=$(sha256sum < "$archive")
[[ ${actual%% *} == "$digest" ]] || fail "Blood archive SHA-256 mismatch."

# Keep the full release, including the standard library and all license notices.
mkdir "$stage/toolchain"
tar --no-same-owner -xzf "$archive" -C "$stage/toolchain"
"$stage/toolchain/blood" --version
# Verify the exact Git revision and package content pin before installing.
cd -- "$(dirname -- "$0")"
./plugin/prepare.sh --fetch
lock=$(sha256sum package.lock)
"$stage/toolchain/blood" pkg fetch
[[ $(sha256sum package.lock) == "$lock" ]] || fail "Unexpected package.lock change."
mv -T -- "$stage/toolchain" "$dest"
printf 'Installed %s\n' "$dest/blood"
