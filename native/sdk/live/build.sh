#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
blood=$PWD/.local/blood/blood
out=$PWD/dist/sdk-live
# Blood requires the executable to own the FFI grants. Stage a separate
# composition root; never compile operator-supplied targets into lando.
stage=$(mktemp -d "${TMPDIR:-/tmp}/sdk-live.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp -a workspace.blood package.lock cli discovery engineapi plan provider support sdk platform ui "$stage/"
mkdir "$stage/.local"
for member in .local/*; do
    [[ $member == .local/blood || ! -d $member ]] || cp -a "$member" "$stage/.local/"
done
cd "$stage"
sed -i '/^pub fn main()/,$d' cli/main.blood
cp sdk/live/main.blood.in cli/live.blood
sed -i '/^    caps:/s/\.Tty]/.Tty, .Net, .Random, .Clock]/; /^    deps:/a\
        Dep { name: "sdk_exec", caps: [.Fs, .Net, .Random, .Stdio, .Env] }\
        Dep { name: "plan", caps: [] }\
        Dep { name: "provider_runtime", caps: [.Fs, .Net, .Random] }\
        Dep { name: "engineapi", caps: [.Net] }' cli/package.blood
"$blood" --frozen build lando.main --release -o "$out"
