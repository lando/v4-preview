import { CI_PLATFORMS } from "./ci-platforms.ts";
import { TEST_SELECTIONS, selectionMatches } from "./test-selections.ts";

export const PROFILES = ["docs", "guides", "runtime", "providers"] as const;
export type CiProfile = (typeof PROFILES)[number];
// "merge-queue" runs with the guides profile for merge groups or architecture-sensitive changes, plus broad runs.
// "windows-app" starts an app on Windows for pull requests that change what that takes, plus broad runs.
export type CiTier = CiProfile | "merge-queue" | "windows-app" | "broad";
export type CiPathSelection = {
  readonly profile: CiProfile;
  readonly broad: boolean;
  readonly reason: string;
  readonly providerChanges: boolean;
  readonly arm64PlanningChanges: boolean;
  readonly windowsAppChanges: boolean;
};
export type CiSelection = Omit<CiPathSelection, "providerChanges"> & { readonly mergeQueue: boolean };
export type CiRunSelection = CiPathSelection & Pick<CiSelection, "mergeQueue">;

export const capMergeGroupSelection = (event: string, selection: CiPathSelection): CiPathSelection => {
  if (event !== "merge_group" || selection.broad) return selection;
  const queued = { ...selection, windowsAppChanges: false };
  return queued.profile === "providers"
    ? {
        ...queued,
        profile: "runtime",
        reason: `${queued.reason}; merge queue caps providers at runtime`,
      }
    : queued;
};

// Job-level policy only. The guide tier includes the complete binary prerequisite closure.
export const CI_JOB_TIERS: Readonly<Record<string, CiTier>> = {
  "static-checks-platform": "docs",
  "docs-build": "docs",
  "schema-snapshot": "guides",
  "library-and-recipe-tests": "guides",
  "container-helper": "guides",
  "container-helper-arm64": "merge-queue",
  "build-linux-x64": "guides",
  "runtime-bundle-linux-x64": "guides",
  "runtime-bundle-linux-arm64": "runtime",
  "guide-scenarios-linux-x64-runner": "guides",
  "guide-e2e-linux-x64-runner": "guides",
  "unit-tests-linux-x64-shard": "runtime",
  "test-isolation-linux-x64": "runtime",
  "process-signal-tests-darwin": "runtime",
  "perf-budget-linux-x64": "runtime",
  "runtime-bundle-win32-x64": "windows-app",
  "bun-install-isolated-experiment": "broad",
  ...Object.fromEntries(
    CI_PLATFORMS.filter(({ id }) => id !== "linux-x64")
      .flatMap(({ id }) => [`build-${id}`, `guide-scenarios-${id}`, `provider-integration-${id}`])
      .map((id) => [id, "broad" as const]),
  ),
  "provider-integration-linux-x64-runner": "providers",
  "php-extension-builds-linux-x64": "providers",
  "guide-scenarios-linux-arm64": "merge-queue",
  "guide-scenarios-windows-x64": "guides",
  "build-windows-x64": "windows-app",
  "provider-integration-windows-x64": "windows-app",
};

const affectsProviders = (path: string): boolean =>
  path.startsWith("plugins/provider-") ||
  path.startsWith("plugins/service-lando/") ||
  path.startsWith("plugins/sql/") ||
  path.startsWith("container-runtime/") ||
  path.startsWith("engine/src/providers/") ||
  path.startsWith("engine/test/providers/") ||
  /^engine\/src\/operations\/service-readiness(?:-[^/]+)?\.ts$/u.test(path) ||
  path === "engine/src/lifecycle/startup-completion.ts" ||
  path === "engine/src/lifecycle/activation-apply.ts" ||
  /^engine\/src\/lifecycle\/activation-credentials?(?:-[^/]+)?\.ts$/u.test(path) ||
  path.startsWith("engine/src/operations/database-convergence/") ||
  path === "engine/src/operations/database-credential-convergence.ts" ||
  path === "engine/src/operations/database-credentials.ts" ||
  path.startsWith("engine/src/subsystems/healthcheck/") ||
  path === "engine/src/testing/live-provider-socket.ts" ||
  path === "sdk/src/services/service-readiness.ts" ||
  path === "sdk/src/errors/provider.ts" ||
  path === "sdk/src/schema/service-probe.ts" ||
  path.startsWith("sdk/src/certificates/") ||
  /^http-client\/src\/(?:tls-peer|live|policy|network-trust|network-request|direct-http)\.ts$/u.test(path) ||
  /^plugins\/proxy-traefik\/src\/(?:apply-routes|publish-routes|tls|served-tls-proof|route-acceptance|live-route-snapshot|route-reload-state|route-reload-snapshot|proxy|proxy-paths|proxy-types|routing|dashboard|secret-file|global-services\/traefik(?:-image)?)\.ts$/u.test(
    path,
  ) ||
  /^plugins\/proxy-traefik\/test\/(?:live-traefik-fixture\.ts|router-certificate-fixtures\.json)$/u.test(
    path,
  ) ||
  /^plugins\/file-sync-mutagen\/src\/(?:mutagen-process-client|provision|session-ledger)\.ts$/u.test(path) ||
  path === "plugins/file-sync-mutagen/mutagen-versions.json" ||
  path.startsWith("sdk/src/services/provider") ||
  path.startsWith("sdk/test/contract/provider") ||
  path === "docs/guides/tooling/db-creds-apply.mdx" ||
  path.startsWith("docs/guides/db-creds-apply/fixtures/mssql/") ||
  path === ".github/workflows/ci.yml" ||
  path.startsWith(".github/actions/") ||
  TEST_SELECTIONS.some(
    (selection) =>
      selection.jobs.some(({ job }) => job === "provider-integration-linux-x64-runner") &&
      selectionMatches(selection, path),
  ) ||
  /^scripts\/(?:check-php-extensions-build|check-xdebug-build|ci-prepull-images|ci-selection|php-build-check|php-extension-pins|select-ci|validate-ci|test-shards|test-ownership|test-selections|run-test-selection)\.ts$/.test(
    path,
  );

const platformBuildSelections = TEST_SELECTIONS.filter(
  ({ id, jobs }) =>
    id === "native-lock" ||
    id === "windows-private-file-access" ||
    id === "windows-program-lookup" ||
    id === "staged-create-portable" ||
    id === "git-portable" ||
    jobs.some(({ job }) => job.startsWith("build-")),
);

export const arm64PlanningPaths: ReadonlySet<string> = new Set([
  "plugins/service-lando/src/services/mssql.ts",
  "engine/src/planner/service-types.ts",
  "engine/src/planner/event-set.ts",
  "engine/src/planner/service-seed.ts",
  "engine/src/planner/service-seeds.ts",
  "engine/src/planner/capability-source.ts",
  "engine/src/planner/compose-capabilities.ts",
  "engine/src/planner/resource-capabilities.ts",
  "engine/src/services/planner.ts",
  "engine/src/plugins/registry.ts",
  "core/src/cli/commands/app-cache-refresh.ts",
  "container-runtime/src/capabilities.ts",
  "sdk/src/services/plugins.ts",
  "sdk/src/schema/networking.ts",
  "plugins/provider-docker/src/index.ts",
  "plugins/provider-podman/src/index.ts",
  "plugins/provider-lando/src/index.ts",
  "plugins/provider-lando/src/capabilities.ts",
  "plugins/provider-lando/src/managed-capabilities.ts",
  "sdk/src/test/_shared.ts",
  "core/src/testing/scenario-provider.ts",
  "docs/guides/services/mssql.mdx",
]);

// One path per pattern, without alternation, so the selector test can prove that every one still matches a file.
export const WINDOWS_APP_PATHS: readonly RegExp[] = [
  /\/src\/(?:.*\/)?[^/]*windows[^/]*\.ts$/u,
  /^container-runtime\/src\//u,
  /^core\/container-helper\//u,
  /^plugins\/ca-mkcert\/src\//u,
  /^plugins\/file-sync-mutagen\/src\//u,
  /^plugins\/file-sync-mutagen\/docker-cli-versions\.json$/u,
  /^plugins\/file-sync-mutagen\/mutagen-versions\.json$/u,
  /^plugins\/provider-lando\/src\//u,
  /^plugins\/provider-lando\/runtime-bundle-/u,
  /^plugins\/proxy-traefik\/src\//u,
  /^engine\/src\/subsystems\/detached-worker\//u,
  /^engine\/src\/subsystems\/host-proxy\//u,
  /^engine\/src\/subsystems\/proxy\//u,
  /^engine\/src\/operations\/[^/]*file-sync[^/]*\.ts$/u,
  /^engine\/src\/planner\/file-sync[^/]*\.ts$/u,
  /^engine\/src\/plugins\/file-sync-[^/]+\.ts$/u,
  /^engine\/src\/lifecycle\/service-certificate[^/]*\.ts$/u,
  /^engine\/src\/plugins\/certificate-authority-resolver\.ts$/u,
  /^engine\/src\/operations\/uninstall[^/]*\.ts$/u,
  /^engine\/src\/runtime\/host-maintenance\.ts$/u,
  /^sdk\/src\/certificates\//u,
  /^state-store\/src\/private-file-[^/]+\.ts$/u,
  /^scripts\/assemble-runtime-bundle\.ts$/u,
  /^scripts\/build-runtime-bundle\.ts$/u,
  /^scripts\/runtime-bundle-[^/.]+\.ts$/u,
  /^core\/test\/live\/native-app-lifecycle-live\.integration\.test\.ts$/u,
  /^core\/test\/live\/route-cli-live-support\.ts$/u,
  /^\.github\/workflows\/ci\.yml$/u,
  /^\.github\/actions\/setup-ci\/action\.yml$/u,
];

const affectsWindowsApp = (path: string): boolean => WINDOWS_APP_PATHS.some((pattern) => pattern.test(path));

const affectsArm64Planning = (path: string): boolean =>
  arm64PlanningPaths.has(path) || path.startsWith("docs/guides/mssql/fixtures/");

// The selector tests check the relative import graph and the preload passed by path.
const platformBuildTestSupport: ReadonlySet<string> = new Set([
  "core/src/cli/commands/agent-skills.ts",
  "core/src/cli/commands/panel-counts.ts",
  "core/src/cli/commands/recipe-init-schemas.ts",
  "core/src/cli/ui-render.ts",
  "core/test/_support/git-http-server.ts",
  "core/test/_support/git-recipe-http.ts",
  "core/test/_support/git-repository.ts",
  "core/test/_support/temp-cwd.ts",
  "core/test/bin/fixtures/program-lookup-embedded.ts",
  "core/test/bin/fixtures/program-lookup-run-cli.ts",
  "core/test/build/fixtures/host-execution-process.ts",
  "core/test/build/fixtures/opentui-acceptance.ts",
  "core/test/build/fixtures/opentui-loader-probe-preload.ts",
  "core/test/build/fixtures/opentui-prompt.ts",
  "core/test/build/fixtures/plugin-authoring-project.ts",
  "core/test/cli/stdio-file-status-support.ts",
  "core/test/cli/subprocess-support.ts",
  "core/test/mcp/stdio-session.ts",
  "core/test/plugins/fixtures/authoring-kit-fixture.ts",
  "core/test/scripts/fixtures/installer.ts",
  "engine/test/workspaces/transients-holder.ts",
  "git/test/inert-fixture.ts",
  "git/test/support.ts",
  "git/test/workspace-create-child.ts",
  "managed-file/test/batch-crash-child.ts",
  "managed-file/test/batch-fixture.ts",
  "managed-file/test/staged-create-child.ts",
  "state-store/test/private-file-worker.ts",
  "state-store/test/state/fixtures/advisory-lock-holder.ts",
  "state-store/test/state/lock-test-access.ts",
  "state-store/test/state/native-lock-support.ts",
  "scripts/generated/opentui-native/catalog.generated.ts",
  "scripts/test-fixture-cleanup.ts",
]);

// Native advisory locking binds libc or kernel32 per OS, so a change must run on every platform.
const NATIVE_LOCK_SOURCE = /^state-store\/src\/(?:native-)?lock(?:-[a-z]+)?\.ts$/;

const affectsPlatformBuild = (path: string): boolean =>
  path.startsWith("engine/src/install/") ||
  /^scripts\/install\.(?:ps1|sh)$/u.test(path) ||
  path === "scripts/render-installers.ts" ||
  path === "engine/src/runtime/libc.ts" ||
  path === "engine/src/runtime/windows-program-lookup.ts" ||
  path === "engine/src/scratch-app/backup-exclusion.ts" ||
  path === "engine/src/operations/plugin-scaffold.ts" ||
  path.startsWith("core/src/plugins/authoring-kit/") ||
  /^core\/src\/cli\/templates\/(?:files|pipeline|plan|plugin)\.ts$/u.test(path) ||
  /^managed-file\/src\/(?:batch(?:-plan|-recovery)?|staged-create)\.ts$/u.test(path) ||
  path === "core/src/cli/command-specs/templates.ts" ||
  path === "templates/plugin/template.yml" ||
  path.startsWith("templates/plugin/files/") ||
  /^core\/src\/cli\/commands\/plugin-(?:test|build(?:-files|-package)?|publish)\.ts$/u.test(path) ||
  NATIVE_LOCK_SOURCE.test(path) ||
  path === "engine/src/execution/admission.ts" ||
  path === "engine/src/lifecycle/failure-compensation.ts" ||
  path === "engine/src/workspaces/transients.ts" ||
  path === "engine/src/workspaces/workspace-id.ts" ||
  path === "state-store/src/stage-claims.ts" ||
  path === "state-store/src/stage-directory.ts" ||
  // Letter case, line endings, links, null devices, and deleting read-only files differ per system.
  path.startsWith("git/src/") ||
  path === "state-store/src/path-resolution.ts" ||
  // Windows access lists: only the Windows runners exercise them.
  /^state-store\/src\/(?:private-file-(?:access|worker(?:-deadline|-script)?)|replaced-access)\.ts$/.test(
    path,
  ) ||
  platformBuildSelections.some((selection) => selectionMatches(selection, path)) ||
  platformBuildTestSupport.has(path) ||
  /^scripts\/(?:codegen|codegen-catalog|build-sdk-declarations|build-compiled-binary|compiled-binary-source-receipt|smoke-windows-binary|check-compiled-binary-notices)\.ts$/.test(
    path,
  );

const GUIDE_FIXTURE_DIGESTS_PATH = "landofile/test/fixtures/golden-corpus-digests.json";

export const selectPaths = (paths: readonly string[]): CiPathSelection => {
  const providerChanges = paths.some(affectsProviders);
  const arm64PlanningChanges = paths.some(affectsArm64Planning);
  const windowsAppChanges = paths.some(affectsWindowsApp);
  const changes = { providerChanges, arm64PlanningChanges, windowsAppChanges };
  if (paths.includes(".bun-version"))
    return { profile: "runtime", broad: true, reason: "Bun toolchain change", ...changes };
  if (paths.some(affectsPlatformBuild))
    return { profile: "runtime", broad: true, reason: "platform build path", ...changes };
  if (paths.length === 0) return { profile: "runtime", broad: false, reason: "empty diff", ...changes };
  if (providerChanges)
    return { profile: "providers", broad: false, reason: "provider or CI coverage path", ...changes };
  let profile: CiProfile = "docs";
  for (const path of paths) {
    if (path.startsWith("docs/guides/") || path === GUIDE_FIXTURE_DIGESTS_PATH) {
      profile = "guides";
      continue;
    }
    if (
      path.startsWith("docs/public/") ||
      path.startsWith("docs/src/") ||
      path.startsWith("docs/test/") ||
      (path.startsWith("docs/") && /\.(md|mdx)$/.test(path))
    )
      continue;
    return { profile: "runtime", broad: false, reason: "runtime or unknown path", ...changes };
  }
  return { profile, broad: false, reason: "changed paths", ...changes };
};

type SelectionState = Pick<
  CiSelection,
  "broad" | "profile" | "mergeQueue" | "arm64PlanningChanges" | "windowsAppChanges"
>;

const profileSelected = (tier: CiProfile, profile: CiProfile): boolean =>
  PROFILES.indexOf(profile) >= PROFILES.indexOf(tier);

export const jobSelected = (tier: CiTier, selection: SelectionState): boolean => {
  if (selection.broad) return true;
  switch (tier) {
    case "broad":
      return false;
    case "windows-app":
      return selection.windowsAppChanges;
    case "merge-queue":
      return (
        (selection.mergeQueue || selection.arm64PlanningChanges) &&
        profileSelected("guides", selection.profile)
      );
    default:
      return profileSelected(tier, selection.profile);
  }
};

export const resultFailures = (
  selection: CiSelection,
  results: Readonly<Record<string, { readonly result: string }>>,
): readonly string[] =>
  Object.entries(results).flatMap(([id, { result }]) => {
    if (id === "selection") return result === "success" ? [] : [`selection: ${result}`];
    const tier = CI_JOB_TIERS[id];
    if (tier === undefined) return [`unknown job: ${id}`];
    return result === "success" || (result === "skipped" && !jobSelected(tier, selection))
      ? []
      : [`${id}: ${result}`];
  });
