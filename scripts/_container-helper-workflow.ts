import { pinnedAction } from "./action-pins.ts";
/**
 * Shared workflow pieces for the in-container helper. One Linux job builds the
 * static Go helper with Lando itself (Docker provider, no host Go) and uploads
 * it; every job that compiles `lando` downloads it before embedding.
 */

import { setupBunSteps } from "./_bun-workflow.ts";
import { isolateLandoRootsStep } from "./_lando-roots-workflow.ts";
import { LINUX_X64_TEST_RUNNER } from "./ci-platforms.ts";
import { testSelectionCommand } from "./test-selections.ts";

export const CONTAINER_HELPER_JOB_ID = "container-helper";
export const CONTAINER_HELPER_ARM64_JOB_ID = "container-helper-arm64";
export const CONTAINER_HELPER_ARTIFACT = "container-helper";

export const renderContainerHelperJob = (condition?: string): string => `  ${CONTAINER_HELPER_JOB_ID}:
${condition === undefined ? "" : `    if: \${{ ${condition} }}\n`}    runs-on: ${LINUX_X64_TEST_RUNNER}
    timeout-minutes: 20
    steps:
      - uses: ${pinnedAction("actions/checkout")}

${isolateLandoRootsStep}

${setupBunSteps}

      - name: Regenerate derived sources
        run: bun run codegen

      # The builder publishes no routes, so the job skips router setup.
      - name: Set up Lando with Docker
        run: bun core/bin/lando.ts setup --yes --provider=docker --skip-proxy --skip-install-ca --skip-shell-integration --skip-file-sync

      - name: Build and test the container helper with Lando
        run: |
          bun run scripts/build-container-helper.ts --test
          ${testSelectionCommand("container-helper")}

      - name: Upload container helper
        uses: ${pinnedAction("actions/upload-artifact")}
        with:
          name: ${CONTAINER_HELPER_ARTIFACT}
          path: core/container-helper/dist/
          if-no-files-found: error
          retention-days: 14`;

// Artifacts drop the executable bit; tests run the downloaded helpers directly.
export const containerHelperDownloadStep = `      - name: Download container helper
        uses: ${pinnedAction("actions/download-artifact")}
        with:
          name: ${CONTAINER_HELPER_ARTIFACT}
          path: core/container-helper/dist

      - name: Restore container helper permissions
        shell: bash
        run: chmod +x core/container-helper/dist/linux-*/lando-container-helper`;

export const renderContainerHelperArm64Job = (): string => `  ${CONTAINER_HELPER_ARM64_JOB_ID}:
    needs: ${CONTAINER_HELPER_JOB_ID}
    runs-on: ubuntu-24.04-arm
    timeout-minutes: 10
    steps:
      - uses: ${pinnedAction("actions/checkout")}

${isolateLandoRootsStep}

${setupBunSteps}

${containerHelperDownloadStep}

      - name: Regenerate derived sources
        run: bun run codegen

      - name: Test the arm64 container helper
        run: ${testSelectionCommand("container-helper")}`;
