#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
toolchain=$PWD/.local/blood
blood=$toolchain/blood
[[ -x $blood ]] || { echo 'Run ./setup.sh first.' >&2; exit 1; }
[[ $("$blood" --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26." >&2; exit 1; }
if [[ $(uname -s) == Linux ]]; then bash sdk/runtime/build-product.sh; fi
python3 configure.py
"$blood" --frozen check
mkdir -p dist/licenses/blood
"$blood" --frozen build lando.main --release -o dist/lando
cp "$toolchain"/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} dist/licenses/blood/
mkdir -p dist/licenses/mbedtls
cp .local/fetch/LICENSE dist/licenses/mbedtls/
cp .local/fetch/tf-psa-crypto/LICENSE dist/licenses/mbedtls/TF-PSA-Crypto-LICENSE
python3 -c 'from doctor_source import install_doctor_notice; from pathlib import Path; install_doctor_notice(Path.cwd(), Path("dist/licenses/llhttp"))'
wc -c dist/lando
