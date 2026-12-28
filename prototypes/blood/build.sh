#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

toolchain=$PWD/.local/blood
blood=$toolchain/blood
[[ -x "$blood" ]] || { echo "Run ./setup.sh first." >&2; exit 1; }
[[ $("$blood" --version) == "blood 0.0.26 "* ]] || { echo "Expected Blood 0.0.26." >&2; exit 1; }
if [[ ! -f ../../core/src/cli/generated/bundled-command-descriptors.ts ]]; then
  echo "Generate Lando's command catalog first. See README.md under Build." >&2
  exit 1
fi
(
  cd "$toolchain"
  sha256sum --check --strict <<'SUMS'
b1fe69afe2f6fe0884efc8936dab69bbdf3a319b3828a965ee1304fbd6a60021  LICENSE
0920dac6e3c806e9d752e8ce3a78fa1b67db77ad0dd921880f85cd349963d9d5  THIRD-PARTY-NOTICES.md
e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96  UNICODE-LICENSE.txt
SUMS
)
sh completion/prepare.sh
./plugin/prepare.sh
"$blood" --frozen check
mkdir -p dist/licenses/blood
cp "$toolchain"/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} dist/licenses/blood/
cp plugin/QUICKJS-LICENSE dist/licenses/
"$blood" --frozen build lando.main --release -o dist/lando-blood
wc -c dist/lando-blood
