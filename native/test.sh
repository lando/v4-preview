#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if [[ ! -f ../core/container-helper/dist/linux-x64/lando-container-helper ]]; then
    echo 'NOTE: the container helper is not built; testing a lando that cannot start apps.' >&2
    export LANDO_NATIVE_WITHOUT_HELPER=1
fi
./build.sh
clang -std=c11 -Wall -Wextra -Werror -DLANDO_TEST_PRIVATE_WRITE \
    state/test-private-write.c state/private_write.c -o .local/test-private-write
.local/test-private-write
clang -std=gnu11 -Wall -Wextra -Werror cli/test-signals.c cli/signals.c -o .local/test-signals
.local/test-signals
if [[ -f .local/cross/ready ]]; then python3 -B platform/cross.py check
else echo 'NOTE: C sources were not checked for the other targets. Run `python3 -B platform/cross.py setup` once.' >&2; fi
.local/blood/blood --frozen lint
BLOOD_NO_VERDICT_CACHE=1 .local/blood/blood --frozen test --release
python3 -B trust/test-review.py dist/lando
.local/blood/blood --frozen build setupcaller.main --release -o dist/setupcaller
bash setup/test-runtime.sh
python3 -B engineapi/test.py
if [[ $(uname -s) == Linux ]]; then
    .local/blood/blood --frozen build router_driver.main --release -o .local/router-worker-driver
    bash router/acceptance/worker-recovery.sh .local/router-worker-driver "${TMPDIR:-/tmp}"
    reference=()
    if [[ -n ${LANDO_SETUP_REFERENCE:-} ]]; then reference=("$LANDO_SETUP_REFERENCE"); fi
    bash setup/test-sudo-pty.sh "${reference[@]}"
    if [[ ${#reference[@]} != 0 ]]; then bash setup/test-setup-order.sh "${reference[@]}"; fi
    if [[ ${LANDO_TEST_HOST_UNDO:-} == 1 ]]; then bash setup/test-user-manager.sh "${LANDO_SETUP_MIRROR:?the user manager fixture needs a source mirror}"; fi
    if [[ -n ${LANDO_SETUP_MIRROR:-} ]]; then
        bash setup/test-setup-purge.sh "$LANDO_SETUP_MIRROR"
        if [[ ${LANDO_TEST_SETUP_RECOVERY:-} == 1 ]]; then
            bash setup/test-setup-recovery.sh "$LANDO_SETUP_MIRROR"
        fi
    else
        printf '%s\n' 'Offline setup-to-purge comparison needs LANDO_SETUP_MIRROR.'
    fi
    bash setup/test-install.sh "$PWD/dist/lando"
    bash test-remote.sh "$PWD/dist/lando"
    python3 -B -m unittest fetch.test_release
    python3 -B provider/runtime/test-gc.py dist/lando
    python3 -B -m acquire.test_plugins dist/lando
fi
.local/blood/blood --frozen build landofile_cli.main --release -o dist/landofile
python3 -B provider/runtime/test-request-trace.py
python3 -B provider/runtime/test.py --with-request-selection
python3 -B provider/runtime/test-selection.py dist/lando
python3 -B acceptance/oracle/corpus.py check dist/landofile
.local/blood/blood --frozen build planner_cli.main --release -o dist/planner
python3 -B acceptance/oracle/plans.py check dist/planner
python3 -B -m fetch.test
python3 -B -m unittest acquire.test acquire.test_npm acquire.test_git
python3 -B test-maintenance.py dist/lando
if [[ $(uname -s) == Linux ]]; then bash setup/test-purge-ignore.sh dist/lando; fi
python3 -B acceptance/oracle/cli.py check dist/lando
python3 -B acceptance/oracle/service_types.py check dist/lando
python3 -B test-command-frames.py dist/lando
if [[ $(uname -s) == Linux ]]; then python3 -B test-global-config.py dist/lando; fi
python3 smoke.py "$@"
python3 test-cli-diff.py "$@"
python3 test-cli-signals.py "$@"
python3 test-cli-measure.py "$@"
python3 test-authored.py "$@"
python3 test-lint.py "$@"
python3 test-recipes.py "$@"
if [[ $(uname -s) == Linux ]]; then
    python3 -B acceptance/oracle/doctor.py check dist/lando
    python3 -B acceptance/oracle/doctor-privacy.py dist/lando
    python3 -B acceptance/oracle/doctor-write-access.py dist/lando dist/setupcaller
    if [[ $(uname -m) == x86_64 && ${LANDO_BUILD_SDK_ENGINE:-on} != off ]]; then
        python3 -B sdk/test/native_plugins.py dist/lando
        python3 -B -m sdk.test.installed_plans dist/lando
        python3 -B -m sdk.test.consent dist/lando
        python3 -B -m sdk.test.author dist/lando
        python3 -B -m sdk.test.ports dist/lando
        clang -O2 sdk/runtime/test-worker.c cli/raw_observation.c -o .local/test-sdk-worker
        .local/test-sdk-worker
    fi
    python3 -B acceptance/oracle/init.py check dist/lando
    python3 -B acceptance/oracle/migrate.py dist/lando
    python3 -B -m acceptance.oracle.translate_detect dist/lando
    python3 -B -m acceptance.oracle.translate_layers dist/lando
    python3 -B -m acceptance.oracle.translate_recovery dist/lando
    python3 -B acceptance/oracle/init-skills.py dist/lando
    python3 -B acceptance/oracle/init-terminal.py dist/lando
    python3 -B acceptance/oracle/init-recovery.py dist/lando
    python3 -B test-create-hugo.py
    python3 -B test-init-empty.py
    python3 -B test-stock-publication.py --native
else
    printf "%s\n" "Skipped native template publication fixtures on non-Linux host (Linux publisher required)."
fi
python3 test-routing.py
python3 test-global.py
python3 -B test-cache.py "$@"
