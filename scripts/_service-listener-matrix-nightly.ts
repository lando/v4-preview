import { setupBunSteps } from "./_bun-workflow.ts";
import { CONTAINER_HELPER_JOB_ID, containerHelperDownloadStep } from "./_container-helper-workflow.ts";
import { isolateLandoRootsStep } from "./_lando-roots-workflow.ts";
import { pinnedAction } from "./action-pins.ts";
import { landoManagedPodmanTeardownCommands, linuxGuideE2eProviderSetupSteps } from "./build-ci-workflow.ts";
import { LINUX_X64_TEST_RUNNER } from "./ci-platforms.ts";
import { testSelectionCommand } from "./test-selections.ts";

export const serviceListenerMatrixNightlyJob = `
  service-listener-matrix-linux-x64:
    needs: [${CONTAINER_HELPER_JOB_ID}, runtime-bundle-linux-x64]
    runs-on: ${LINUX_X64_TEST_RUNNER}
    timeout-minutes: 120
    env:
      LANDO_TEST_LISTENER_MATRIX_STRICT: "1"
      LANDO_TEST_LISTENER_MATRIX_MSSQL: "1"
      LANDO_TEST_MINIO_IMAGE: localhost/lando-listener-minio:matrix-qa
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${isolateLandoRootsStep}

${setupBunSteps}

${containerHelperDownloadStep}

      - name: Regenerate derived sources
        run: bun run codegen

      - name: Compile current matrix CLI
        run: |
          mkdir -p dist
          bun run --filter='@lando/core' build:manifest
          VERSION=$(git describe --tags --always --dirty 2>/dev/null || echo "0.0.0-dev")
          bun run scripts/build-compiled-binary.ts --target bun-linux-x64 --outfile ./dist/lando --version "$VERSION" --minify --sourcemap=external
          bun run scripts/sanitize-compiled-binary.ts ./dist/lando
          ./dist/lando --version
          echo "LANDO_SCENARIO_E2E_BINARY=$GITHUB_WORKSPACE/dist/lando" >> "$GITHUB_ENV"

${linuxGuideE2eProviderSetupSteps}

      - name: Build test-only pinned MinIO BYO image
        run: bun scripts/build-service-listener-qa-image.ts "$LANDO_TEST_MINIO_IMAGE"

      - name: Require complete serial listener matrix
        shell: bash
        run: |
          set -euo pipefail
          ${testSelectionCommand("nightly-listener-matrix")} 2>&1 | tee "$RUNNER_TEMP/listener-matrix.log"
          grep -E '^SERVICE_LISTENER_MATRIX completed=([1-9][0-9]*)/\\1 cases=.+$' "$RUNNER_TEMP/listener-matrix.log"

      - name: Teardown Lando runtime
        if: always()
        run: |
          dist/lando poweroff || true
${landoManagedPodmanTeardownCommands}

      - name: Upload listener matrix diagnostics
        if: always()
        uses: ${pinnedAction("actions/upload-artifact")}
        with:
          name: service-listener-matrix-linux-x64
          path: |
            \${{ runner.temp }}/listener-matrix.log
            provider-diagnostics
          if-no-files-found: warn
          retention-days: 7`;
