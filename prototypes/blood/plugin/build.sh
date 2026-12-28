#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26." >&2; exit 1; }
./prepare.sh

# An extern service is wired at the program root. Build a separate root for
# this fixture so it also works without the Lando workspace and its catalog.
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
cp package.blood main.blood bridge.c "$stage/"
mkdir "$stage/.build"
cp .build/{bundle.h,quickjs.h,libquickjs.a} "$stage/.build/"
cat >> "$stage/main.blood" <<'BLOOD'

pub fn main() -> u8 needs { std.sys.Env, std.sys.Stdio } {
    provide { GreetingHost } { run(std.os.args()) }
}
BLOOD
(
  cd "$stage"
  blood --frozen check
  blood --frozen test
  blood --frozen lint
  blood --frozen build plugin.main --release -o plugin
)
mv -T "$stage/plugin" .build/plugin
./check.sh "$PWD/.build/plugin"
