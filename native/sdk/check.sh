#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
toolchain=$(dirname "$(realpath "$(command -v blood)")")
(cd "$toolchain" && sha256sum -c -) <<'EOF'
f6f1c44da629d35f7fc79dfb3fe16bbc4ed8aaeaba0877659229b579e2413f40  blood
b1fe69afe2f6fe0884efc8936dab69bbdf3a319b3828a965ee1304fbd6a60021  LICENSE
e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96  UNICODE-LICENSE.txt
0920dac6e3c806e9d752e8ce3a78fa1b67db77ad0dd921880f85cd349963d9d5  THIRD-PARTY-NOTICES.md
EOF
[[ $(blood --version) == "blood 0.0.26 "* ]] || exit 1
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage"/{sdk,probe}
cp ./*.blood "$stage/sdk/"
cp test/main.blood.in "$stage/probe/main.blood"
echo 'Workspace { toolchain: "0.0.26", members: ["sdk", "probe"] }' > "$stage/workspace.blood"
echo 'Package { name: "probe", caps: [.Env, .Stdio], deps: [Dep { name: "sdk", caps: [] }], entry: "probe.main" }' > "$stage/probe/package.blood"
(
    cd "$stage"
    blood --frozen check
    blood --frozen lint
    blood --frozen test
    blood --frozen build probe.main --release -o shipping
    python3 "$OLDPWD/pack.py" --fixtures > sdk/approved.blood
    cp "$OLDPWD/test/registry_tests.blood.in" sdk/registry_tests.blood
    blood --frozen lint
    blood --frozen test
    blood --frozen build probe.main --release -o runner
)
readelf -d "$stage/runner" | grep NEEDED
python3 -B check.py "$stage/runner"
