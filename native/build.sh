#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
toolchain=$PWD/.local/blood
blood=$toolchain/blood
[[ -x $blood ]] || { echo 'Run ./setup.sh first.' >&2; exit 1; }
[[ $("$blood" --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26." >&2; exit 1; }
if [[ ! -f ../core/container-helper/dist/linux-x64/lando-container-helper && ${LANDO_NATIVE_WITHOUT_HELPER:-} != 1 ]]; then
    echo 'The container helper is not built, so this lando could not start any app.' >&2
    echo 'Run `bun run scripts/bootstrap-container-helper.ts` from the repository root.' >&2
    exit 1
fi
if [[ $(uname -s) == Linux ]]; then bash sdk/runtime/build-product.sh; fi
python3 configure.py
"$blood" --frozen check
mkdir -p dist/licenses/blood
"$blood" --frozen build lando.main --release -o dist/lando
cp "$toolchain"/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} dist/licenses/blood/
python3 -B -c 'from fetch.stage import install_notices; from pathlib import Path; install_notices(Path.cwd(), Path("dist/licenses"))'
wc -c dist/lando
