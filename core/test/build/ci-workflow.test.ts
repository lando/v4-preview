import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Schema from "effect/Schema";
import { pinnedAction, pinnedActionRef } from "../../../scripts/action-pins.ts";
import { renderCiWorkflow } from "../../../scripts/build-ci-workflow.ts";
import { CI_PLATFORMS } from "../../../scripts/ci-platforms.ts";
import { collectTestFiles, resolveTestSelection } from "../../../scripts/test-selection-files.ts";
import { TEST_SELECTIONS } from "../../../scripts/test-selections.ts";
import { createMaintenanceFixture } from "./support/maintenance-workflow-harness.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const appLifecycleGuidePath = resolve(repoRoot, "docs/guides/tutorial/app-lifecycle.mdx");
const workflowsDir = resolve(repoRoot, ".github/workflows");
const workflowPath = resolve(repoRoot, ".github/workflows/ci.yml");
const nightlyWorkflowPath = resolve(repoRoot, ".github/workflows/nightly.yml");
const providerMatrixWorkflowPath = resolve(repoRoot, ".github/workflows/provider-matrix.yml");
const runtimeBundleWorkflowPath = resolve(repoRoot, ".github/workflows/runtime-bundle.yml");
const guideScenarioRunCommand =
  "bun run scripts/test-reporters/run-guide-scenarios.ts test/scenarios/generated/guides/**";
const guideScenarioRunLine = `        run: ${guideScenarioRunCommand}`;
const guideScenarioLiveOutputEnvLine = '          LANDO_GUIDE_SCENARIO_LIVE_OUTPUT: "1"';
const guideScenarioStepWithLiveOutput = [
  "      - name: Run generated guide scenarios",
  "        env:",
  guideScenarioLiveOutputEnvLine,
  guideScenarioRunLine,
].join("\n");

const readWorkflow = async (): Promise<string> => Bun.file(workflowPath).text();
const readNightlyWorkflow = async (): Promise<string> => Bun.file(nightlyWorkflowPath).text();
const readProviderMatrixWorkflow = async (): Promise<string> => Bun.file(providerMatrixWorkflowPath).text();
const readRuntimeBundleWorkflow = async (): Promise<string> => Bun.file(runtimeBundleWorkflowPath).text();

const findIndentedBlock = (source: string, key: string, indent = 0): string => {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line === `${" ".repeat(indent)}${key}:`);
  expect(start).toBeGreaterThanOrEqual(0);

  const childIndent = indent + 2;
  const block: Array<string> = [];

  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") {
      block.push(line);
      continue;
    }

    const lineIndent = line.length - line.trimStart().length;
    if (lineIndent < childIndent) break;
    block.push(line);
  }

  return block.join("\n");
};

describe("ci workflow", () => {
  test("requires the downloaded compiled binary for native-init live acceptance", async () => {
    // Given
    const jobs = findIndentedBlock(await readWorkflow(), "jobs");
    const job = findIndentedBlock(jobs, "provider-integration-linux-x64-runner", 2);
    // When
    const start = job.indexOf("      - name: Run provider integration tests");
    const end = job.indexOf("      - name: Teardown Lando runtime", start);
    const step = job.slice(start, end);
    // Then
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(step).toContain("LANDO_SCENARIO_E2E_BINARY: ${{ github.workspace }}/dist/lando");
    expect(step).toContain('LANDO_NATIVE_INIT_E2E: "1"');
    expect(step).toContain("bun run test:selection providers-core-live-2");
  });

  test("runs deterministic cross-file isolation regressions in one Bun process", async () => {
    // Given / When
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const isolationJob = findIndentedBlock(jobs, "test-isolation-linux-x64", 2);

    // Then
    expect(isolationJob).toContain("      - name: Run cross-file isolation regressions");
    expect(isolationJob).toContain("        run: bun run test:selection unit-isolation");
  });

  test("regenerates derived sources before every source-consuming CI job", async () => {
    // Given / When
    const workflow = await readWorkflow();

    // Then
    expect(workflow.match(/^ {8}run: bun run codegen$/gm) ?? []).toHaveLength(27);
    expect(workflow.match(/^ {8}run: bun run codegen:check$/gm) ?? []).toHaveLength(1);
    expect(workflow.match(/^ {8}run: bun run codegen:guide-scenarios$/gm) ?? []).toHaveLength(0);
    expect(workflow.match(/^ {8}run: git diff --exit-code -- \.github\/workflows$/gm) ?? []).toHaveLength(0);
    const signalJob = findIndentedBlock(
      findIndentedBlock(workflow, "jobs"),
      "process-signal-tests-darwin",
      2,
    );
    const signalCodegen = signalJob.indexOf("run: bun run codegen");
    const signalTests = signalJob.indexOf("run: bun run test:selection process-signals");
    expect(signalJob).toContain("needs.selection.outputs.profile == 'providers'");
    expect(signalCodegen).toBeGreaterThanOrEqual(0);
    expect(signalTests).toBeGreaterThan(signalCodegen);
    const bundledCodegen = findIndentedBlock(findIndentedBlock(workflow, "jobs"), "schema-snapshot", 2);
    const catalog = bundledCodegen.indexOf("run: bun run codegen:tomcat-catalog");
    const nodeReleases = bundledCodegen.indexOf("run: bun run codegen:node-releases");
    const providerImages = bundledCodegen.indexOf("run: bun run codegen:provider-images");
    const plugins = bundledCodegen.indexOf("run: bun run codegen:bundled-plugins");
    expect(catalog).toBeGreaterThanOrEqual(0);
    expect(plugins).toBeGreaterThan(catalog);
    // The Node service type imports the gitignored release table.
    expect(nodeReleases).toBeGreaterThanOrEqual(0);
    expect(plugins).toBeGreaterThan(nodeReleases);
    // Bundled plugins import container-runtime, which imports the gitignored provider-images output.
    expect(providerImages).toBeGreaterThanOrEqual(0);
    expect(plugins).toBeGreaterThan(providerImages);
    expect(bundledCodegen.indexOf("Verify bundled codegen is current")).toBeLessThan(
      bundledCodegen.indexOf("run: bun run codegen\n"),
    );
  });

  test("keeps generated workflows as the only active workflows", async () => {
    const entries = await readdir(workflowsDir, { withFileTypes: true });
    const activeWorkflowFiles = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();

    expect(activeWorkflowFiles).toEqual([
      "ci-rerun.yml",
      "ci-timing-report.yml",
      "ci.yml",
      "compose-vendor-bump.yml",
      "dependency-audit.yml",
      "drupal-journey.yml",
      "install-lifecycle.yml",
      "nightly.yml",
      "node-releases-bump.yml",
      "platform-readiness.yml",
      "provider-matrix.yml",
      "rails-journey.yml",
      "release.yml",
      "runtime-bundle.yml",
      "stock-artifact-age-canary.yml",
      "test-timings-refresh.yml",
      "tomcat-bump.yml",
      "workflow-performance.yml",
      "xdebug-bump.yml",
    ]);
  });

  test("disables the Bun executable cache in every generated workflow", async () => {
    const workflowSteps = Schema.decodeUnknownSync(
      Schema.Struct({
        jobs: Schema.Record(
          Schema.String,
          Schema.Struct({
            steps: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({
                  uses: Schema.optionalKey(Schema.String),
                  with: Schema.optionalKey(Schema.Struct({ "no-cache": Schema.optionalKey(Schema.Boolean) })),
                }),
              ),
            ),
          }),
        ),
      }),
    );
    const setupBun = pinnedActionRef("oven-sh/setup-bun");
    const cacheEnabled: string[] = [];
    for (const file of await readdir(workflowsDir)) {
      if (!file.endsWith(".yml")) continue;
      const { jobs } = workflowSteps(Bun.YAML.parse(await Bun.file(join(workflowsDir, file)).text()));
      for (const [id, job] of Object.entries(jobs)) {
        for (const step of job.steps ?? []) {
          if (step.uses === setupBun && step.with?.["no-cache"] !== true) cacheEnabled.push(`${file}:${id}`);
        }
      }
    }
    expect(cacheEnabled).toEqual([]);
  });

  test("runs the weekly provider matrix with release-blocking Linux acceptance reports", async () => {
    const workflow = await readProviderMatrixWorkflow();
    const triggers = findIndentedBlock(workflow, "on");
    const permissions = findIndentedBlock(workflow, "permissions");
    const jobs = findIndentedBlock(workflow, "jobs");
    const providerContracts = findIndentedBlock(jobs, "provider-contracts", 2);

    expect(workflow).toContain("name: provider-matrix");
    expect(triggers).toContain("  schedule:");
    expect(triggers).toContain("    - cron: '0 8 * * 1'");
    expect(triggers).toContain("  workflow_dispatch:");
    expect(triggers).toContain("  pull_request:");
    expect(triggers).toContain("    paths:");
    expect(triggers).toContain("      - container-runtime/**");
    expect(triggers).toContain("      - plugins/provider-docker/**");
    expect(triggers).toContain("      - scripts/provider-matrix*");
    expect(triggers).toContain("      - scripts/build-provider-matrix-workflow.ts");
    expect(triggers).toContain("      - .github/workflows/provider-matrix.yml");
    expect(providerContracts).toContain("    if: ${{ github.event_name != 'pull_request' }}");
    const dockerLatest = findIndentedBlock(jobs, "provider-contracts-docker-latest", 2);
    expect(dockerLatest).toContain("    if: ${{ github.event_name == 'pull_request' }}");
    expect(dockerLatest).toContain("          - cell: docker-engine-linux-latest");
    expect(dockerLatest).not.toContain("          - cell: docker-engine-linux\n");
    expect(dockerLatest).not.toContain("          - cell: docker-desktop-macos");
    expect(permissions).toContain("  contents: read");
    expect(providerContracts).toContain("      fail-fast: false");
    expect(providerContracts).toContain("            engine: Docker Desktop");
    expect(providerContracts).toContain("            engine: Docker Engine");
    expect(providerContracts).toContain("            engine: Docker Engine latest");
    expect(providerContracts).toContain("          - cell: docker-engine-linux-latest");
    expect(providerContracts).toContain("            runs-on: ubuntu-26.04");
    expect(providerContracts).toContain("            engine: Podman Desktop");
    expect(providerContracts).toContain("            engine: Lando managed Podman 6");
    expect(providerContracts).toContain("            engine: Podman 6");
    expect(providerContracts).toContain("            engine: Lima");
    expect(providerContracts).toContain("            engine: OrbStack");
    expect((providerContracts.match(/release-blocking: true/g) ?? []).length).toBe(3);
    expect((providerContracts.match(/advisory-skip: true/g) ?? []).length).toBe(4);
    expect(providerContracts).toContain("      - name: Notice unsupported hosted runner cell");
    expect(providerContracts).toContain("        if: ${{ matrix['advisory-skip'] == true }}");
    expect(providerContracts).toContain("      - name: Setup Bun");
    expect(providerContracts).toContain("          bun-version-file: .bun-version");
    expect(providerContracts).toContain("        run: bun install --frozen-lockfile");
    expect(providerContracts).toContain("      - name: Regenerate derived sources");
    expect(providerContracts).toContain("        run: bun run codegen");
    expect(providerContracts).toContain("      - name: Build Linux x64 binary for managed Lando provider");
    expect(providerContracts).toContain("          bun run --filter='@lando/core' build:manifest");
    expect(providerContracts).not.toContain("build:log-file-helper");
    expect(providerContracts).not.toContain("dist/log-file-access");
    expect(providerContracts).not.toContain("build:host-proxy-shim");
    expect(providerContracts).toContain(
      '          bun run scripts/build-compiled-binary.ts --target bun-linux-x64 --outfile ./dist/lando --version "$VERSION" --minify --sourcemap=external',
    );
    expect(providerContracts).toContain(
      "      - name: Prepare managed Lando provider from committed manifest",
    );
    expect(providerContracts).toContain('          test -z "${LANDO_RUNTIME_BUNDLE_MANIFEST:-}"');
    expect(providerContracts).toContain('          test -z "${LANDO_RUNTIME_BUNDLE_URL:-}"');
    expect(providerContracts).toContain('          test -z "${LANDO_RUNTIME_BUNDLE_SHA256:-}"');
    expect(providerContracts).toContain(
      'echo "LANDO_USER_CONF_ROOT=$RUNNER_TEMP/lando-conf" >> "$GITHUB_ENV"',
    );
    expect(providerContracts).toContain(
      'echo "LANDO_USER_DATA_ROOT=$RUNNER_TEMP/lando-data" >> "$GITHUB_ENV"',
    );
    expect(providerContracts).toContain(
      'echo "LANDO_USER_CACHE_ROOT=$RUNNER_TEMP/lando-cache" >> "$GITHUB_ENV"',
    );
    expect(providerContracts).toContain(
      "          dist/lando setup --yes --provider=lando --skip-install-ca --skip-shell-integration --skip-file-sync",
    );
    expect(providerContracts).toContain("      - name: Verify managed Lando socket");
    expect(providerContracts).toContain('          test -S "$LANDO_USER_DATA_ROOT/runtime/run/podman.sock"');
    expect(providerContracts).toContain(
      '          echo "LANDO_TEST_PODMAN_SOCKET=$LANDO_USER_DATA_ROOT/runtime/run/podman.sock" >> "$GITHUB_ENV"',
    );
    expect(providerContracts).toContain("      - name: Install Podman 6 toolchain");
    expect(providerContracts).toContain("        if: ${{ matrix.cell == 'podman-podman6-linux' }}");
    expect(providerContracts).toContain("      - name: Assert Podman 6 host contract");
    expect(providerContracts).toContain("      - name: Start Podman socket");
    expect(providerContracts).toContain("        if: ${{ matrix.cell == 'podman-podman6-linux' }}");
    expect(providerContracts).toContain("      - name: Install unpinned Docker CE from Docker apt repo");
    expect(providerContracts).toContain("        if: ${{ matrix.cell == 'docker-engine-linux-latest' }}");
    expect(providerContracts).toContain("      - name: Configure Docker socket");
    expect(providerContracts).toContain(
      "        if: ${{ matrix.cell == 'docker-engine-linux' || matrix.cell == 'docker-engine-linux-latest' }}",
    );
    expect(providerContracts).toContain("      - name: Pull live acceptance fixture images");
    expect(providerContracts).toContain(
      '                CONTAINERS_REGISTRIES_CONF="$LANDO_USER_DATA_ROOT/runtime/config/registries.conf" "$LANDO_USER_DATA_ROOT/runtime/bin/podman" --url "unix://$LANDO_TEST_PODMAN_SOCKET" pull "$image"',
    );
    expect(providerContracts).toContain(
      '              podman --url "unix://$LANDO_TEST_PODMAN_SOCKET" pull "$image"',
    );
    expect(providerContracts).toContain('              docker pull "$image"');
    expect(providerContracts).toContain("      - name: Run structured provider acceptance cell");
    expect(providerContracts).toContain("        if: always()");
    expect(providerContracts).toContain("      - name: Assert Docker latest feature checks passed");
    expect(providerContracts).toContain(
      '            for (const id of ["exec-umask-mode","health-start-interval","nginx-private-checkout"]) {',
    );
    expect(providerContracts).toContain("        if: ${{ matrix.cell == 'docker-engine-linux-latest' }}");
    expect(providerContracts).toContain(
      "          bun run scripts/provider-matrix-acceptance.ts --cell '${{ matrix.cell }}' --report-dir provider-matrix-reports",
    );
    expect(providerContracts).toContain("      - name: Upload provider matrix cell report");
    expect(providerContracts).toContain("          name: provider-matrix-report-${{ matrix.cell }}");
    expect(providerContracts).toContain("          path: provider-matrix-reports/${{ matrix.cell }}.json");
    expect(providerContracts).toContain("          if-no-files-found: error");
    expect(providerContracts).toContain("      - name: Teardown Podman");
    expect(providerContracts).toContain(
      "        if: ${{ always() && matrix.cell == 'podman-podman6-linux' }}",
    );
    expect(providerContracts).toContain("      - name: Teardown managed Lando runtime");
    expect(providerContracts).toContain(
      "        if: ${{ always() && matrix.cell == 'lando-podman6-linux' }}",
    );
    expect(providerContracts).toContain("          dist/lando poweroff || true");
    expect(providerContracts).toContain("      - name: Provision Linux rootless runtime prerequisites");
    expect(providerContracts).toContain(
      "        if: ${{ matrix.cell == 'lando-podman6-linux' || matrix.cell == 'podman-podman6-linux' }}",
    );
    expect(providerContracts).toContain(
      "            sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0",
    );
    expect(providerContracts).toContain(
      '          mount_program = "$LANDO_USER_DATA_ROOT/runtime/bin/fuse-overlayfs"',
    );
    expect(providerContracts).toContain(
      '          echo "CONTAINERS_STORAGE_CONF=$CONTAINERS_STORAGE_CONF" >> "$GITHUB_ENV"',
    );
    expect(providerContracts).toContain("      - name: Collect provider matrix diagnostics");
    expect(providerContracts).toContain(
      '            cp "$LANDO_USER_DATA_ROOT/runtime/run/service.log" provider-matrix-diagnostics/lando-managed-service.log || true',
    );
    expect(providerContracts).toContain(
      '            cp -r "$LANDO_USER_CACHE_ROOT/logs" provider-matrix-diagnostics/lando-logs || true',
    );
    expect(providerContracts).toContain("      - name: Upload provider matrix diagnostics");
    expect(providerContracts).toContain("          name: provider-matrix-diagnostics-${{ matrix.cell }}");
    expect(providerContracts).not.toContain("      - name: Run provider contract tests");
  });

  test("dispatches the provider matrix after runtime bundle manifest repins", async () => {
    const workflow = await readRuntimeBundleWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const publish = findIndentedBlock(jobs, "publish", 2);
    const permissions = findIndentedBlock(publish, "permissions", 4);

    expect(permissions).toContain("      contents: write");
    expect(permissions).toContain("      actions: write");
    expect(publish).toContain("      - name: Commit recovered manifest pin");
    expect(publish).toContain("        id: manifest-pin");
    expect(publish).toContain("          git push origin HEAD:main");
    expect(publish).toContain('          echo "pushed=true" >> "$GITHUB_OUTPUT"');
    expect(publish).toContain("      - name: Dispatch provider matrix after manifest repin");
    expect(publish).toContain("        if: steps.manifest-pin.outputs.pushed == 'true'");
    expect(publish).toContain(
      '        run: GITHUB_TOKEN="${{ github.token }}" gh workflow run provider-matrix.yml --ref main',
    );
    expect(publish.indexOf("git push origin HEAD:main")).toBeLessThan(
      publish.indexOf("Dispatch provider matrix after manifest repin"),
    );
  });

  test("runs nightly provider-lando e2e on Linux x64", async () => {
    const workflow = await readNightlyWorkflow();
    const appLifecycleGuide = await Bun.file(appLifecycleGuidePath).text();
    const jobs = findIndentedBlock(workflow, "jobs");
    const providerLandoE2e = findIndentedBlock(jobs, "provider-lando-e2e-linux-x64", 2);

    expect(appLifecycleGuide).toMatch(
      /<Scenario id="real-provider-loop" layer="e2e"[^>]* tags=\{\["@smoke"\]\}/,
    );
    expect(workflow).toContain("name: nightly");
    expect(providerLandoE2e).toContain("    runs-on: ubuntu-26.04");
    expect(providerLandoE2e).toContain("    timeout-minutes: 120");
    expect(providerLandoE2e).toContain("needs: [container-helper, runtime-bundle-linux-x64]");
    expect(providerLandoE2e).not.toContain("brew install podman");
    expect(providerLandoE2e).not.toContain("podman system service");
    expect(providerLandoE2e).toContain("      - name: Provision rootless runtime prerequisites");
    expect(providerLandoE2e).toContain("sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0");
    expect(providerLandoE2e.indexOf("Provision rootless runtime prerequisites")).toBeLessThan(
      providerLandoE2e.indexOf("dist/lando setup --yes --provider=lando"),
    );
    expect(providerLandoE2e).toContain("      - name: Verify managed runtime socket");
    expect(providerLandoE2e).toContain("      - name: Regenerate derived sources");
    expect(providerLandoE2e).toContain("        run: bun run codegen");
    expect(providerLandoE2e).toContain("      - name: Build Linux x64 binary");
    expect(providerLandoE2e).toContain("      - name: Run e2e guide scenarios");
    expect(providerLandoE2e).toContain(
      '          bun run scripts/test-reporters/run-guide-scenarios.ts test/scenarios/generated/guides/** --max-concurrency=1 --test-name-pattern="\\[e2e\\]"',
    );
    expect(providerLandoE2e).toContain('          LANDO_GUIDE_E2E: "1"');
    expect(providerLandoE2e).toContain('          LANDO_GUIDE_SCENARIO_LIVE_OUTPUT: "1"');
    expect(providerLandoE2e).toContain(
      'echo "LANDO_TEST_PODMAN_SOCKET=$LANDO_USER_DATA_ROOT/runtime/run/podman.sock" >> "$GITHUB_ENV"',
    );
    expect(providerLandoE2e).toContain("          LANDO_CONFIG__default_provider_id: lando");
    expect(providerLandoE2e).toContain("      - name: Run live integration suites");
    expect(providerLandoE2e).toContain(
      '          LANDO_SCENARIO_E2E_BINARY="$GITHUB_WORKSPACE/dist/lando" bun run test:selection nightly-provider-e2e',
    );
    expect(providerLandoE2e).not.toContain("LANDO_MVP_BINARY_PATH");
    expect(providerLandoE2e).not.toContain("core/test/scenario");
    expect(providerLandoE2e).toContain("      - name: Teardown Lando runtime");
    expect(providerLandoE2e).toContain("          dist/lando poweroff || true");
    expect(providerLandoE2e).toContain("      - name: Collect provider-lando e2e diagnostics");
    expect(providerLandoE2e).toContain("      - name: Upload provider-lando e2e diagnostics");
    expect(providerLandoE2e).toContain("          name: provider-lando-e2e-diagnostics-linux-x64");
    expect(providerLandoE2e).toContain(
      "          cp -r dist/transcripts/guides provider-lando-e2e-diagnostics/guide-transcripts || true",
    );
    expect(providerLandoE2e.indexOf("Run e2e guide scenarios")).toBeLessThan(
      providerLandoE2e.indexOf("Run live integration suites"),
    );
    expect(providerLandoE2e.indexOf("Run live integration suites")).toBeLessThan(
      providerLandoE2e.indexOf("Upload provider-lando e2e diagnostics"),
    );
  });

  test("nightly published-manifest setup covers Ubuntu 24.04 and 26.04 without host Podman staging", async () => {
    const workflow = await readNightlyWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const published = findIndentedBlock(jobs, "published-manifest-setup-linux-x64", 2);

    expect(published).toContain("        runs-on: [ubuntu-26.04]");
    expect(published).toContain("    runs-on: ${{ matrix.runs-on }}");
    expect(published).toContain(
      "      - name: Prepare provider via lando setup against the published manifest",
    );
    expect(published).toContain('          test -z "${LANDO_RUNTIME_BUNDLE_MANIFEST:-}"');
    expect(published).not.toContain("      - name: Install Podman 6 toolchain");
    expect(published).not.toContain("      - name: Stage current-commit runtime bundle");
    expect(published).toContain("      - name: Seed rootless containers user config");
    expect(published).toContain("runtime-bundle-portability");
    expect(published).toContain("libgpgme|libassuan|not found");
  });

  test("runs native ARM MySQL client tests on nightly linux-arm64 with managed Podman", async () => {
    const workflow = await readNightlyWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const arm = findIndentedBlock(jobs, "mysql-arm-client-linux-arm64", 2);

    expect(arm).toContain("    runs-on: ubuntu-24.04-arm");
    expect(arm).toContain("    timeout-minutes: 120");
    expect(arm).not.toContain("actions/setup-go@");
    expect(arm).not.toContain("dtolnay/rust-toolchain@");
    expect(arm).toContain("    needs: [container-helper, runtime-bundle-linux-arm64]");
    expect(arm).toContain("      - name: Download current-commit Linux arm64 runtime bundle");
    expect(arm).not.toContain("scripts/assemble-runtime-bundle.ts");
    expect(arm).toContain("      - name: Report current-commit ARM runtime bundle fingerprints");
    expect(arm).toContain("          name: runtime-bundle-linux-arm64-current");
    expect(arm).toContain("      - name: Build local runtime bundle manifest");
    expect(arm).toContain(
      '          MANIFEST="$(bun run scripts/build-runtime-bundle.ts --local --platform linux-arm64 --runtime-version "$RUNTIME_VERSION")"',
    );
    expect(arm).toContain('          echo "LANDO_RUNTIME_BUNDLE_MANIFEST=$MANIFEST" >> "$GITHUB_ENV"');
    expect(arm).toContain("      - name: Regenerate derived sources");
    expect(arm).toContain("        run: bun run codegen");
    expect(arm).toContain("      - name: Build Linux arm64 binary");
    expect(arm).toContain("          bun run scripts/build-compiled-binary.ts --target bun-linux-arm64");
    expect(arm).toContain('          test "$(uname -m)" = aarch64');
    expect(arm).toContain("      - name: Isolate Lando roots");
    expect(arm).toContain(
      "      - name: Prepare provider via lando setup against the current-commit manifest",
    );
    expect(arm).toContain('          test -n "${LANDO_RUNTIME_BUNDLE_MANIFEST:-}"');
    expect(arm).toContain('          test -z "${LANDO_RUNTIME_BUNDLE_URL:-}"');
    expect(arm).toContain('          test -z "${LANDO_RUNTIME_BUNDLE_SHA256:-}"');
    expect(arm).toContain(
      "      - name: Verify the current-commit bundle downloaded, verified, and installed",
    );
    expect(arm).toContain("runtime-bundle-portability");
    expect(arm).toContain("libgpgme|libassuan|not found");
    expect(arm).toContain("      - name: Wrap managed Podman for ARM MySQL client tests");
    expect(arm).toContain('          echo "LANDO_TEST_MYSQL_ARM64_PODMAN=$wrapper" >> "$GITHUB_ENV"');
    expect(arm).toContain("        run: bun run test:selection mysql-arm-client");
    expect(arm).toContain("      - name: Teardown managed Lando runtime");
    expect(arm).toContain("name=lando-mysql-arm-");
    expect(arm).not.toContain("podman system prune");
    expect(arm).not.toContain('          test -z "${LANDO_RUNTIME_BUNDLE_MANIFEST:-}"');
    expect(arm).not.toContain("      - name: Install Podman 6 toolchain");
    expect(arm.indexOf("Download current-commit Linux arm64 runtime bundle")).toBeLessThan(
      arm.indexOf("Build local runtime bundle manifest"),
    );
    expect(arm.indexOf("Build local runtime bundle manifest")).toBeLessThan(
      arm.indexOf("Prepare provider via lando setup against the current-commit manifest"),
    );
    expect(arm.indexOf("Regenerate derived sources")).toBeLessThan(arm.indexOf("Build Linux arm64 binary"));
    expect(arm.indexOf("Build Linux arm64 binary")).toBeLessThan(arm.indexOf("Wrap managed Podman"));
    expect(arm.indexOf("Wrap managed Podman")).toBeLessThan(arm.indexOf("Run native ARM MySQL client tests"));
  });

  test("rehearses the distribution flow on Linux x64 without publishing", async () => {
    const workflow = await readNightlyWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const rehearsal = findIndentedBlock(jobs, "distribution-rehearsal-linux-x64", 2);

    expect(rehearsal).toContain("    runs-on: ubuntu-24.04");
    expect(rehearsal).toContain(`        uses: ${pinnedAction("oven-sh/setup-bun")}`);
    expect(rehearsal).toContain("          bun-version-file: .bun-version");
    expect(rehearsal).toContain("        run: bun install --frozen-lockfile");
    expect(rehearsal).toContain("        run: bun run --filter='@lando/core' build:manifest");

    expect(rehearsal).toContain("      - name: Compile all platform binaries");
    expect(rehearsal).toContain("          mkdir -p dist/bundle");
    expect(rehearsal).toContain('          bun install --frozen-lockfile --os="*" --cpu="*"');
    expect(rehearsal).toContain(
      '          VERSION=$(git describe --tags --always --dirty 2>/dev/null || echo "0.0.0-dev")',
    );
    for (const target of [
      "bun-linux-x64 --outfile ./dist/bundle/lando-linux-x64",
      "bun-linux-arm64 --outfile ./dist/bundle/lando-linux-arm64",
      "bun-darwin-x64 --outfile ./dist/bundle/lando-darwin-x64",
      "bun-darwin-arm64 --outfile ./dist/bundle/lando-darwin-arm64",
      "bun-windows-x64 --outfile ./dist/bundle/lando-windows-x64.exe",
      "bun-windows-arm64 --outfile ./dist/bundle/lando-windows-arm64.exe",
    ]) {
      expect(rehearsal).toContain(
        `          bun run scripts/build-compiled-binary.ts --target ${target} --version "$VERSION" --minify --sourcemap=external`,
      );
    }
    expect(rehearsal).toContain(
      "          bun run scripts/sanitize-compiled-binary.ts ./dist/bundle/lando-linux-x64",
    );
    expect(rehearsal).toContain("          ./dist/bundle/lando-linux-x64 --version");

    expect(rehearsal).toContain("      - name: Package distribution bundle");
    expect(rehearsal).toContain("        run: bun run scripts/dist-bundle.ts dist/bundle");
    expect(rehearsal).toContain("      - name: Verify SHA256SUMS match the binaries");
    expect(rehearsal).toContain("        run: bun run scripts/dist-bundle.ts --verify dist/bundle");

    expect(rehearsal).toContain("      - name: Upload distribution rehearsal bundle");
    expect(rehearsal).toContain(`        uses: ${pinnedAction("actions/upload-artifact")}`);
    expect(rehearsal).toContain(
      "          name: lando-dist-rehearsal-v4.0.0-nightly.${{ github.run_number }}",
    );
    expect(rehearsal).toContain("          path: dist/bundle");
    expect(rehearsal).toContain("          if-no-files-found: error");
    expect(rehearsal).toContain("          retention-days: 14");

    expect(rehearsal).not.toContain("gh release");
    expect(rehearsal).not.toContain("npm publish");

    expect(rehearsal.indexOf("Compile all platform binaries")).toBeLessThan(
      rehearsal.indexOf("Package distribution bundle"),
    );
    expect(rehearsal.indexOf("Package distribution bundle")).toBeLessThan(
      rehearsal.indexOf("Verify SHA256SUMS match the binaries"),
    );
    expect(rehearsal.indexOf("Verify SHA256SUMS match the binaries")).toBeLessThan(
      rehearsal.indexOf("Upload distribution rehearsal bundle"),
    );
  });

  test("coalesces main pushes without interrupting the active run and cancels only superseded PRs", async () => {
    const workflow = await readWorkflow();
    const { concurrency } = Schema.decodeUnknownSync(
      Schema.Struct({
        concurrency: Schema.Struct({ group: Schema.String, "cancel-in-progress": Schema.String }),
      }),
    )(Bun.YAML.parse(workflow));
    const group = new Function(
      "github",
      `return \`${concurrency.group.replaceAll("${{", "${").replaceAll("}}", "}")}\``,
    );
    const cancel = new Function("github", `return ${concurrency["cancel-in-progress"].slice(3, -2)}`);
    for (const [event, attempt, pr, groups, cancelActive] of [
      ["push", "1", undefined, ["ci-main", "ci-main"], false],
      ["push", "2", undefined, ["ci-101", "ci-102"], false],
      ["pull_request", "1", { number: 42 }, ["ci-42", "ci-42"], true],
      ["merge_group", "1", undefined, ["ci-101", "ci-102"], false],
      ["workflow_dispatch", "1", undefined, ["ci-101", "ci-102"], false],
    ] as const) {
      const events = [101, 102].map((run_id) => ({
        event_name: event,
        run_attempt: attempt,
        run_id,
        event: { pull_request: pr ?? {} },
      }));
      expect(events.map((github) => group(github))).toEqual([...groups]);
      expect(events.map((github) => cancel(github))).toEqual([cancelActive, cancelActive]);
    }
    expect(findIndentedBlock(findIndentedBlock(workflow, "jobs"), "ci", 2)).toContain(
      "    if: ${{ !cancelled() &&",
    );
  });

  test("runs static checks for pushes and pull requests to main", async () => {
    const workflow = await readWorkflow();
    const triggers = findIndentedBlock(workflow, "on");
    const jobs = findIndentedBlock(workflow, "jobs");
    const staticChecksPlatform = findIndentedBlock(jobs, "static-checks-platform", 2);

    expect(triggers).toContain("  pull_request:");
    expect(triggers).toContain("  merge_group:");
    expect(triggers).toContain("    branches: [main]");
    expect(triggers).toContain("  push:");
    expect(triggers).toContain("  workflow_dispatch:");
    expect(staticChecksPlatform).toContain("        include:");
    expect(staticChecksPlatform).toContain('"platform":"linux-x64","runs-on":"ubuntu-26.04"');
    expect(staticChecksPlatform).toContain("fromJSON(needs.selection.outputs.broad");
    expect(staticChecksPlatform).toContain("    runs-on: ${{ matrix.runs-on }}");
    expect(staticChecksPlatform).toContain("    timeout-minutes: 35");
    expect(staticChecksPlatform).toContain(`        uses: ${pinnedAction("oven-sh/setup-bun")}`);
    expect(staticChecksPlatform).toContain("          bun-version-file: .bun-version");
    expect(staticChecksPlatform).toContain("        run: bun install --frozen-lockfile");
    expect(staticChecksPlatform).toContain("      - name: Native Windows private-file ACL tests");
    expect(staticChecksPlatform).toContain("        if: startsWith(matrix.platform, 'windows-')");
    expect(staticChecksPlatform).toContain("        run: bun run test:selection windows-private-file-access");
    expect(staticChecksPlatform).toContain(
      "        if: runner.os != 'Linux'\n        run: bun run test:selection host-tree-copy-portable",
    );
    expect(staticChecksPlatform).toContain("        run: bun run test:selection native-lock");
    expect(staticChecksPlatform).toContain("      - name: Native advisory lock (two-process)");
    expect(staticChecksPlatform.match(/^ {8}run: bun run codegen:check$/gm) ?? []).toHaveLength(1);
    expect(staticChecksPlatform).toContain(
      "      - name: Typecheck\n        if: matrix.platform == 'linux-x64'\n        run: bun run typecheck\n",
    );
    expect(staticChecksPlatform).toContain("        run: bun run lint");
    expect(staticChecksPlatform.match(/^ {8}run: bun run check:test-ownership$/gm) ?? []).toHaveLength(1);
    expect(staticChecksPlatform.match(/^ {6}- name: Boundary gates$/gm) ?? []).toHaveLength(1);
    expect(staticChecksPlatform.match(/^ {8}run: bun run check:boundaries$/gm) ?? []).toHaveLength(1);
    expect(staticChecksPlatform).toContain("        run: bun run check:telemetry-inventory");
    expect(staticChecksPlatform).toContain("        run: bun run check:compose-coverage");
    expect(staticChecksPlatform).toContain("        run: bun run check:runtime-bundle-manifest");
    expect(staticChecksPlatform).toContain("          bun run check:compiled-binary-notices");
    expect(staticChecksPlatform).toContain("          bun install --frozen-lockfile --os='*' --cpu='*'");
    expect(staticChecksPlatform).toContain("      - name: Static scope notice for portable static matrix");
    expect(staticChecksPlatform).toContain(
      "Only the linux-x64 cell runs typecheck; unit-tests-linux-x64-shard runs separately on ubuntu-26.04",
    );
    expect(staticChecksPlatform).not.toContain("bun run test:unit");
    expect(staticChecksPlatform).not.toContain(
      "bun test core/test/services core/test/cli core/test/scenario",
    );
    expect(staticChecksPlatform).not.toContain("bun run test:selection recipes");
    expect(staticChecksPlatform).not.toContain("bun run test:selection library");
    expect(staticChecksPlatform).toContain(
      "::notice title=ci-timing::static-checks/${{ matrix.platform }}/${{ matrix.runs-on }}",
    );

    const unitTestShards = findIndentedBlock(jobs, "unit-tests-linux-x64-shard", 2);
    // Unit tests that compile `lando` or run the real helper need the built container helper.
    expect(unitTestShards).toContain("    needs: [selection, container-helper]");
    expect(unitTestShards).toContain("          path: core/container-helper/dist");
    expect(unitTestShards).toContain(
      "        run: chmod +x core/container-helper/dist/linux-*/lando-container-helper",
    );
    expect(unitTestShards.indexOf("Download container helper")).toBeLessThan(
      unitTestShards.indexOf("Unit test shard"),
    );
    expect(unitTestShards).toContain("        shard: [1, 2, 3, 4]");
    expect(unitTestShards).toContain("        runs-on: [ubuntu-26.04]");
    expect(unitTestShards).toContain("    runs-on: ${{ matrix.runs-on }}");
    expect(unitTestShards).toContain("    timeout-minutes: 25");
    expect(unitTestShards).toContain("      - name: Unit test shard");
    expect(unitTestShards).toContain("        run: bun run test:unit:shard ${{ matrix.shard }}/4");
  });

  test("builds docs on a single Linux x64 job outside the static-check matrix", async () => {
    // Given / When
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const staticChecksPlatform = findIndentedBlock(jobs, "static-checks-platform", 2);
    const docsBuild = findIndentedBlock(jobs, "docs-build", 2);

    // Then
    expect(jobs).toContain("  docs-build:");
    expect(docsBuild).toContain("    runs-on: ubuntu-26.04");
    expect(docsBuild).toContain(`      - uses: ${pinnedAction("actions/checkout")}`);
    expect(docsBuild).toContain(`        uses: ${pinnedAction("oven-sh/setup-bun")}`);
    expect(docsBuild).toContain("          bun-version-file: .bun-version");
    expect(docsBuild).toContain("        run: bun install --frozen-lockfile");
    expect(docsBuild).toContain("        run: bun run codegen");
    expect(docsBuild).toContain("        run: bun run docs:check");
    expect(docsBuild).toContain("        run: bun run test:selection docs");
    expect(docsBuild).toContain(
      "          LANDO_DOCS_CHECK_LAYOUT: ${{ needs.selection.outputs.broad == 'true' && 'all' || 'smoke' }}",
    );
    expect(docsBuild).toContain("        run: bun run docs:build");
    expect(docsBuild).toContain("        run: test -f docs/dist/reference/schemas/app-plan/index.html");
    expect(docsBuild).toContain(`        uses: ${pinnedAction("actions/upload-pages-artifact")}`);
    expect(docsBuild).toContain("          path: docs/dist");
    expect(docsBuild).toContain("        if: github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(docsBuild.indexOf("bun install --frozen-lockfile")).toBeLessThan(
      docsBuild.indexOf("bun run docs:check"),
    );
    expect(docsBuild.indexOf("bun run codegen")).toBeLessThan(docsBuild.indexOf("bun run docs:check"));
    expect(docsBuild.indexOf("bun run docs:check")).toBeLessThan(
      docsBuild.indexOf("bun run test:selection docs"),
    );
    expect(docsBuild.indexOf("bun run test:selection docs")).toBeLessThan(
      docsBuild.indexOf("bun run docs:build"),
    );
    expect(docsBuild.indexOf("bun run docs:build")).toBeLessThan(
      docsBuild.indexOf("docs/dist/reference/schemas/app-plan/index.html"),
    );
    expect(docsBuild.indexOf("bun run docs:build")).toBeLessThan(
      docsBuild.indexOf("docs/dist/reference/schemas/app-plan/index.html"),
    );
    expect(staticChecksPlatform).not.toContain("docs-build");
  });

  test("deploys the docs site to GitHub Pages from main only", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const deployDocs = findIndentedBlock(jobs, "deploy-docs", 2);

    expect(jobs).toContain("  deploy-docs:");
    expect(deployDocs).toContain("    if: github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(deployDocs).toContain("    needs: [docs-build]");
    expect(deployDocs).toContain("      pages: write");
    expect(deployDocs).toContain("      id-token: write");
    expect(deployDocs).toContain("      name: github-pages");
    expect(deployDocs).toContain(`        uses: ${pinnedAction("actions/deploy-pages")}`);
  });

  test("uses minimal read-only permissions for fork-safe pull requests", async () => {
    const workflow = await readWorkflow();
    const permissions = findIndentedBlock(workflow, "permissions");

    expect(permissions).toContain("  contents: read");
    expect(permissions).toContain("  pull-requests: read");
    expect(workflow).not.toContain("pull_request_target");
    expect(workflow).not.toContain("secrets.");
    expect(workflow).not.toContain("contents: write");
  });

  test("regenerates derived bundled outputs and drift-checks only the committed pin", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const bundledCodegen = findIndentedBlock(jobs, "schema-snapshot", 2);

    expect(bundledCodegen).toContain("        run: bun run codegen:opentui-native-stubs");
    expect(bundledCodegen).toContain("        run: bun run codegen:bundled-plugins");
    expect(bundledCodegen).toContain("        run: bun run codegen:bundled-recipes");
    expect(bundledCodegen).toContain("        run: bun run codegen:provider-images");
    expect(bundledCodegen).toContain(
      "        run: git diff --exit-code -- plugins/file-sync-mutagen/mutagen-versions.json",
    );
    expect(bundledCodegen).not.toContain("scripts/generated/opentui-native");
    expect(bundledCodegen).not.toContain("core/src/plugins/generated");
  });

  test("detects drift in the committed bundled-plugin manifest fixture", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const schemaSnapshot = findIndentedBlock(jobs, "schema-snapshot", 2);

    expect(schemaSnapshot).toContain("        run: bun run test:selection schema-snapshot-artifacts");
    expect(schemaSnapshot.indexOf("run: bun run codegen\n")).toBeLessThan(
      schemaSnapshot.indexOf("run: bun run test:selection schema-snapshot-artifacts"),
    );
    expect(schemaSnapshot).toContain(
      "git status --porcelain=v1 --untracked-files=all -- sdk/test/fixtures/bundled-plugin-manifests.json",
    );
    expect(schemaSnapshot).not.toContain("dist/schemas");
    expect(schemaSnapshot).not.toContain("dist/command-schemas");
    expect(schemaSnapshot).not.toContain("docs/reference/schemas");
    expect(schemaSnapshot).toContain('if [[ -n "$schema_changes" ]]; then');
    expect(schemaSnapshot).toContain(`      - uses: ${pinnedAction("actions/checkout")}
        with:
          fetch-depth: 0`);
    expect(schemaSnapshot).toContain("      - name: Check schema compatibility");
    expect(schemaSnapshot).toContain(
      "          LANDO_SCHEMA_COMPATIBILITY_BASE_REF: ${{ github.event_name == 'pull_request' && 'HEAD^1' || github.event.merge_group.base_sha || 'origin/main' }}",
    );
    expect(findIndentedBlock(findIndentedBlock(workflow, "on"), "pull_request", 2)).not.toContain(
      "branches:",
    );
    expect(findIndentedBlock(findIndentedBlock(workflow, "on"), "push", 2)).toContain("branches: [main]");
    expect(schemaSnapshot).toContain("        run: bun run check:schema-compatibility");
    expect(schemaSnapshot.indexOf("Verify committed schema fixture is current")).toBeLessThan(
      schemaSnapshot.indexOf("Check schema compatibility"),
    );
  });

  test("runs relocated OpenTUI acceptance on every release-target binary", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    for (const [target, binary] of [
      ["darwin-arm64", "lando"],
      ["darwin-x64", "lando"],
      ["linux-arm64", "lando"],
      ["linux-x64", "lando"],
      ["windows-x64", "lando-windows-x64.exe"],
      ["windows-arm64", "lando-windows-arm64.exe"],
    ] as const) {
      const build = findIndentedBlock(jobs, `build-${target}`, 2);
      expect(build).toContain(`          LANDO_RELEASE_TARGET: ${target}`);
      expect(build).toContain(`          LANDO_OPENTUI_ACCEPTANCE_BINARY: ./dist/${binary}`);
      expect(build).toContain("        run: bun run test:selection compiled-opentui");
      expect(build).toContain(`          LANDO_TEST_COMPILED_CLI: ./dist/${binary}`);
      expect(build).toContain("        run: bun run test:selection compiled-host-execution");
      // Native FFI calling conventions differ per platform, so every build lane round-trips them.
      expect(build).toContain("        run: bun run test:selection compiled-renderer-output");
      expect(build).toContain("        run: bun run test:selection compiled-native-lock");
      expect(build).toContain("      - name: Verify compiled two-process native lock");
      expect(build.indexOf(`Build ${target} binary`)).toBeLessThan(
        build.indexOf("Verify compiled host execution"),
      );
    }
  });

  test("every platform build tests Git acquisition without host Git on its own binary", async () => {
    const jobs = findIndentedBlock(await readWorkflow(), "jobs");
    for (const platform of CI_PLATFORMS) {
      const job = findIndentedBlock(jobs, `build-${platform.id}`, 2);
      const command = "        run: bun run test:selection compiled-git-sources";
      const step = `      - name: Verify compiled Git sources without host Git
        env:
          LANDO_TEST_COMPILED_CLI: ./dist/${platform.binaryName}
${command}`;
      expect(job).toContain(step);
      expect(job.indexOf(`Build ${platform.id} binary`)).toBeLessThan(job.indexOf(step));
    }
  });

  test("builds the container helper once with Lando and hands it to every binary build", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const helper = findIndentedBlock(jobs, "container-helper", 2);

    expect(helper).toContain(
      "        run: bun core/bin/lando.ts setup --yes --provider=docker --skip-proxy --skip-install-ca --skip-shell-integration --skip-file-sync",
    );
    expect(helper).toContain("          bun run scripts/build-container-helper.ts --test");
    expect(helper).toContain("          bun run test:selection container-helper");
    expect(helper).toContain("          path: core/container-helper/dist/");
    expect(helper).not.toContain("setup-go");
    for (const platform of CI_PLATFORMS) {
      const build = findIndentedBlock(jobs, `build-${platform.id}`, 2);
      expect(build).toContain("      - name: Download container helper");
      expect(build).toContain("          path: core/container-helper/dist");
      expect(build.indexOf("Download container helper")).toBeLessThan(
        build.indexOf(`Build ${platform.id} binary`),
      );
    }
  });

  test("executes the downloaded helper natively on arm64 without a provider", async () => {
    // Given / When
    const jobs = findIndentedBlock(await readWorkflow(), "jobs");
    const helper = findIndentedBlock(jobs, "container-helper-arm64", 2);

    // Then
    expect(helper).toContain("    needs: [selection, container-helper]");
    expect(helper).toContain("    runs-on: ubuntu-24.04-arm");
    expect(helper).toContain("        run: bun install --frozen-lockfile");
    expect(helper).toContain(`        uses: ${pinnedAction("actions/download-artifact")}`);
    expect(helper).toContain("          name: container-helper");
    expect(helper).toContain("          path: core/container-helper/dist");
    expect(helper).toContain(
      "        run: chmod +x core/container-helper/dist/linux-*/lando-container-helper",
    );
    expect(helper).toContain("        run: bun run test:selection container-helper");
    expect(helper.indexOf("Download container helper")).toBeLessThan(
      helper.indexOf("bun run test:selection container-helper"),
    );
    expect(helper).not.toContain("setup-go");
    expect(helper).not.toContain("lando.ts setup");
    expect(helper).not.toContain("build-container-helper.ts");
  });

  test("builds and uploads the Linux x64 binary after static and codegen checks", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const buildLinux = findIndentedBlock(jobs, "build-linux-x64", 2);

    expect(buildLinux).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64, schema-snapshot, library-and-recipe-tests, container-helper]",
    );
    expect(buildLinux).toContain("    runs-on: ubuntu-24.04");
    expect(buildLinux).toContain("        run: bun run --filter='@lando/core' build:manifest");
    expect(buildLinux).not.toContain("build:host-proxy-shim");
    expect(buildLinux).not.toContain("build:log-file-helper");
    expect(buildLinux).not.toContain("dist/host-proxy");
    expect(buildLinux).not.toContain("dist/log-file-access");
    expect(buildLinux).not.toContain("linux-sidecars");
    expect(buildLinux).toContain(
      '          bun run scripts/build-compiled-binary.ts --target bun-linux-x64 --outfile ./dist/lando --version "$VERSION" --minify --sourcemap=external',
    );
    expect(buildLinux).toContain("          bun run scripts/sanitize-compiled-binary.ts ./dist/lando");
    expect(buildLinux).toContain("          test -f dist/lando");
    expect(buildLinux).toContain("          ./dist/lando --version");
    expect(buildLinux).toContain("          ./dist/lando --help");
    expect(buildLinux).toContain("          ./dist/lando shellenv");
    expect(buildLinux).toContain(`        uses: ${pinnedAction("actions/upload-artifact")}`);
    expect(buildLinux).toContain("            dist/THIRD_PARTY_NOTICES.md");
    expect(buildLinux).toContain("          bun run check:compiled-binary-notices");
    expect(buildLinux).toContain("        if: always()");
    expect(buildLinux).toContain("          name: lando-linux-x64");
    expect(buildLinux).toContain(
      "          path: |\n            dist/lando\n            dist/THIRD_PARTY_NOTICES.md\n",
    );
    expect(buildLinux).toContain("          if-no-files-found: ignore");
    expect(buildLinux).toContain("          retention-days: 14");

    expect(buildLinux.indexOf("./dist/lando --help")).toBeLessThan(
      buildLinux.indexOf("./dist/lando shellenv"),
    );
    expect(buildLinux.indexOf("./dist/lando shellenv")).toBeLessThan(
      buildLinux.indexOf(`uses: ${pinnedAction("actions/upload-artifact")}`),
    );
  });

  test("builds and smokes the darwin-arm64 binary with shellenv and 14-day retention", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const buildDarwin = findIndentedBlock(jobs, "build-darwin-arm64", 2);

    expect(buildDarwin).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64, schema-snapshot, library-and-recipe-tests, container-helper]",
    );
    expect(buildDarwin).toContain("    runs-on: macos-15");
    expect(buildDarwin).toContain("        run: bun run --filter='@lando/core' build:manifest");
    expect(buildDarwin).toContain(
      '          bun run scripts/build-compiled-binary.ts --target bun-darwin-arm64 --outfile ./dist/lando --version "$VERSION" --minify --sourcemap=external',
    );
    expect(buildDarwin).toContain("          bun run scripts/sanitize-compiled-binary.ts ./dist/lando");
    expect(buildDarwin).toContain("          test -f dist/lando");
    expect(buildDarwin).toContain("          ./dist/lando --version");
    expect(buildDarwin).toContain("          ./dist/lando --help");
    expect(buildDarwin).toContain("          ./dist/lando shellenv");
    expect(buildDarwin).toContain(`        uses: ${pinnedAction("actions/upload-artifact")}`);
    expect(buildDarwin).toContain("        if: always()");
    expect(buildDarwin).toContain("          name: lando-darwin-arm64");
    expect(buildDarwin).toContain(
      "          path: |\n            dist/lando\n            dist/THIRD_PARTY_NOTICES.md\n",
    );
    expect(buildDarwin).not.toContain("dist/host-proxy");
    expect(buildDarwin).not.toContain("dist/log-file-access");
    expect(buildDarwin).toContain("          if-no-files-found: ignore");
    expect(buildDarwin).toContain("          retention-days: 14");

    expect(buildDarwin.indexOf("./dist/lando --help")).toBeLessThan(
      buildDarwin.indexOf("./dist/lando shellenv"),
    );
    expect(buildDarwin.indexOf("./dist/lando shellenv")).toBeLessThan(
      buildDarwin.indexOf(`uses: ${pinnedAction("actions/upload-artifact")}`),
    );
  });

  test("builds and smokes the windows-x64 binary on windows-2022 with exit-code + UTF-8 coverage and 14-day retention", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const buildWindows = findIndentedBlock(jobs, "build-windows-x64", 2);

    expect(buildWindows).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64, schema-snapshot, library-and-recipe-tests, container-helper]",
    );
    expect(buildWindows).toContain("    runs-on: windows-2022");
    expect(buildWindows).not.toContain("Download Linux sidecars");
    expect(buildWindows).not.toContain("linux-sidecars");
    expect(buildWindows).not.toContain("build:host-proxy-shim");
    expect(buildWindows).not.toContain("build:log-file-helper");
    expect(buildWindows).not.toContain("dist/host-proxy");
    expect(buildWindows).not.toContain("dist/log-file-access");
    expect(buildWindows).toContain("        run: bun run --filter='@lando/core' build:manifest");
    expect(buildWindows).toContain(
      '          bun run scripts/build-compiled-binary.ts --target bun-windows-x64 --outfile ./dist/lando-windows-x64.exe --version "$VERSION" --minify --sourcemap=external',
    );
    expect(buildWindows).toContain(
      "          bun run scripts/sanitize-compiled-binary.ts ./dist/lando-windows-x64.exe",
    );
    expect(buildWindows).not.toContain("test -f dist/lando-windows-x64.exe");
    expect(buildWindows).toContain(
      "          bun run scripts/smoke-windows-binary.ts ./dist/lando-windows-x64.exe",
    );
    expect(buildWindows).not.toContain("shell: pwsh");
    expect(buildWindows).not.toContain("[Console]::OutputEncoding");
    expect(buildWindows).not.toContain("          ./dist/lando-windows-x64.exe --version");
    expect(buildWindows).not.toContain("          ./dist/lando-windows-x64.exe shellenv");
    expect(buildWindows).toContain(`        uses: ${pinnedAction("actions/upload-artifact")}`);
    expect(buildWindows).toContain("        if: always()");
    expect(buildWindows).toContain("          name: lando-windows-x64");
    expect(buildWindows).toContain(
      "          path: |\n            dist/lando-windows-x64.exe\n            dist/THIRD_PARTY_NOTICES.md\n",
    );
    expect(buildWindows).toContain("          if-no-files-found: ignore");
    expect(buildWindows).toContain("          retention-days: 14");

    expect(buildWindows.indexOf("--outfile ./dist/lando-windows-x64.exe")).toBeLessThan(
      buildWindows.indexOf("bun run scripts/smoke-windows-binary.ts"),
    );
    expect(buildWindows.indexOf("bun run scripts/smoke-windows-binary.ts")).toBeLessThan(
      buildWindows.indexOf(`uses: ${pinnedAction("actions/upload-artifact")}`),
    );
  });

  test("builds and smokes the darwin-x64 binary on the current Intel image with 14-day retention", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const buildDarwin = findIndentedBlock(jobs, "build-darwin-x64", 2);

    expect(buildDarwin).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64, schema-snapshot, library-and-recipe-tests, container-helper]",
    );
    expect(buildDarwin).toContain("    runs-on: macos-15-intel");
    expect(buildDarwin).toContain("        run: bun run --filter='@lando/core' build:manifest");
    expect(buildDarwin).toContain(
      '          bun run scripts/build-compiled-binary.ts --target bun-darwin-x64 --outfile ./dist/lando --version "$VERSION" --minify --sourcemap=external',
    );
    expect(buildDarwin).toContain("          bun run scripts/sanitize-compiled-binary.ts ./dist/lando");
    expect(buildDarwin).toContain("          test -f dist/lando");
    expect(buildDarwin).toContain("          ./dist/lando --version");
    expect(buildDarwin).toContain("          ./dist/lando --help");
    expect(buildDarwin).toContain("          ./dist/lando shellenv");
    expect(buildDarwin).toContain(`        uses: ${pinnedAction("actions/upload-artifact")}`);
    expect(buildDarwin).toContain("        if: always()");
    expect(buildDarwin).toContain("          name: lando-darwin-x64");
    expect(buildDarwin).toContain(
      "          path: |\n            dist/lando\n            dist/THIRD_PARTY_NOTICES.md\n",
    );
    expect(buildDarwin).not.toContain("dist/host-proxy");
    expect(buildDarwin).not.toContain("dist/log-file-access");
    expect(buildDarwin).toContain("          if-no-files-found: ignore");
    expect(buildDarwin).toContain("          retention-days: 14");

    expect(buildDarwin.indexOf("./dist/lando --help")).toBeLessThan(
      buildDarwin.indexOf("./dist/lando shellenv"),
    );
    expect(buildDarwin.indexOf("./dist/lando shellenv")).toBeLessThan(
      buildDarwin.indexOf(`uses: ${pinnedAction("actions/upload-artifact")}`),
    );
  });

  test("builds and smokes the linux-arm64 binary on the hosted ARM runner with 14-day retention", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const buildLinuxArm = findIndentedBlock(jobs, "build-linux-arm64", 2);

    expect(buildLinuxArm).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64, schema-snapshot, library-and-recipe-tests, container-helper]",
    );
    expect(buildLinuxArm).toContain("    runs-on: ubuntu-24.04-arm");
    expect(buildLinuxArm).toContain("        run: bun run --filter='@lando/core' build:manifest");
    expect(buildLinuxArm).toContain(
      '          bun run scripts/build-compiled-binary.ts --target bun-linux-arm64 --outfile ./dist/lando --version "$VERSION" --minify --sourcemap=external',
    );
    expect(buildLinuxArm).toContain("          bun run scripts/sanitize-compiled-binary.ts ./dist/lando");
    expect(buildLinuxArm).toContain("          test -f dist/lando");
    expect(buildLinuxArm).toContain("          ./dist/lando --version");
    expect(buildLinuxArm).toContain("          ./dist/lando --help");
    expect(buildLinuxArm).toContain("          ./dist/lando shellenv");
    expect(buildLinuxArm).toContain(`        uses: ${pinnedAction("actions/upload-artifact")}`);
    expect(buildLinuxArm).toContain("        if: always()");
    expect(buildLinuxArm).toContain("          name: lando-linux-arm64");
    expect(buildLinuxArm).toContain(
      "          path: |\n            dist/lando\n            dist/THIRD_PARTY_NOTICES.md\n",
    );
    expect(buildLinuxArm).not.toContain("dist/host-proxy");
    expect(buildLinuxArm).not.toContain("dist/log-file-access");
    expect(buildLinuxArm).toContain("          if-no-files-found: ignore");
    expect(buildLinuxArm).toContain("          retention-days: 14");

    expect(buildLinuxArm.indexOf("./dist/lando --help")).toBeLessThan(
      buildLinuxArm.indexOf("./dist/lando shellenv"),
    );
    expect(buildLinuxArm.indexOf("./dist/lando shellenv")).toBeLessThan(
      buildLinuxArm.indexOf(`uses: ${pinnedAction("actions/upload-artifact")}`),
    );
  });

  test("runs library API and recipe test layers on the Linux x64 runner matrix", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const tests = findIndentedBlock(jobs, "library-and-recipe-tests", 2);

    expect(tests).toContain("        runs-on: [ubuntu-26.04]");
    expect(tests).toContain("    runs-on: ${{ matrix.runs-on }}");
    expect(tests).toContain("        run: bun run test:selection library");
    expect(tests).toContain(
      "        if: ${{ !cancelled() && steps.codegen.outcome == 'success' }}\n        run: bun run test:selection recipes",
    );
  });

  test("runs generated guide scenarios on the Linux x64 runner matrix", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const guideScenariosRunner = findIndentedBlock(jobs, "guide-scenarios-linux-x64-runner", 2);

    expect(guideScenariosRunner).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64]",
    );
    expect(guideScenariosRunner).toContain("        runs-on: [ubuntu-26.04]");
    expect(guideScenariosRunner).toContain("    runs-on: ${{ matrix.runs-on }}");
    expect(guideScenariosRunner).toContain(`        uses: ${pinnedAction("oven-sh/setup-bun")}`);
    expect(guideScenariosRunner).toContain("          bun-version-file: .bun-version");
    expect(guideScenariosRunner).toContain("        run: bun install --frozen-lockfile");
    expect(guideScenariosRunner).toContain("        run: bun run codegen");
    expect(guideScenariosRunner).not.toContain("        run: bun run typecheck");
    expect(guideScenariosRunner).toContain("        run: bun run lint:guides");
    expect(guideScenariosRunner).toContain("        run: bun run check:guide-coverage");
    expect(guideScenariosRunner).toContain("          fetch-depth: 0");
    expect(guideScenariosRunner).toContain("      - name: Check guide drift");
    expect(guideScenariosRunner).toContain("        if: ${{ github.event_name == 'pull_request' }}");
    expect(guideScenariosRunner).toContain(
      "          GUIDE_DRIFT_BASE_SHA: ${{ github.event.pull_request.base.sha }}",
    );
    expect(guideScenariosRunner).toContain(
      "          GUIDE_DRIFT_HEAD_SHA: ${{ github.event.pull_request.head.sha }}",
    );
    expect(guideScenariosRunner).toContain("          GH_TOKEN: ${{ github.token }}");
    expect(guideScenariosRunner).toContain(
      '          GUIDE_DRIFT_PR_BODY="$(gh pr view ${{ github.event.pull_request.number }} --json body --jq .body)"',
    );
    expect(guideScenariosRunner).toContain("          export GUIDE_DRIFT_PR_BODY");
    expect(guideScenariosRunner).toContain("          bun run check:guide-drift");
    // The assignment stands alone so bash -e stops on a failed PR-body lookup.
    expect(guideScenariosRunner).not.toContain('--jq .body)" bun run check:guide-drift');
    expect(guideScenariosRunner).toContain("      - name: Run guide fixture parity tests");
    expect(guideScenariosRunner).toContain("        run: bun run test:selection guide-fixtures");
    expect(guideScenariosRunner).toContain(guideScenarioRunLine);
    expect(guideScenariosRunner).toContain(guideScenarioStepWithLiveOutput);
    expect(guideScenariosRunner).not.toContain("Run e2e smoke guide scenarios");
    expect(guideScenariosRunner).not.toContain("Download Linux x64 binary artifact");

    expect(guideScenariosRunner.indexOf("bun install --frozen-lockfile")).toBeLessThan(
      guideScenariosRunner.indexOf("bun run codegen"),
    );
    expect(guideScenariosRunner.indexOf("bun run codegen")).toBeLessThan(
      guideScenariosRunner.indexOf("bun run lint:guides"),
    );
    expect(guideScenariosRunner.indexOf("bun run lint:guides")).toBeLessThan(
      guideScenariosRunner.indexOf("bun run check:guide-coverage"),
    );
    expect(guideScenariosRunner.indexOf("bun run check:guide-coverage")).toBeLessThan(
      guideScenariosRunner.indexOf("bun run check:guide-drift"),
    );
    expect(guideScenariosRunner.indexOf("bun run check:guide-drift")).toBeLessThan(
      guideScenariosRunner.indexOf("bun run test:selection guide-fixtures"),
    );
    expect(guideScenariosRunner.indexOf("bun run test:selection guide-fixtures")).toBeLessThan(
      guideScenariosRunner.indexOf(guideScenarioRunCommand),
    );
  });

  test("splits the e2e smoke guide scenarios across Linux x64 runner shards", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const guideE2eRunner = findIndentedBlock(jobs, "guide-e2e-linux-x64-runner", 2);

    expect(guideE2eRunner).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64, build-linux-x64, runtime-bundle-linux-x64]",
    );
    expect(guideE2eRunner).toContain("        runs-on: [ubuntu-26.04]");
    expect(guideE2eRunner).toContain("        shard: [1, 2, 3]");
    expect(guideE2eRunner).toContain("    runs-on: ${{ matrix.runs-on }}");
    expect(guideE2eRunner).toContain("    timeout-minutes: 30");
    expect(guideE2eRunner).toContain("          fetch-depth: 0");
    expect(guideE2eRunner).toContain("        run: bun install --frozen-lockfile");
    expect(guideE2eRunner).toContain("        run: bun run codegen");
    expect(guideE2eRunner).not.toContain("bun run lint:guides");
    expect(guideE2eRunner).not.toContain(guideScenarioRunLine);
    expect(guideE2eRunner).toContain("      - name: Download Linux x64 binary artifact");
    expect(guideE2eRunner).toContain("          name: lando-linux-x64");
    expect(guideE2eRunner).toContain("        run: chmod +x dist/lando");
    expect(guideE2eRunner).toContain("      - name: Provision rootless runtime prerequisites");
    expect(guideE2eRunner).toContain("      - name: Download current-commit Linux x64 runtime bundle");
    expect(guideE2eRunner).toContain("      - name: Prepare provider via lando setup");
    expect(guideE2eRunner).toContain("          dist/lando setup --yes --provider=lando");
    expect(guideE2eRunner).toContain("      - name: Verify managed runtime socket");
    expect(guideE2eRunner).not.toContain(
      '          echo "LANDO_TEST_PODMAN_SOCKET=/tmp/podman.sock" >> "$GITHUB_ENV"',
    );
    expect(guideE2eRunner).not.toContain("      - name: Install Podman 6 toolchain");
    expect(guideE2eRunner).not.toContain("podman system service");
    expect(guideE2eRunner).toContain(
      [
        "      - name: Run e2e smoke guide scenarios",
        "        env:",
        '          LANDO_GUIDE_E2E: "1"',
        guideScenarioLiveOutputEnvLine,
        "          # A pull request checks out its merge commit, whose first parent is the current base branch.",
        "          CI_BASE_SHA: ${{ github.event_name == 'pull_request' && 'HEAD^1' || github.event.merge_group.base_sha }}",
        "          CI_HEAD_SHA: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}",
        '        run: LANDO_SCENARIO_E2E_BINARY="$GITHUB_WORKSPACE/dist/lando" bun run scripts/test-reporters/run-guide-scenarios.ts --smoke-e2e --include-changed --shard=${{ matrix.shard }}/3',
      ].join("\n"),
    );
    expect(guideE2eRunner).toContain("      - name: Teardown guide e2e provider");
    expect(guideE2eRunner).toContain("          dist/lando poweroff || true");
    expect(guideE2eRunner).toContain('          LANDO_PODMAN="$LANDO_USER_DATA_ROOT/runtime/bin/podman"');
    expect(guideE2eRunner).toContain("      - name: Upload guide e2e provider diagnostics");
    expect(guideE2eRunner).toContain("        if: failure()");
    expect(guideE2eRunner).toContain(`        uses: ${pinnedAction("actions/upload-artifact")}`);
    expect(guideE2eRunner).toContain(
      "          name: guide-scenario-transcripts-${{ github.run_id }}-${{ matrix.runs-on }}-shard${{ matrix.shard }}.zip",
    );
    expect(guideE2eRunner).toContain(
      "          name: guide-e2e-provider-diagnostics-${{ github.run_id }}-${{ matrix.runs-on }}-shard${{ matrix.shard }}.zip",
    );
    expect(guideE2eRunner).toContain("          path: dist/transcripts/guides/**/*.json");

    expect(guideE2eRunner.indexOf("bun run codegen")).toBeLessThan(
      guideE2eRunner.indexOf("Download Linux x64 binary artifact"),
    );
    expect(guideE2eRunner.indexOf("Download Linux x64 binary artifact")).toBeLessThan(
      guideE2eRunner.indexOf("Run e2e smoke guide scenarios"),
    );
    expect(guideE2eRunner.indexOf("Upload guide scenario transcripts")).toBeGreaterThan(
      guideE2eRunner.indexOf("Run e2e smoke guide scenarios"),
    );
  });

  test("runs generated guide scenarios on non-Linux-x64 platforms without e2e provider setup", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const guideScenarioJobs = [
      ["guide-scenarios-darwin-arm64", "macos-15"],
      ["guide-scenarios-darwin-x64", "macos-15-intel"],
      ["guide-scenarios-linux-arm64", "ubuntu-24.04-arm"],
      ["guide-scenarios-windows-x64", "windows-2022"],
      ["guide-scenarios-windows-arm64", "windows-11-arm"],
    ] as const;

    for (const [jobId, runsOn] of guideScenarioJobs) {
      const guideScenarios = findIndentedBlock(jobs, jobId, 2);

      expect(guideScenarios).toContain(
        "    needs: [selection, static-checks-platform, container-helper-arm64]",
      );
      expect(guideScenarios).toContain(`    runs-on: ${runsOn}`);
      expect(guideScenarios).toContain("          fetch-depth: 0");
      expect(guideScenarios).toContain("        run: bun run codegen");
      expect(guideScenarios).not.toContain("        run: bun run typecheck");
      expect(guideScenarios).toContain("        run: bun run lint:guides");
      expect(guideScenarios).toContain("        run: bun run check:guide-coverage");
      expect(guideScenarios).toContain("        run: bun run check:public-transcripts");
      expect(guideScenarios).toContain("      - name: Check guide drift");
      expect(guideScenarios).not.toContain("bun run test:selection guide-fixtures");
      if (jobId === "guide-scenarios-darwin-x64") {
        expect(guideScenarios).toContain(
          guideScenarioStepWithLiveOutput.replace("test/scenarios/generated/guides/**", "--non-live"),
        );
        expect(guideScenarios).not.toContain(guideScenarioRunLine);
      } else {
        expect(guideScenarios).toContain(guideScenarioStepWithLiveOutput);
      }
      expect(guideScenarios.split(guideScenarioLiveOutputEnvLine).length - 1).toBe(1);
      expect(guideScenarios).not.toContain("      - name: Run e2e smoke guide scenarios");
      expect(guideScenarios).not.toContain("      - name: Install Podman");
      expect(guideScenarios).not.toContain("      - name: Download Linux x64 binary artifact");
    }
    expect(workflow.split("run-guide-scenarios.ts --non-live").length - 1).toBe(1);
  });

  test("a split guide scenario cell runs one leg per --shard index of the same selection", () => {
    const GuideScenarioJob = Schema.Struct({
      strategy: Schema.optionalKey(
        Schema.Struct({
          "fail-fast": Schema.Boolean,
          matrix: Schema.Struct({ shard: Schema.optionalKey(Schema.Array(Schema.Number)) }),
        }),
      ),
      steps: Schema.Array(
        Schema.Struct({ name: Schema.optionalKey(Schema.String), run: Schema.optionalKey(Schema.String) }),
      ),
    });
    const { jobs } = Schema.decodeUnknownSync(
      Schema.Struct({ jobs: Schema.Record(Schema.String, Schema.Unknown) }),
    )(Bun.YAML.parse(renderCiWorkflow()));

    for (const platform of CI_PLATFORMS) {
      const jobId =
        platform.id === "linux-x64" ? "guide-scenarios-linux-x64-runner" : `guide-scenarios-${platform.id}`;
      const job = Schema.decodeUnknownSync(GuideScenarioJob)(jobs[jobId]);
      const run = job.steps.find((step) => step.name === "Run generated guide scenarios")?.run ?? "";
      const shards = platform.guideScenarioShards;

      expect({
        jobId,
        legs: job.strategy?.matrix.shard ?? [],
        shardArgs: run.match(/--shard(?:\$\{\{[^}]*\}\}|\S)*/g) ?? [],
        failFast: job.strategy?.["fail-fast"] ?? false,
      }).toEqual({
        jobId,
        legs: shards === 1 ? [] : Array.from({ length: shards }, (_, index) => index + 1),
        shardArgs: shards === 1 ? [] : [`--shard=\${{ matrix.shard }}/${shards}`],
        failFast: false,
      });
    }
  });

  test("runs startup and tooling perf budgets as a branch-protectable Linux x64 gate", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const perfBudget = findIndentedBlock(jobs, "perf-budget-linux-x64", 2);

    expect(perfBudget).toContain("    needs: [selection, build-linux-x64]");
    expect(perfBudget).toContain("    runs-on: ubuntu-26.04");
    expect(perfBudget).toContain("      - name: Download Linux x64 binary artifact");
    expect(perfBudget).toContain("          name: lando-linux-x64");
    expect(perfBudget).toContain("          path: dist");
    expect(perfBudget).toContain("      - name: Restore binary executable bit");
    expect(perfBudget).toContain("        run: chmod +x dist/lando");
    expect(perfBudget).toContain("      - name: Run tooling hot-path benchmark");
    expect(perfBudget).toContain("        run: bun run bench:tooling-hot-path -- --binary dist/lando");
    expect(perfBudget).toContain("      - name: Run OpenTUI startup benchmark");
    expect(perfBudget).toContain("        run: bun run bench:opentui-startup -- --binary dist/lando");
    expect(perfBudget).toContain("      - name: Run command alias routing benchmark");
    expect(perfBudget).toContain("        run: bun run bench:command-alias-routing -- --binary dist/lando");

    expect(perfBudget.indexOf("Download Linux x64 binary artifact")).toBeLessThan(
      perfBudget.indexOf("Restore binary executable bit"),
    );
    expect(perfBudget.indexOf("Restore binary executable bit")).toBeLessThan(
      perfBudget.indexOf("Run OpenTUI startup benchmark"),
    );
    expect(perfBudget.indexOf("Run OpenTUI startup benchmark")).toBeLessThan(
      perfBudget.indexOf("Run tooling hot-path benchmark"),
    );
    expect(perfBudget.indexOf("Run tooling hot-path benchmark")).toBeLessThan(
      perfBudget.indexOf("Run command alias routing benchmark"),
    );
  });

  test("prepares the Lando provider via lando setup with no manual socket bring-up", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const providerIntegration = findIndentedBlock(jobs, "provider-integration-linux-x64-runner", 2);

    expect(providerIntegration).toContain(
      "    needs: [selection, build-linux-x64, runtime-bundle-linux-x64, container-helper]",
    );
    expect(providerIntegration).toContain("        runs-on: [ubuntu-26.04]");
    expect(providerIntegration).toContain("        suite: [providers, core-live, engine, services]");
    expect(providerIntegration).toContain("      fail-fast: false");
    expect(providerIntegration).toContain("          LANDO_PROVIDER_TEST_SUITE: ${{ matrix.suite }}");
    expect(providerIntegration).toContain("    runs-on: ${{ matrix.runs-on }}");
    expect(providerIntegration).toContain("    timeout-minutes: 50");
    expect(providerIntegration).toContain("      - name: Regenerate derived sources");
    expect(providerIntegration.indexOf("Regenerate derived sources")).toBeLessThan(
      providerIntegration.indexOf("Run provider contract tests"),
    );
    expect(providerIntegration).toContain("      - name: Run provider contract tests");
    for (const provider of ["sdk", "lando", "docker", "podman"]) {
      expect(providerIntegration).toContain(`          bun run test:selection provider-contract-${provider}`);
    }

    expect(providerIntegration).toContain("      - name: Provision rootless runtime prerequisites");
    expect(providerIntegration).toContain("          sudo apt-get install -y uidmap fuse-overlayfs");
    expect(providerIntegration).toContain('grep -q "^$(id -un):" /etc/subuid');
    expect(providerIntegration).toContain("          sudo sysctl net.ipv4.ip_unprivileged_port_start=0");
    expect(providerIntegration).toContain(
      "          if test -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns; then",
    );
    expect(providerIntegration).toContain(
      "            sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0",
    );
    expect(providerIntegration).toContain("systemd.unified_cgroup_hierarchy");

    expect(providerIntegration).toContain("      - name: Download current-commit Linux x64 runtime bundle");
    expect(providerIntegration).toContain("          name: runtime-bundle-linux-x64-current");
    expect(providerIntegration).toContain("          path: dist/cache/runtime-bundle");
    expect(providerIntegration).not.toContain("      - name: Stage current-commit runtime bundle");
    expect(providerIntegration).not.toContain('          cp "$(command -v podman)" "$STAGE/podman"');
    expect(providerIntegration).toContain('export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"');
    expect(providerIntegration).toContain('mkdir -p "$XDG_RUNTIME_DIR"');
    expect(providerIntegration).not.toContain('          mkdir -p "$STAGE/bin"');
    expect(providerIntegration).not.toContain('          "$STAGE/bin/podman"');
    expect(providerIntegration).toContain("      - name: Build local runtime bundle manifest");
    expect(providerIntegration).toContain(
      "          test -f dist/cache/runtime-bundle/lando-runtime-linux-x64.tar.gz",
    );
    expect(providerIntegration).toContain(
      '          MANIFEST="$(bun run scripts/build-runtime-bundle.ts --local --platform linux-x64 --runtime-version "$RUNTIME_VERSION")"',
    );
    expect(providerIntegration).toContain(
      '          echo "LANDO_RUNTIME_BUNDLE_MANIFEST=$MANIFEST" >> "$GITHUB_ENV"',
    );
    expect(providerIntegration).toContain("      - name: Seed rootless containers user config");
    expect(providerIntegration).toContain('unqualified-search-registries = ["docker.io"]');
    expect(providerIntegration).toContain("      - name: Configure rootless overlay storage");
    expect(providerIntegration).toContain("          cat > dist/cache/runtime-bundle/storage.conf <<EOF");
    expect(providerIntegration).toContain(
      '          mount_program = "$LANDO_USER_DATA_ROOT/runtime/bin/fuse-overlayfs"',
    );
    expect(providerIntegration).toContain(
      '          echo "CONTAINERS_STORAGE_CONF=$GITHUB_WORKSPACE/dist/cache/runtime-bundle/storage.conf" >> "$GITHUB_ENV"',
    );
    expect(providerIntegration).toContain("      - name: Prepare provider via lando setup");
    expect(providerIntegration).toContain("          dist/lando setup --yes --provider=lando");
    expect(providerIntegration).toContain(
      '          echo "LANDO_CONFIG__default_provider_id=lando" >> "$GITHUB_ENV"',
    );

    expect(providerIntegration).toContain("      - name: Verify managed runtime socket");
    expect(providerIntegration).toContain(
      '          test -S "$LANDO_USER_DATA_ROOT/runtime/run/podman.sock"',
    );
    expect(providerIntegration).toContain(
      '          LANDO_PODMAN="$LANDO_USER_DATA_ROOT/runtime/bin/podman"',
    );
    expect(providerIntegration).toContain(
      '          LANDO_PODMAN_ARGS=(--root "$LANDO_USER_DATA_ROOT/runtime/storage" --runroot "$LANDO_USER_DATA_ROOT/runtime/run" --config "$LANDO_USER_DATA_ROOT/runtime/config")',
    );
    expect(providerIntegration).toContain("            docker.io/library/node:22-alpine\n");
    expect(providerIntegration).not.toContain("podman system service");
    expect(providerIntegration).toContain(
      '          echo "LANDO_TEST_PODMAN_SOCKET=$LANDO_USER_DATA_ROOT/runtime/run/podman.sock" >> "$GITHUB_ENV"',
    );
    expect(providerIntegration).not.toContain("/tmp/podman.sock");
    expect(providerIntegration).not.toContain("/tmp/podman-service.pid");
    expect(providerIntegration).not.toContain("      - name: Install Podman 6 toolchain");
    expect(providerIntegration).not.toContain("      - name: Assert Podman 6 host contract");
    expect(providerIntegration).not.toContain("      - name: Start Podman socket");
    expect(providerIntegration).not.toContain("      - name: Teardown Podman");
    expect(providerIntegration).toContain(
      "    needs: [selection, build-linux-x64, runtime-bundle-linux-x64, container-helper]",
    );
    expect(providerIntegration).toContain("          name: runtime-bundle-linux-x64-current");

    expect(providerIntegration).toContain("      - name: Configure Docker socket");
    expect(providerIntegration).toContain("          test -S /var/run/docker.sock");
    expect(providerIntegration).toContain(
      '          echo "LANDO_TEST_DOCKER_SOCKET=/var/run/docker.sock" >> "$GITHUB_ENV"',
    );

    expect(providerIntegration).toContain("      - name: Restore binary executable bit");
    expect(providerIntegration).toContain("        run: chmod +x dist/lando");
    expect(providerIntegration).toContain(
      "          bun run test:selection providers-core-live-2 2>&1 | tee /tmp/lando-provider-test-logs/core-live-2.log",
    );
    expect(providerIntegration).not.toContain("LANDO_MVP_BINARY_PATH");
    for (const selection of [
      "providers-lando",
      "providers-docker",
      "services-lando",
      "services-lando-package-installs",
    ]) {
      expect(providerIntegration).toContain(`          bun run test:selection ${selection}`);
    }
    expect(providerIntegration).toContain("      - name: Pre-pull container images");
    expect(providerIntegration).toContain('elif test "${{ matrix.suite }}" = engine; then');
    expect(providerIntegration).toContain("podman_images+=(docker.io/library/php:8.3-apache-bookworm)");
    expect(providerIntegration).toContain("          for attempt in 1 2 3; do");
    expect(providerIntegration).toContain(
      "            # Every supported Node major is pre-pulled from the service-type table.",
    );
    expect(providerIntegration).toContain("            docker.io/library/node:22\n");
    expect(providerIntegration).toContain("            docker.io/library/node:24\n");
    expect(providerIntegration).toContain("            docker.io/library/node:26\n");
    expect(providerIntegration).toContain("            docker.io/library/node:22-alpine\n");
    expect(providerIntegration).toContain("            docker.io/library/postgres:16\n");
    expect(providerIntegration).toContain("            docker.io/library/postgres:16-alpine\n");
    expect(providerIntegration).toContain("            docker.io/library/golang:1.22\n");
    expect(providerIntegration).toContain("            docker.io/library/alpine:3.21\n");
    expect(providerIntegration).toContain("            docker.io/axllent/mailpit:v1.30.1\n");
    expect(providerIntegration).toContain("            docker.io/library/memcached:1.6\n");
    expect(providerIntegration).toContain("            docker.io/valkey/valkey:8\n");
    expect(providerIntegration).toContain("          docker_pull_image docker.io/library/node:22-alpine");

    expect(providerIntegration).toContain("      - name: Teardown Lando runtime");
    expect(providerIntegration).toContain("          dist/lando poweroff");
    expect(providerIntegration).toContain(
      '          "$LANDO_PODMAN" "${LANDO_PODMAN_ARGS[@]}" ps -aq --filter "name=lando-" | xargs -r "$LANDO_PODMAN" "${LANDO_PODMAN_ARGS[@]}" rm -f || true',
    );
    expect(providerIntegration).not.toMatch(
      /Teardown Lando runtime[\s\S]*?podman ps -aq --filter "name=lando-" \| xargs -r podman rm/,
    );
    expect(providerIntegration).toContain("        if: always()");
    expect(providerIntegration).toContain("      - name: Collect provider diagnostics");
    expect(providerIntegration).toContain("        if: failure() || cancelled()");
    expect(providerIntegration).toContain('          journalctl --no-pager --since "-30 minutes"');
    expect(providerIntegration).toContain("      - name: Upload provider integration diagnostics");
    expect(providerIntegration).toContain(`        uses: ${pinnedAction("actions/upload-artifact")}`);
    expect(providerIntegration).toContain(
      "          name: provider-integration-diagnostics-linux-x64-${{ matrix.runs-on }}-${{ matrix.suite }}",
    );
    expect(providerIntegration).toContain(
      "provider-integration-linux-x64/${{ matrix.runs-on }}/${{ matrix.suite }} completed in",
    );
    expect(providerIntegration).toContain("          if-no-files-found: ignore");
    expect(providerIntegration).not.toContain("--silent");

    expect(providerIntegration.indexOf("Prepare provider via lando setup")).toBeLessThan(
      providerIntegration.indexOf("Run provider contract tests"),
    );
    expect(providerIntegration.indexOf("Build local runtime bundle manifest")).toBeLessThan(
      providerIntegration.indexOf("Prepare provider via lando setup"),
    );
    expect(providerIntegration.indexOf("LANDO_TEST_PODMAN_SOCKET")).toBeLessThan(
      providerIntegration.indexOf("bun run test:selection provider-contract-lando"),
    );
    expect(providerIntegration.indexOf("Teardown Lando runtime")).toBeGreaterThan(
      providerIntegration.indexOf("bun run test:selection provider-contract-docker"),
    );
    expect(providerIntegration.indexOf("Upload provider integration diagnostics")).toBeGreaterThan(
      providerIntegration.indexOf("Collect provider diagnostics"),
    );
  });

  test("runs every core live file exactly once across the two core live CI selections", async () => {
    const firstHalf = TEST_SELECTIONS.find(({ id }) => id === "providers-core-live-1");
    const secondHalf = TEST_SELECTIONS.find(({ id }) => id === "providers-core-live-2");
    if (firstHalf === undefined || secondHalf === undefined) throw new Error("Missing core live selection");

    const files = await collectTestFiles(repoRoot);
    const separatelySelected = TEST_SELECTIONS.filter(({ id }) => !id.startsWith("providers-core-live-"))
      .filter(({ jobs }) => jobs.some(({ job }) => job === "provider-integration-linux-x64-runner"))
      .flatMap((selection) => resolveTestSelection(selection, files));
    const liveFiles = files.filter(
      (file) => file.startsWith("core/test/live/") && !separatelySelected.includes(file),
    );
    const firstFiles = resolveTestSelection(firstHalf, files);
    const secondFiles = resolveTestSelection(secondHalf, files);
    expect(firstFiles).toContain("core/test/live/poweroff-live.integration.test.ts");
    expect(secondFiles).toContain("core/test/live/nginx-route-cli-live.integration.test.ts");
    expect([...firstFiles, ...secondFiles].sort()).toEqual(liveFiles);
  });

  test("runs every service integration file exactly once across the two CI selections", async () => {
    const services = TEST_SELECTIONS.find(({ id }) => id === "services-lando");
    const installs = TEST_SELECTIONS.find(({ id }) => id === "services-lando-package-installs");
    if (services === undefined || installs === undefined)
      throw new Error("Missing service integration selection");

    const files = await collectTestFiles(repoRoot);
    const formerSelection = files.filter((file) =>
      /^plugins\/service-lando\/test\/[^/]+\.integration\.test\.ts$/.test(file),
    );
    const serviceFiles = resolveTestSelection(services, files);
    const installFiles = resolveTestSelection(installs, files);
    expect(serviceFiles).toContain("plugins/service-lando/test/tomcat-config.integration.test.ts");
    expect(installFiles).toEqual(["plugins/service-lando/test/package-installs.integration.test.ts"]);
    expect([...serviceFiles, ...installFiles].sort()).toEqual(formerSelection);
  });

  test.skipIf(process.platform === "win32")(
    "partitions all Linux integration commands and propagates a failed suite",
    async () => {
      const jobs = findIndentedBlock(await readWorkflow(), "jobs");
      const providerIntegration = findIndentedBlock(jobs, "provider-integration-linux-x64-runner", 2);
      const step = providerIntegration.slice(
        providerIntegration.indexOf("      - name: Run provider integration tests"),
        providerIntegration.indexOf("      - name: Teardown Lando runtime"),
      );
      const runBlock = step.split("        run: |\n")[1];
      if (runBlock === undefined) throw new Error("Missing integration command dispatcher");
      const root = await mkdtemp(join(tmpdir(), "lando-ci-provider-suites-"));
      try {
        const script = runBlock.replace(/^ {10}/gm, "").replaceAll("/tmp/lando-provider-test-logs", root);
        const runSuite = async (
          suite: string,
          bunExit = 0,
          privateNginxEvidence = true,
          failedSelection = "",
        ) => {
          const receipt = join(root, `${suite}-${bunExit}-${privateNginxEvidence}.txt`);
          const stream = join(root, `${suite}-${bunExit}-${privateNginxEvidence}-stream.txt`);
          const stubs = [
            'tee() { command tee "$@" >> "$TEST_STREAM"; }',
            `bun() {
              printf "%s\\n" "$*" >> "$TEST_RECEIPT"
              echo "simulated Bun stderr" >&2
              if [[ "$*" == "run test:selection providers-core-live-2" && "$TEST_PRIVATE_NGINX" == true ]]; then
                echo 'NGINX_ROUTE_CLI_EVIDENCE {"privateFiles":true}'
              fi
              if [[ -z "$TEST_FAIL_SELECTION" || "$*" == "run test:selection $TEST_FAIL_SELECTION" ]]; then
                return "$TEST_BUN_EXIT_CODE"
              fi
              return 0
            }`,
          ].join("\n");
          const proc = Bun.spawn(["/bin/bash", "-e", "-o", "pipefail", "-c", `${stubs}\n${script}`], {
            cwd: root,
            env: {
              ...process.env,
              LANDO_PROVIDER_TEST_SUITE: suite,
              TEST_RECEIPT: receipt,
              TEST_STREAM: stream,
              TEST_BUN_EXIT_CODE: String(bunExit),
              TEST_FAIL_SELECTION: failedSelection,
              TEST_PRIVATE_NGINX: String(privateNginxEvidence),
            },
            stdout: "ignore",
            stderr: "pipe",
          });
          const [status, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
          return {
            status,
            stderr,
            stream: (await Bun.file(stream).exists()) ? await Bun.file(stream).text() : "",
            commands: (await Bun.file(receipt).exists())
              ? (await Bun.file(receipt).text()).trim().split("\n")
              : [],
          };
        };
        const providers = await runSuite("providers");
        expect(providers.status).toBe(0);
        const providerCommands = [
          "run test:selection providers-engine-parity",
          "run test:selection providers-core-live-1",
        ];
        expect(providers.commands).toEqual(providerCommands);
        const coreLive = await runSuite("core-live");
        expect(coreLive.status).toBe(0);
        expect(coreLive.commands).toEqual(["run test:selection providers-core-live-2"]);
        const engine = await runSuite("engine");
        expect(engine.status).toBe(0);
        expect(engine.commands).toEqual([
          "run test:selection providers-lando",
          "run test:selection providers-docker",
          "run test:selection providers-readiness",
          "run test:selection providers-ephemeral-data",
          "run test:selection providers-host-reachability",
          "run test:selection providers-listener-observation",
          "run test:selection providers-create-roundtrip",
          "run test:selection proxy-traefik-certificate-live",
          "run test:selection file-sync-mutagen-live",
          "run test:selection providers-sqlite-integrity",
          "run test:selection providers-sqlite-borrowed-mounts",
          "run test:selection providers-schedule",
          "run test:selection setup-elevation-terminal",
          "run test:selection services-lando-package-installs",
        ]);
        const services = await runSuite("services");
        expect(services.status).toBe(0);
        expect(services.commands).toEqual(["run test:selection services-lando"]);
        const cellCommands = [providers, coreLive, engine, services].flatMap(({ commands }) => commands);
        expect(new Set(cellCommands).size).toBe(cellCommands.length);
        const failedEngine = await runSuite("engine", 19, true, "services-lando-package-installs");
        expect(failedEngine.status).toBe(19);
        expect(failedEngine.commands).toEqual(engine.commands);
        const failedServices = await runSuite("services", 17);
        expect(failedServices.status).toBe(17);
        const failed = await runSuite("providers", 23);
        expect(failed.status).toBe(23);
        expect(failed.commands).toEqual(providerCommands);
        expect(failed.stream).toContain("simulated Bun stderr");
        const missingEvidence = await runSuite("core-live", 0, false);
        expect(missingEvidence.status).toBe(1);
        const unknown = await runSuite("unknown");
        expect(unknown.status).toBe(1);
        expect(unknown.commands).toEqual([]);
        expect(unknown.stderr).toContain("Unknown provider test suite: unknown");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("gates linux-x64 provider integration with a success-path platform-readiness doctor", async () => {
    // Given / When
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const providerIntegration = findIndentedBlock(jobs, "provider-integration-linux-x64-runner", 2);
    const doctorNeedle = "bun run scripts/platform-readiness-doctor.ts";
    const doctorAt = providerIntegration.indexOf(doctorNeedle);

    // Then
    expect(doctorAt).toBeGreaterThanOrEqual(0);
    const stepStart = providerIntegration.lastIndexOf("\n      - ", doctorAt);
    const stepEnd = providerIntegration.indexOf("\n      - ", doctorAt);
    const doctorStep = providerIntegration.slice(
      stepStart < 0 ? 0 : stepStart,
      stepEnd < 0 ? undefined : stepEnd,
    );
    expect(doctorStep).not.toContain("if: failure()");
    expect(doctorStep).not.toContain("|| true");
  });

  test("keeps Linux arm64 provider integration contract-only", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const providerIntegration = findIndentedBlock(jobs, "provider-integration-linux-arm64", 2);

    expect(providerIntegration).toContain("    needs: [selection, build-linux-arm64, container-helper]");
    expect(providerIntegration).toContain("    runs-on: ubuntu-24.04-arm");
    expect(providerIntegration).toContain("    timeout-minutes: 25");
    expect(providerIntegration).toContain("      - name: Run provider contract tests");
    for (const provider of ["sdk", "lando", "docker", "podman"]) {
      expect(providerIntegration).toContain(`          bun run test:selection provider-contract-${provider}`);
    }
    expect(providerIntegration).toContain("      - name: Restore binary executable bit");
    expect(providerIntegration).toContain("        run: chmod +x dist/lando");
    expect(providerIntegration).toContain("      - name: Upload provider integration diagnostics");
    expect(providerIntegration).not.toContain("      - name: Install Podman");
    expect(providerIntegration).not.toContain("      - name: Start Podman socket");
    expect(providerIntegration).not.toContain("      - name: Configure Docker socket");
    expect(providerIntegration).not.toContain("      - name: Pre-pull container images");
    expect(providerIntegration).not.toContain("          docker pull node:22-alpine");
    expect(providerIntegration).not.toContain("      - name: Run provider integration tests");
    expect(providerIntegration).not.toContain("          bun run test:selection providers-core-live-");
    expect(providerIntegration).not.toContain("          bun run test:selection providers-lando");
    expect(providerIntegration).not.toContain("          bun run test:selection providers-docker");
    expect(providerIntegration).not.toContain("          bun run test:selection services-lando");
  });

  test("caches native Linux runtime bundles and shares x64 with provider and guide setup", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const providerIntegration = findIndentedBlock(jobs, "provider-integration-linux-x64-runner", 2);
    const guideScenarios = findIndentedBlock(jobs, "guide-e2e-linux-x64-runner", 2);

    for (const [hostKey, runner] of [
      ["linux-x64", "ubuntu-24.04"],
      ["linux-arm64", "ubuntu-24.04-arm"],
    ]) {
      const runtimeBundle = findIndentedBlock(jobs, `runtime-bundle-${hostKey}`, 2);
      expect(runtimeBundle).toContain(`    runs-on: ${runner}\n`);
      expect(runtimeBundle).toContain(
        `        if: steps.runtime-bundle-cache.outputs.cache-hit != 'true'\n        run: bun run scripts/assemble-runtime-bundle.ts --platform ${hostKey}\n`,
      );
      expect(runtimeBundle).toContain(`          name: runtime-bundle-${hostKey}-current`);
      expect(runtimeBundle).toContain(
        `          path: dist/cache/runtime-bundle/lando-runtime-${hostKey}.tar.gz`,
      );
      expect(runtimeBundle).not.toContain("actions/setup-go@");
      expect(runtimeBundle).not.toContain("dtolnay/rust-toolchain@");
      expect(runtimeBundle).toContain(
        `          KEY="$(bun run scripts/assemble-runtime-bundle.ts --platform ${hostKey} --cache-key)"`,
      );
      expect(runtimeBundle).toContain("          key: ${{ steps.runtime-bundle-key.outputs.key }}");
      expect(runtimeBundle.indexOf("--cache-key")).toBeLessThan(
        runtimeBundle.indexOf("id: runtime-bundle-cache"),
      );
    }
    expect(providerIntegration).toContain(
      "    needs: [selection, build-linux-x64, runtime-bundle-linux-x64, container-helper]",
    );
    expect(providerIntegration).toContain("      - name: Download current-commit Linux x64 runtime bundle");
    expect(guideScenarios).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64, build-linux-x64, runtime-bundle-linux-x64]",
    );
    expect(guideScenarios).toContain("      - name: Download current-commit Linux x64 runtime bundle");
  });

  test("runs compiled Windows managed setup through machine and API reachability", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const runtimeBundle = findIndentedBlock(jobs, "runtime-bundle-win32-x64", 2);
    const providerIntegration = findIndentedBlock(jobs, "provider-integration-windows-x64", 2);

    expect(runtimeBundle).toContain("    runs-on: ubuntu-26.04");
    expect(runtimeBundle).toContain("      - name: Assemble current-commit Windows runtime bundle");
    expect(runtimeBundle).toContain(
      "        run: bun run scripts/assemble-runtime-bundle.ts --platform win32-x64",
    );
    expect(runtimeBundle).toContain("          name: runtime-bundle-win32-x64-current");
    expect(providerIntegration).toContain(
      "    needs: [selection, build-windows-x64, runtime-bundle-win32-x64, container-helper]",
    );
    expect(providerIntegration).toContain("      - name: Download current-commit Windows runtime bundle");
    expect(providerIntegration).toContain("      - name: Build local Windows runtime manifest");
    expect(providerIntegration).toContain(
      "          bun run scripts/windows-managed-setup-acceptance.ts --binary dist/lando-windows-x64.exe --report provider-diagnostics/windows-managed-setup.json",
    );
    expect(providerIntegration).toContain("      - name: Teardown Windows managed machine");
    expect(providerIntegration).toContain("& $podman machine rm --force lando");
    expect(providerIntegration).toContain("Remove-Item -Recurse -Force -ErrorAction SilentlyContinue");
    expect(providerIntegration).toContain("exit 0'");
    expect(providerIntegration).toContain("        if: always()");
    expect(providerIntegration.indexOf("Build local Windows runtime manifest")).toBeLessThan(
      providerIntegration.indexOf("windows-managed-setup-acceptance.ts"),
    );
    expect(providerIntegration.indexOf("windows-managed-setup-acceptance.ts")).toBeLessThan(
      providerIntegration.indexOf("Run provider contract tests"),
    );
  });

  test("generates the multi-platform build and provider integration matrix", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");

    for (const platform of [
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
      "windows-x64",
      "windows-arm64",
    ]) {
      const providerJob = findIndentedBlock(
        jobs,
        platform === "linux-x64"
          ? `provider-integration-${platform}-runner`
          : `provider-integration-${platform}`,
        2,
      );
      expect(workflow).toContain(`build-${platform}:`);
      expect(workflow).toContain(
        `provider-integration-${platform}${platform === "linux-x64" ? "-runner" : ""}:`,
      );
      expect(workflow).toContain(`name: lando-${platform}`);
      expect(providerJob.indexOf("Regenerate derived sources")).toBeLessThan(
        providerJob.indexOf("Run provider contract tests"),
      );
    }

    expect(workflow).toContain("runs-on: macos-15");
    expect(workflow).toContain("runs-on: macos-15-intel");
    expect(workflow).toContain("runs-on: ubuntu-24.04-arm");
    expect(workflow).toContain("runs-on: ubuntu-24.04");
    expect(workflow).toContain("runs-on: ubuntu-26.04");
    expect(workflow).toContain("runs-on: [ubuntu-26.04]");
    expect(workflow).toContain("runs-on: windows-2022");
    expect(workflow).toContain("runs-on: windows-11-arm");
    expect(workflow).toContain(
      '--target bun-windows-x64 --outfile ./dist/lando-windows-x64.exe --version "$VERSION" --minify --sourcemap=external',
    );
    expect(workflow).toContain(
      '--target bun-windows-arm64 --outfile ./dist/lando-windows-arm64.exe --version "$VERSION" --minify --sourcemap=external',
    );
    expect(workflow).toContain("bun run test:selection provider-contract-sdk");
  });

  test("builds and smokes the windows-arm64 binary on windows-11-arm without live provider integration", async () => {
    const workflow = await readWorkflow();
    const jobs = findIndentedBlock(workflow, "jobs");
    const buildWindows = findIndentedBlock(jobs, "build-windows-arm64", 2);
    const providerIntegration = findIndentedBlock(jobs, "provider-integration-windows-arm64", 2);

    expect(buildWindows).toContain("    runs-on: windows-11-arm");
    expect(buildWindows).toContain("    timeout-minutes: 35");
    expect(buildWindows).toContain(
      "    needs: [selection, static-checks-platform, container-helper-arm64, schema-snapshot, library-and-recipe-tests, container-helper]",
    );
    expect(buildWindows).not.toContain("Download Linux sidecars");
    expect(buildWindows).not.toContain("linux-sidecars");
    expect(buildWindows).toContain(
      '          bun run scripts/build-compiled-binary.ts --target bun-windows-arm64 --outfile ./dist/lando-windows-arm64.exe --version "$VERSION" --minify --sourcemap=external',
    );
    expect(buildWindows).toContain(
      "          bun run scripts/smoke-windows-binary.ts ./dist/lando-windows-arm64.exe",
    );
    expect(buildWindows).toContain("          name: lando-windows-arm64");
    expect(buildWindows).toContain(
      "          path: |\n            dist/lando-windows-arm64.exe\n            dist/THIRD_PARTY_NOTICES.md\n",
    );
    expect(buildWindows).toContain("          retention-days: 14");

    expect(providerIntegration).toContain("    needs: [selection, build-windows-arm64, container-helper]");
    expect(providerIntegration).toContain("    runs-on: windows-11-arm");
    expect(providerIntegration).toContain("    timeout-minutes: 20");
    expect(providerIntegration).toContain("          bun run test:selection provider-contract-sdk");
    expect(providerIntegration).not.toContain("windows-managed-setup-acceptance.ts");
    expect(providerIntegration).not.toContain("runtime-bundle-win32");
    expect(providerIntegration).not.toContain("win32-arm64");
  });
});

const driftStepScript = (workflow: string): string => {
  const lines = workflow.split("\n");
  const stepStart = lines.findIndex((line) => line.trim() === "- name: Check guide drift");
  expect(stepStart).toBeGreaterThanOrEqual(0);
  const runIndex = lines.findIndex((line, index) => index > stepStart && line.trim() === "run: |");
  expect(runIndex).toBeGreaterThan(stepStart);
  const runIndent = (lines[runIndex]?.match(/^\s*/) ?? [""])[0].length;
  const body: string[] = [];
  for (const line of lines.slice(runIndex + 1)) {
    const indent = (line.match(/^\s*/) ?? [""])[0].length;
    if (line.trim() !== "" && indent <= runIndent) break;
    if (line.trim() === "") continue;
    body.push(line.slice(runIndent + 2));
  }
  return body.join("\n");
};

test.skipIf(process.platform === "win32")(
  "the drift step fails when the PR-body lookup fails and passes the body when it succeeds",
  async () => {
    const workflow = await readWorkflow();
    const script = driftStepScript(workflow).replace("${{ github.event.pull_request.number }}", "1");
    expect(script).toContain("gh pr view 1 --json body --jq .body");

    const sandbox = await mkdtemp(join(tmpdir(), "lando-drift-step-"));
    try {
      const bin = join(sandbox, "bin");
      await mkdir(bin, { recursive: true });
      const record = join(sandbox, "record.txt");
      const scriptPath = join(sandbox, "step.sh");
      await writeFile(scriptPath, script);
      await writeFile(join(bin, "bun"), '#!/bin/sh\nprintf "%s" "$GUIDE_DRIFT_PR_BODY" > "$RECORD"\n', {
        mode: 0o755,
      });
      const runStep = async (ghBody: string | undefined) => {
        await writeFile(
          join(bin, "gh"),
          ghBody === undefined ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\nprintf "%s\\n" "${ghBody}"\n`,
          { mode: 0o755 },
        );
        await rm(record, { force: true });
        const child = Bun.spawn(["bash", "--noprofile", "--norc", "-eo", "pipefail", scriptPath], {
          cwd: sandbox,
          env: { PATH: `${bin}:/usr/bin:/bin`, HOME: sandbox, RECORD: record },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        const recorded = (await Bun.file(record).exists()) ? await Bun.file(record).text() : undefined;
        return { code, stderr, recorded };
      };

      const failed = await runStep(undefined);
      expect(failed.code).not.toBe(0);
      expect(failed.recorded).toBeUndefined();

      const passed = await runStep("Reviewed body");
      expect(passed.code).toBe(0);
      expect(passed.recorded).toBe("Reviewed body");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  },
  20000,
);

describe("main CI failure reporter", () => {
  const CiJobs = Schema.Struct({
    permissions: Schema.Record(Schema.String, Schema.String),
    jobs: Schema.Record(
      Schema.String,
      Schema.Struct({
        if: Schema.optionalKey(Schema.String),
        needs: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
        permissions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        "continue-on-error": Schema.optionalKey(Schema.Boolean),
      }),
    ),
  });
  const parsed = () => Schema.decodeUnknownSync(CiJobs)(Bun.YAML.parse(renderCiWorkflow()));

  test("waits for every job that may not fail and is the only job with issue permission", () => {
    const { jobs, permissions } = parsed();
    const reporter = jobs["report-failure"];
    expect([...(Array.isArray(reporter?.needs) ? reporter.needs : [])].sort()).toEqual(
      Object.entries(jobs)
        .filter(([id, job]) => id !== "report-failure" && job["continue-on-error"] !== true)
        .map(([id]) => id)
        .sort(),
    );
    expect(permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(reporter?.permissions).toEqual({ actions: "read", issues: "write" });
    expect(
      Object.entries(jobs)
        .filter(([, job]) => job.permissions?.issues !== undefined)
        .map(([id]) => id),
    ).toEqual(["report-failure"]);
  });

  test.each([
    ["push", "refs/heads/main", false, true],
    ["push", "refs/heads/main", true, false],
    ["pull_request", "refs/pull/1/merge", false, false],
    ["merge_group", "refs/heads/gh-readonly-queue/main/pr-1", false, false],
    ["workflow_dispatch", "refs/heads/main", false, false],
  ] as const)("reports for %s on %s (run cancelled: %p): %p", (event, ref, runCancelled, expected) => {
    const condition = parsed().jobs["report-failure"]?.if;
    if (condition === undefined) throw new TypeError("Missing reporter condition");
    const evaluate = new Function("cancelled", "github", `return (${condition.slice(3, -2)});`);
    expect(evaluate(() => runCancelled, { event_name: event, ref })).toBe(expected);
  });

  test.skipIf(process.platform === "win32")("files main failures under their own issue title", async () => {
    await using fixture = await createMaintenanceFixture({ domain: "tomcat" });
    const result = await fixture.failure(
      renderCiWorkflow(),
      [{ number: 7, title: "nightly automation failure" }],
      {
        "guide-scenarios-linux-arm64": { result: "failure" },
        ci: { result: "failure" },
        "build-linux-x64": { result: "success" },
      },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    const commands = await fixture.commands();
    expect(commands.match(/^gh issue (create|comment) /gm)).toEqual(["gh issue create "]);
    expect(commands).toContain("gh issue create --title main CI failure --body");
    expect(commands).toContain("--assignee AaronFeledy");
    expect(
      (await fixture.issueBody())
        .match(/^Failed jobs: (.+)$/m)?.[1]
        ?.split(", ")
        .sort(),
    ).toEqual(["ci", "guide-scenarios-linux-arm64"]);
  });
});
