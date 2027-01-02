import { CI_PLATFORMS } from "./ci-platforms.ts";

interface TestSelectors {
  readonly id: string;
  readonly paths: readonly string[];
  readonly ignore?: readonly string[];
}

interface TestSelectionBase extends TestSelectors {
  readonly args?: readonly string[];
  /** Run as `bun --no-orphans test`, killing every descendant on exit; live suites keep their daemons. */
  readonly noOrphans?: true;
  readonly usesInheritedLivePodmanRoots?: true;
  /** The suite can use the worktree CLI without requesting runner-owned Podman roots. */
  readonly usesDefaultLiveCli?: true;
  readonly unit?: "exclude";
  readonly runner?: "go";
  readonly jobs: readonly { readonly workflow: string; readonly job: string }[];
}

type TestSelectionProvider =
  | { readonly needs?: undefined; readonly liveProvider?: undefined }
  | { readonly needs: string; readonly liveProvider: boolean };

export type TestSelection = TestSelectionBase & TestSelectionProvider;

export interface ContributorTestPreset extends TestSelectors {
  readonly kind: "preset";
}

export const UNIT_SHARD_COUNT = 4;
export const NIGHTLY_TIER_TESTS = ["core/test/build/linux-acceptance-criteria-10-14.test.ts"] as const;
const builds = CI_PLATFORMS.map(({ id }) => ({ workflow: "ci.yml", job: `build-${id}` }));
const providers = CI_PLATFORMS.map(({ id }) => ({
  workflow: "ci.yml",
  job: `provider-integration-${id}${id === "linux-x64" ? "-runner" : ""}`,
}));
const live = [{ workflow: "ci.yml", job: "provider-integration-linux-x64-runner" }] as const;
// Compiles every extension for three PHP versions, too long for a pull request.
const phpExtensionCatalog = "plugins/service-lando/test/php-extension-catalog.integration.test.ts";
const servicePackageInstalls = ["plugins/service-lando/test/package-installs.integration.test.ts"] as const;
// CI runs service-lando integration in two matrix cells. These files share the second cell with
// the package installs; every other service-lando file, including a new one, runs in the first.
const servicesSecondCell = [
  "plugins/service-lando/test/http-error-pages-live.integration.test.ts",
  "plugins/service-lando/test/php-prerequisites.integration.test.ts",
  "plugins/service-lando/test/php-xhprof.integration.test.ts",
  "plugins/service-lando/test/profile-commands.integration.test.ts",
];
const mssqlActivation = "core/test/live/mssql-activation-live.integration.test.ts";
const setupElevationTerminal = [
  "core/test/live/setup-elevation-pty-live.integration.test.ts",
  "core/test/live/root-ownership-repair-pty-live.integration.test.ts",
];
const routerEngineRefusal = "core/test/live/router-engine-refusal-live.integration.test.ts";
const nativeAppLifecycle = "core/test/live/native-app-lifecycle-live.integration.test.ts";
const separatelySelectedLiveTests = [
  mssqlActivation,
  routerEngineRefusal,
  nativeAppLifecycle,
  ...setupElevationTerminal,
];
// CI runs `core/test/live` in three matrix cells. Each cell runs a consecutive part of the order
// the Ubuntu runner's directory walk gave the whole tree in one cell, because some suites still
// depend on file order (#2231). The first two parts are fixed lists; new files join the third.
const coreLiveFirstPart = [
  "core/test/live/start-scanner-live.integration.test.ts",
  "core/test/live/convergence-cli.test.ts",
  "core/test/live/dump-stdio-live.integration.test.ts",
  "core/test/live/secret-postgres-live.integration.test.ts",
  "core/test/live/shared-engine-data-roots-live.integration.test.ts",
  "core/test/live/scratch-fork-live.integration.test.ts",
  "core/test/live/database-credentials-live.integration.test.ts",
  "core/test/live/mssql-transfer-failure-live.integration.test.ts",
  "core/test/live/mcp-command-completion-live.integration.test.ts",
  "core/test/live/git-worktree-apps-live.integration.test.ts",
  "core/test/live/data-root-isolation-live.integration.test.ts",
  "core/test/live/global-traefik-live.integration.test.ts",
];
const coreLiveSecondPart = [
  "core/test/live/config-drift-live.integration.test.ts",
  "core/test/live/mariadb-snapshot-journey-live.integration.test.ts",
  "core/test/live/service-certificates-live.integration.test.ts",
  "core/test/live/built-image-reclamation-live.integration.test.ts",
  "core/test/live/poweroff-live.integration.test.ts",
  "core/test/live/route-filters-live.integration.test.ts",
  "core/test/live/nginx-root-home-upgrade-live.integration.test.ts",
  "core/test/live/native-init-cli-live.integration.test.ts",
  "core/test/live/proxy-diagnostics-live.integration.test.ts",
  "core/test/live/postgres-transfer-gzip-live.integration.test.ts",
  "core/test/live/mssql-transfer-roundtrip-live.integration.test.ts",
  "core/test/live/compensation-failure-live.integration.test.ts",
  "core/test/live/php-route-cli-live.integration.test.ts",
];
const helperJobs = [
  "ci.yml",
  "nightly.yml",
  "drupal-journey.yml",
  "rails-journey.yml",
  "install-lifecycle.yml",
  "platform-readiness.yml",
  "provider-matrix.yml",
  "workflow-performance.yml",
].map((workflow) => ({ workflow, job: "container-helper" }));

export const TEST_SELECTIONS = [
  {
    id: "windows-private-file-access",
    paths: [
      "state-store/test/state-store/private-file-access.test.ts",
      "state-store/test/state-store/replaced-access.test.ts",
      "engine/test/subsystems/host-proxy/run-directory.test.ts",
    ],
    jobs: [{ workflow: "ci.yml", job: "static-checks-platform" }],
  },
  {
    id: "windows-program-lookup",
    paths: ["core/test/bin/program-lookup.test.ts"],
    jobs: [{ workflow: "ci.yml", job: "static-checks-platform" }],
  },
  {
    id: "shell-dialect",
    paths: [
      "engine/test/services/bun-shell-dialect.test.ts",
      "engine/test/services/bun-shell-dialect-conformance.test.ts",
      "landofile/test/tooling-shell-binding-differential.test.ts",
    ],
    unit: "exclude",
    jobs: [{ workflow: "ci.yml", job: "static-checks-platform" }],
  },
  {
    id: "host-tree-copy-portable",
    paths: [
      "data-mover/test/host-file.test.ts",
      "data-mover/test/host-tree-copy.test.ts",
      "data-mover/test/host-tree-copy-files.test.ts",
      "data-mover/test/host-tree-copy-links.test.ts",
      "data-mover/test/host-tree-projection-windows.test.ts",
      "data-mover/test/local-provider-free.test.ts",
    ],
    jobs: [{ workflow: "ci.yml", job: "static-checks-platform" }],
  },
  {
    id: "staged-create-portable",
    paths: ["managed-file/test/staged-create.test.ts"],
    jobs: [{ workflow: "ci.yml", job: "static-checks-platform" }],
  },
  {
    id: "git-portable",
    noOrphans: true,
    paths: [
      "git/test/commits-preserved.test.ts",
      "git/test/folder-deletion.test.ts",
      "git/test/git-trust.test.ts",
      "git/test/inert-bundle-allocation.test.ts",
      "git/test/inert-bundle-ref.test.ts",
      "git/test/inert-bundle.test.ts",
      "git/test/inert-byte-stream.test.ts",
      "git/test/inert-commit-proof.test.ts",
      "git/test/inert-effective-config.test.ts",
      "git/test/inert-filesystem.test.ts",
      "git/test/inert-patch-recheck.test.ts",
      "git/test/inert-patch.test.ts",
      "git/test/inert-ref-publication.test.ts",
      "git/test/inert-submodules.test.ts",
      "git/test/inert-worktree.test.ts",
      "git/test/linked-worktree.test.ts",
      "git/test/owned-directory.test.ts",
      "git/test/project-config-programs.test.ts",
      "git/test/ref-identity.test.ts",
      "git/test/repository.test.ts",
      "git/test/staging.test.ts",
      "git/test/workspace-fetch.test.ts",
      "git/test/workspace-removal.test.ts",
      "git/test/workspace-remove.test.ts",
      "git/test/workspace-repository.test.ts",
      "git/test/workspace-transfer.test.ts",
      "git/test/worktree-create.test.ts",
      "git/test/worktree-programs.test.ts",
      "git/test/worktree-remove.test.ts",
    ],
    jobs: [{ workflow: "ci.yml", job: "static-checks-platform" }],
  },
  {
    id: "guide-fixtures",
    noOrphans: true,
    paths: [
      "landofile/test/pipeline/golden-corpus.test.ts",
      "landofile/test/provenance-invariant.test.ts",
      "sdk/test/schema/landofile-parity.test.ts",
      "core/test/guides/fixture-lint-plan-parity.test.ts",
    ],
    jobs: [{ workflow: "ci.yml", job: "guide-scenarios-linux-x64-runner" }],
  },
  {
    id: "native-lock",
    paths: [
      "engine/test/workspaces/transients.test.ts",
      "state-store/test/state/lock-probe.test.ts",
      "state-store/test/state/native-lock.test.ts",
      "state-store/test/state/native-lock-errors.test.ts",
      "state-store/test/state/native-lock-reliability.test.ts",
      "state-store/test/state/stage-claims.test.ts",
    ],
    unit: "exclude",
    jobs: [{ workflow: "ci.yml", job: "static-checks-platform" }],
    needs: "Kernel advisory locks across processes on every OS",
    liveProvider: false,
  },
  {
    id: "compiled-native-lock",
    paths: ["state-store/test/state/native-lock-compiled.test.ts"],
    unit: "exclude",
    jobs: builds,
    needs: "Compiled advisory-lock holder fixture (bun build --compile)",
    liveProvider: false,
  },
  {
    id: "process-signals",
    paths: ["core/test/cli/process-signals.test.ts"],
    jobs: [{ workflow: "ci.yml", job: "process-signal-tests-darwin" }],
  },
  {
    id: "loopback-forwarder-darwin",
    paths: ["plugins/proxy-traefik/test/loopback-forwarder-darwin.integration.test.ts"],
    unit: "exclude",
    jobs: [{ workflow: "ci.yml", job: "process-signal-tests-darwin" }],
    needs: "Unprivileged macOS GUI launchd domain and free TCP ports 80 and 443",
    liveProvider: false,
  },
  {
    id: "compiled-opentui",
    paths: ["core/test/build/opentui-compiled-acceptance.integration.test.ts"],
    jobs: builds,
    needs: "Native release binary and real PTY",
    liveProvider: false,
  },
  {
    id: "compiled-host-execution",
    paths: [
      "core/test/build/compiled-project-isolation.integration.test.ts",
      "core/test/build/host-execution-compiled.integration.test.ts",
      "core/test/build/host-execution-directory.test.ts",
      "core/test/build/plugin-authoring-compiled.integration.test.ts",
      "core/test/build/update-signature-compiled.integration.test.ts",
      "core/test/plugins/authoring-kit-validation.test.ts",
      "core/test/scripts/install-windows-compiled.integration.test.ts",
      "core/test/scripts/install-windows.test.ts",
      "engine/test/install/windows-file.test.ts",
      "paths/test/host-directory.test.ts",
    ],
    jobs: builds,
    needs: "LANDO_TEST_COMPILED_CLI",
    liveProvider: false,
  },
  {
    id: "compiled-renderer-output",
    paths: [
      "core/test/build/renderer-output-compiled.integration.test.ts",
      "engine/test/runtime/libc.test.ts",
    ],
    jobs: builds,
    needs: "LANDO_TEST_COMPILED_CLI and native terminal",
    liveProvider: false,
  },
  {
    id: "compiled-git-sources",
    paths: ["core/test/build/git-sources-compiled.integration.test.ts"],
    jobs: builds,
    needs: "LANDO_TEST_COMPILED_CLI and Git only for the fixture server",
    liveProvider: false,
  },
  {
    id: "compiled-template-rendering",
    paths: [
      "core/test/build/template-rendering-compiled.integration.test.ts",
      "core/test/build/template-create-compiled.integration.test.ts",
      "core/test/build/recipe-support-files-compiled.integration.test.ts",
      "core/test/recipes/prompts/editor-command.test.ts",
    ],
    jobs: builds,
    needs: "LANDO_TEST_COMPILED_CLI",
    liveProvider: false,
  },
  {
    id: "provider-contract-sdk",
    paths: ["sdk/test/contract/provider.test.ts", "sdk/test/contract/service.test.ts"],
    jobs: providers,
  },
  {
    id: "provider-contract-lando",
    paths: [
      "plugins/provider-lando/test/contract.test.ts",
      "plugins/provider-lando/test/contract.integration.test.ts",
    ],
    jobs: providers,
    needs: "LANDO_TEST_PODMAN_SOCKET for live cases",
    liveProvider: true,
  },
  {
    id: "provider-contract-docker",
    paths: [
      "plugins/provider-docker/test/contract.test.ts",
      "plugins/provider-docker/test/contract.integration.test.ts",
    ],
    jobs: providers,
    needs: "Docker socket for live cases",
    liveProvider: true,
  },
  {
    id: "provider-contract-podman",
    paths: [
      "plugins/provider-podman/test/contract.test.ts",
      "plugins/provider-podman/test/contract.integration.test.ts",
    ],
    jobs: providers,
    needs: "LANDO_TEST_PODMAN_SOCKET for live cases",
    liveProvider: true,
  },
  {
    id: "provider-capabilities",
    paths: ["plugins/provider-podman/test/capabilities.test.ts"],
    jobs: providers,
  },
  {
    id: "providers-engine-parity",
    paths: ["container-runtime/test/fake-engine-parity.integration.test.ts"],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET",
    liveProvider: true,
  },
  {
    id: "providers-core-live-1",
    usesInheritedLivePodmanRoots: true,
    paths: coreLiveFirstPart,
    jobs: live,
    needs: "Live provider socket and compiled CLI; shared-engine-data-roots uses the explicit Podman socket",
    liveProvider: true,
  },
  {
    id: "providers-core-live-2",
    usesInheritedLivePodmanRoots: true,
    paths: coreLiveSecondPart,
    jobs: live,
    needs: "Live provider socket and compiled CLI",
    liveProvider: true,
  },
  {
    id: "providers-core-live-3",
    usesInheritedLivePodmanRoots: true,
    paths: ["core/test/live/"],
    ignore: [...separatelySelectedLiveTests, ...coreLiveFirstPart, ...coreLiveSecondPart],
    jobs: live,
    needs: "Live provider socket and compiled CLI",
    liveProvider: true,
  },
  {
    id: "providers-mssql-activation",
    usesInheritedLivePodmanRoots: true,
    paths: [mssqlActivation],
    jobs: live,
    needs: "Linux x64, live Podman socket, and compiled CLI",
    liveProvider: true,
  },
  {
    id: "native-app-lifecycle",
    paths: [nativeAppLifecycle],
    jobs: [{ workflow: "ci.yml", job: "provider-integration-windows-x64" }],
    needs:
      "LANDO_TEST_APP_LIFECYCLE=lando or docker, a compiled CLI, and lando setup already run in the same roots",
    liveProvider: true,
  },
  {
    id: "setup-elevation-terminal",
    paths: setupElevationTerminal,
    jobs: live,
    needs:
      "LANDO_TEST_PODMAN_SOCKET that builds images with egress (apt, mkcert download) and a compiled CLI",
    liveProvider: true,
  },
  {
    id: "providers-lando",
    paths: [
      "plugins/provider-lando/test/*.integration.test.ts",
      "container-runtime/test/dependency-environments.integration.test.ts",
    ],
    jobs: live,
    needs: "Live managed Podman runtime; some cases require native opt-ins",
    liveProvider: true,
  },
  {
    id: "providers-docker",
    paths: [
      "plugins/provider-docker/test/*.integration.test.ts",
      "container-runtime/test/dependency-environments.integration.test.ts",
    ],
    jobs: live,
    needs: "LANDO_TEST_DOCKER_SOCKET",
    liveProvider: true,
  },
  {
    id: "services-lando",
    usesDefaultLiveCli: true,
    paths: ["plugins/service-lando/test/*.integration.test.ts"],
    ignore: [...servicePackageInstalls, ...servicesSecondCell, phpExtensionCatalog],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET; architecture and opt-in prerequisites",
    liveProvider: true,
  },
  {
    id: "services-lando-2",
    paths: servicesSecondCell,
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET; architecture and opt-in prerequisites",
    liveProvider: true,
  },
  {
    id: "services-lando-package-installs",
    paths: servicePackageInstalls,
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET; architecture and opt-in prerequisites",
    liveProvider: true,
  },
  {
    id: "providers-readiness",
    paths: [
      "core/test/cli/start-readiness.integration.test.ts",
      "core/test/services/provider-gate.integration.test.ts",
    ],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET",
    liveProvider: true,
  },
  {
    id: "providers-ephemeral-data",
    paths: ["container-runtime/test/ephemeral-data-helpers.integration.test.ts"],
    jobs: live,
    needs: "LANDO_TEST_DOCKER_SOCKET",
    liveProvider: true,
  },
  {
    id: "providers-host-reachability",
    paths: ["plugins/provider-podman/test/host-reachability.integration.test.ts"],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET",
    liveProvider: true,
  },
  {
    id: "providers-listener-observation",
    paths: [
      "container-runtime/test/listener-observation.integration.test.ts",
      "container-runtime/test/publish-refusal.integration.test.ts",
    ],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET and LANDO_TEST_DOCKER_SOCKET in Linux engine CI",
    liveProvider: true,
  },
  {
    id: "providers-create-roundtrip",
    paths: ["container-runtime/test/create-inspect-replan.integration.test.ts"],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET and LANDO_TEST_DOCKER_SOCKET in Linux engine CI",
    liveProvider: true,
  },
  {
    id: "proxy-traefik-certificate-live",
    paths: [
      "plugins/proxy-traefik/test/router-certificate-publication.integration.test.ts",
      "plugins/proxy-traefik/test/backend-tls-live.integration.test.ts",
      "plugins/proxy-traefik/test/template-literals-live.integration.test.ts",
      "plugins/proxy-traefik/test/published-listeners-live.integration.test.ts",
    ],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET",
    liveProvider: true,
  },
  {
    id: "router-refused-ports",
    usesDefaultLiveCli: true,
    paths: [routerEngineRefusal, "container-runtime/test/publish-refusal.integration.test.ts"],
    jobs: live,
    needs:
      "Linux with privileged low ports, rootless Podman, rootful Docker, plain and capability-enabled CLI",
    liveProvider: true,
  },
  {
    id: "file-sync-mutagen-live",
    paths: ["plugins/file-sync-mutagen/test/process-client-live.integration.test.ts"],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET and a docker CLI",
    liveProvider: true,
  },
  {
    id: "providers-sqlite-integrity",
    paths: ["plugins/sql/test/sqlite-integrity.integration.test.ts"],
    jobs: live,
    needs: "LANDO_TEST_DOCKER_SOCKET",
    liveProvider: true,
  },
  {
    id: "providers-sqlite-borrowed-mounts",
    paths: ["plugins/sql/test/sqlite-borrowed-mounts.integration.test.ts"],
    jobs: live,
    needs: "LANDO_TEST_DOCKER_SOCKET",
    liveProvider: true,
  },
  {
    id: "providers-schedule",
    paths: ["plugins/schedule/test/schedule.integration.test.ts"],
    jobs: live,
    needs: "LANDO_TEST_PODMAN_SOCKET or LANDO_TEST_DOCKER_SOCKET",
    liveProvider: true,
  },
  {
    id: "schema-snapshot-artifacts",
    paths: ["core/test/build/schema-snapshot-artifacts.test.ts"],
    unit: "exclude",
    jobs: [{ workflow: "ci.yml", job: "schema-snapshot" }],
    needs: "Generated schema artifacts from bun run codegen",
    liveProvider: false,
  },
  {
    id: "library",
    paths: ["core/test/library/", "sdk/test/library/"],
    unit: "exclude",
    jobs: [{ workflow: "ci.yml", job: "library-and-recipe-tests" }],
  },
  {
    id: "recipes",
    paths: ["core/test/recipes/", "core/test/cli/init.canonical-recipes.test.ts"],
    unit: "exclude",
    jobs: [{ workflow: "ci.yml", job: "library-and-recipe-tests" }],
  },
  {
    id: "docs",
    paths: ["docs/test/"],
    ignore: ["**/*.integration.test.ts"],
    noOrphans: true,
    unit: "exclude",
    jobs: [{ workflow: "ci.yml", job: "docs-build" }],
  },
  {
    id: "unit-isolation",
    noOrphans: true,
    paths: [
      "core/test/cli/doctor.test.ts",
      "core/test/cli/doctor-report.test.ts",
      "core/test/cli/doctor-plugin-metadata.test.ts",
      "core/test/codegen/guide-scenarios.test.ts",
      "core/test/plugins/bundled.test.ts",
      "plugins/provider-lando/test/plugin-descriptor.test.ts",
      "plugins/provider-lando/test/package.test.ts",
    ],
    jobs: [{ workflow: "ci.yml", job: "test-isolation-linux-x64" }],
  },
  {
    id: "container-helper",
    paths: ["core/test/container-helper/helper.integration.test.ts"],
    jobs: [...helperJobs, { workflow: "ci.yml", job: "container-helper-arm64" }],
    needs: "Real native Go container helper",
    liveProvider: false,
  },
  {
    id: "container-helper-go",
    paths: ["core/container-helper/**/*_test.go"],
    runner: "go",
    jobs: helperJobs,
    needs: "Containerized Go helper builder",
    liveProvider: false,
  },
  {
    id: "nightly-file-sync",
    paths: ["plugins/file-sync-mutagen/test/contract.test.ts"],
    jobs: ["linux-x64", "darwin-arm64", "darwin-x64", "windows-x64"].map((id) => ({
      workflow: "nightly.yml",
      job: `file-sync-contract-${id}`,
    })),
    needs: "Native OS runner; fake Mutagen client",
    liveProvider: false,
  },
  {
    id: "nightly-provider-e2e",
    usesDefaultLiveCli: true,
    paths: ["core/test/live/", "plugins/service-lando/test/service-identity.live.integration.test.ts"],
    ignore: separatelySelectedLiveTests,
    jobs: [{ workflow: "nightly.yml", job: "provider-lando-e2e" }],
    needs: "Live managed Podman and compiled CLI",
    liveProvider: true,
  },
  {
    id: "nightly-php-extensions",
    paths: [phpExtensionCatalog, "plugins/service-lando/test/php-extensions.integration.test.ts"],
    jobs: [{ workflow: "nightly.yml", job: "php-extensions" }],
    needs: "LANDO_TEST_PODMAN_SOCKET and network for Debian packages and PECL",
    liveProvider: true,
  },
  {
    id: "ca-mkcert-homebrew-trust-live",
    paths: ["plugins/ca-mkcert/test/homebrew-trust.integration.test.ts"],
    jobs: [{ workflow: "nightly.yml", job: "provider-lando-e2e" }],
    needs: "Answering LANDO_TEST_PODMAN_SOCKET, network for the Homebrew image and bottles, compiled CLI",
    liveProvider: true,
  },
  {
    id: "ca-mkcert-nss-trust-live",
    paths: ["plugins/ca-mkcert/test/nss-trust.integration.test.ts"],
    unit: "exclude",
    jobs: [{ workflow: "nightly.yml", job: "provider-lando-e2e" }],
    needs: "LANDO_TEST_DOCKER_SOCKET and network for Debian and Ubuntu NSS packages",
    liveProvider: true,
  },
  {
    id: "nightly-tier",
    paths: NIGHTLY_TIER_TESTS,
    unit: "exclude",
    jobs: [{ workflow: "nightly.yml", job: "nightly-tier-unit-tests-linux-x64" }],
  },
  {
    id: "mysql-arm-client",
    paths: ["plugins/service-lando/test/mysql-arm-client.integration.test.ts"],
    jobs: [{ workflow: "nightly.yml", job: "mysql-arm-client-linux-arm64" }],
    needs: "LANDO_TEST_MYSQL_ARM64_PODMAN and native ARM64",
    liveProvider: true,
  },
  {
    id: "source-store-acceptance",
    paths: ["core/test/build/source-store-acceptance.integration.test.ts"],
    jobs: ["linux-x64", "darwin-arm64", "windows-x64"].map((id) => ({
      workflow: "nightly.yml",
      job: `source-store-acceptance-${id}`,
    })),
    needs: "LANDO_TEST_COMPILED_CLI and git",
    liveProvider: false,
  },
  {
    id: "nightly-service-listeners",
    paths: ["plugins/service-lando/test/service-listener-journeys.integration.test.ts"],
    args: ["--max-concurrency=1"],
    jobs: [{ workflow: "nightly.yml", job: "service-listeners-linux-x64" }],
    needs: "LANDO_TEST_LISTENERS_STRICT=1 and live socket",
    liveProvider: true,
  },
  {
    id: "nightly-listener-matrix",
    paths: ["plugins/service-lando/test/listener-matrix.integration.test.ts"],
    args: ["--max-concurrency=1"],
    jobs: [{ workflow: "nightly.yml", job: "service-listener-matrix-linux-x64" }],
    needs: "LANDO_TEST_LISTENER_MATRIX_STRICT=1 and live socket",
    liveProvider: true,
  },
  {
    id: "mutagen-bump",
    paths: [
      "plugins/file-sync-mutagen/test/mutagen-update.test.ts",
      "plugins/file-sync-mutagen/test/mutagen-archive.test.ts",
      "plugins/file-sync-mutagen/test/manifest.test.ts",
      "plugins/file-sync-mutagen/test/provision.test.ts",
      "plugins/file-sync-mutagen/test/provision-failure.test.ts",
    ],
    jobs: [{ workflow: "mutagen-bump.yml", job: "bump" }],
  },
  {
    id: "docker-cli-bump",
    paths: [
      "plugins/file-sync-mutagen/test/docker-cli-update.test.ts",
      "plugins/file-sync-mutagen/test/docker-cli-provision.test.ts",
      "plugins/file-sync-mutagen/test/mutagen-process-client.test.ts",
      "plugins/file-sync-mutagen/test/windows-app-client.test.ts",
    ],
    jobs: [{ workflow: "docker-cli-bump.yml", job: "bump" }],
  },
  {
    id: "tomcat-bump",
    paths: [
      "plugins/service-lando/test/tomcat.test.ts",
      "plugins/service-lando/test/tomcat-port.test.ts",
      "plugins/service-lando/test/tomcat-config-mounts.test.ts",
      "core/test/scripts/tomcat-update.test.ts",
      "core/test/scripts/tomcat-catalog.test.ts",
    ],
    jobs: [{ workflow: "tomcat-bump.yml", job: "bump" }],
  },
  {
    id: "node-releases-bump",
    paths: [
      "plugins/service-lando/test/node-versions.test.ts",
      "plugins/service-lando/test/node-inference.test.ts",
      "core/test/scripts/node-releases-update.test.ts",
      "core/test/scripts/node-releases-catalog.test.ts",
    ],
    jobs: [{ workflow: "node-releases-bump.yml", job: "bump" }],
  },
  {
    id: "wp-cli-bump",
    paths: [
      "core/test/recipes/wordpress.decomposer.test.ts",
      "core/test/recipes/wordpress-plugin.tooling.test.ts",
      "core/test/scripts/wp-cli-update.test.ts",
      "plugins/service-lando/test/php-prerequisites.test.ts",
      "plugins/service-lando/test/php-file-acquisition.test.ts",
    ],
    jobs: [{ workflow: "wp-cli-bump.yml", job: "bump" }],
  },
  {
    id: "xdebug-bump",
    paths: ["core/test/scripts/xdebug-update.test.ts", "plugins/service-lando/test/php-xdebug.test.ts"],
    jobs: [{ workflow: "xdebug-bump.yml", job: "bump" }],
  },
  {
    id: "php-extensions-bump",
    paths: [
      "core/test/scripts/php-extensions-update.test.ts",
      "plugins/service-lando/test/php-extensions.test.ts",
    ],
    jobs: [{ workflow: "php-extensions-bump.yml", job: "bump" }],
  },
] as const satisfies readonly TestSelection[];

export const TEST_PRESETS = [
  {
    id: "schema-contracts",
    kind: "preset",
    ignore: ["**/*.integration.test.ts"],
    paths: [
      "sdk/test/schema/",
      "core/test/build/schema-snapshot.test.ts",
      "core/test/build/persisted-store-registration.test.ts",
      "core/test/build/persisted-store-roundtrip.test.ts",
    ],
  },
  {
    id: "effect-upgrade",
    kind: "preset",
    ignore: ["**/*.integration.test.ts"],
    paths: [
      "sdk/test/schema/",
      "sdk/test/library/",
      "core/test/library/",
      "core/test/runtime/",
      "core/test/mcp/",
      "mcp/test/",
      "container-runtime/test/",
      "http-client/test/",
      "plugins/sql/test/",
      "plugins/schedule/test/schedule-occurrences.test.ts",
      "core/test/cli/doctor-chaos.test.ts",
      "core/test/cli/doctor-database-credentials.test.ts",
      "core/test/cli/doctor-layer-build-characterization.test.ts",
      "core/test/cli/compiled-decoders.test.ts",
      "core/test/cli/machine-output-conformance.test.ts",
      "core/test/cli/commands/meta/mcp-list.test.ts",
      "core/test/docs/component-props.test.ts",
      "core/test/build/effect-version-pin.test.ts",
      "engine/test/operations/plugin-scaffold.test.ts",
      "engine/test/operations/ensure-global-warm.test.ts",
      "engine/test/operations/global-mutation-lock.test.ts",
      "engine/test/operations/info-file-sync-*.test.ts",
      "engine/test/services/environment-value-resolver.test.ts",
      "engine/test/services/event-service-waitfor-query.test.ts",
      "engine/test/runtime/app-generations.test.ts",
      "renderer/test/renderer-contract.test.ts",
      "plugins/renderer-lando/test/renderer-contract.test.ts",
      "redaction/test/exact-values.test.ts",
      "sdk/test/command-result-json-redaction.test.ts",
    ],
  },
] as const satisfies readonly ContributorTestPreset[];

export const selectorMatches = (selector: string, path: string): boolean =>
  selector.endsWith("/") ? path.startsWith(selector) : new Bun.Glob(selector).match(path);

export const selectionMatches = (selection: TestSelectors, path: string): boolean =>
  selection.paths.some((selector) => selectorMatches(selector, path)) &&
  !(selection.ignore ?? []).some((selector) => selectorMatches(selector, path));

export const hasNameFilter = (args: readonly string[]): boolean =>
  args.some((arg) => /^(?:--test-name-pattern|-t)(?:=|$)/u.test(arg));
