import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import * as Schema from "effect/Schema";
import rootManifest from "../../../package.json";
import { CI_PLATFORMS } from "../../../scripts/ci-platforms.ts";
import {
  CI_JOB_TIERS,
  WINDOWS_APP_PATHS,
  arm64PlanningPaths,
  capMergeGroupSelection,
  jobSelected,
  resultFailures,
  selectPaths,
} from "../../../scripts/ci-selection.ts";
import { CiGitError, selectCi } from "../../../scripts/select-ci.ts";
import {
  TEST_ROOT,
  collectTestFiles,
  normalizeTestPath,
  resolveTestSelection,
} from "../../../scripts/test-selection-files.ts";
import { TEST_SELECTIONS } from "../../../scripts/test-selections.ts";

const readCiWorkflow = (): Promise<string> =>
  Bun.file(resolve(import.meta.dirname, "../../../.github/workflows/ci.yml")).text();

// A pull_request run classifies the same paths outside the merge queue.
const pullRequest = (paths: readonly string[]) => ({ ...selectPaths(paths), mergeQueue: false });

describe("CI selection", () => {
  test.each([
    ["docs/page.md", "docs"],
    ["docs/page.mdx", "docs"],
    ["docs/public/favicon.svg", "docs"],
    ["docs/src/assets/logo.svg", "docs"],
    ["docs/src/sidebar.ts", "docs"],
    ["docs/test/sidebar.test.ts", "docs"],
    ["docs/guides/start.mdx", "guides"],
    ["docs/guides/start/fixtures/input.json", "guides"],
    ["landofile/test/fixtures/golden-corpus-digests.json", "guides"],
    ["docs/guides/tooling/db-creds-apply.mdx", "providers"],
    ["docs/guides/db-creds-apply/fixtures/mssql/.lando.yml", "providers"],
    ["recipes/drupal/README.mdx", "runtime"],
    ["docs/astro.config.ts", "runtime"],
    [".github/workflows/ci.yml", "providers"],
    [".github/actions/setup-ci/action.yml", "providers"],
    ["scripts/test-ownership.ts", "providers"],
    ["scripts/check-php-extensions-build.ts", "providers"],
    ["scripts/check-xdebug-build.ts", "providers"],
    ["scripts/php-build-check.ts", "providers"],
    ["scripts/test-selections.ts", "providers"],
    ["scripts/run-test-selection.ts", "providers"],
    ["plugins/sql/src/sqlite.ts", "providers"],
    ["core/test/cli/start-readiness.integration.test.ts", "providers"],
    ["core/test/services/provider-gate.integration.test.ts", "providers"],
    ["engine/src/operations/service-readiness.ts", "providers"],
    ["engine/src/operations/service-readiness-error.ts", "providers"],
    ["engine/src/operations/service-readiness-progress.ts", "providers"],
    ["engine/src/operations/service-readiness-supervision.ts", "providers"],
    ["engine/src/operations/service-readiness-wait.ts", "providers"],
    ["engine/src/lifecycle/startup-completion.ts", "providers"],
    ["engine/src/lifecycle/activation-apply.ts", "providers"],
    ["engine/src/lifecycle/activation-credential-attempt.ts", "providers"],
    ["engine/src/lifecycle/activation-credential-policy.ts", "providers"],
    ["engine/src/lifecycle/activation-credential-warnings.ts", "providers"],
    ["engine/src/lifecycle/activation-credentials.ts", "providers"],
    ["engine/src/operations/database-convergence/mssql.ts", "providers"],
    ["engine/src/subsystems/healthcheck/runner-factory.ts", "providers"],
    ["engine/src/testing/live-provider-socket.ts", "providers"],
    ["sdk/src/services/service-readiness.ts", "providers"],
    ["sdk/src/errors/provider.ts", "providers"],
    ["sdk/src/schema/service-probe.ts", "providers"],
    ["sdk/src/certificates/prepare.ts", "providers"],
    ["sdk/src/certificates/currency.ts", "providers"],
    ["http-client/src/tls-peer.ts", "providers"],
    ["http-client/src/live.ts", "providers"],
    ["plugins/proxy-traefik/src/apply-routes.ts", "providers"],
    ["plugins/proxy-traefik/src/publish-routes.ts", "providers"],
    ["plugins/proxy-traefik/src/tls.ts", "providers"],
    ["plugins/proxy-traefik/src/served-tls-proof.ts", "providers"],
    ["plugins/proxy-traefik/src/route-acceptance.ts", "providers"],
    ["plugins/proxy-traefik/src/live-route-snapshot.ts", "providers"],
    ["plugins/proxy-traefik/src/route-reload-snapshot.ts", "providers"],
    ["plugins/proxy-traefik/src/global-services/traefik.ts", "providers"],
    ["plugins/proxy-traefik/src/global-services/traefik-image.ts", "providers"],
    ["plugins/proxy-traefik/test/router-certificate-publication.integration.test.ts", "providers"],
    ["plugins/proxy-traefik/test/live-traefik-fixture.ts", "providers"],
    ["plugins/proxy-traefik/test/router-certificate-fixtures.json", "providers"],
    ["plugins/file-sync-mutagen/src/mutagen-process-client.ts", "providers"],
    ["plugins/file-sync-mutagen/mutagen-versions.json", "providers"],
    ["plugins/file-sync-mutagen/test/process-client-live.integration.test.ts", "providers"],
    ["plugins/file-sync-mutagen/src/windows-app-client.ts", "runtime"],
    ["plugins/proxy-traefik/src/doctor.ts", "runtime"],
    ["plugins/proxy-traefik/src/socket-proxy-install.ts", "runtime"],
    ["plugins/proxy-traefik/test/doctor-watcher.test.ts", "runtime"],
    ["http-client/src/response-events.ts", "runtime"],
    ["engine/src/operations/start-internal.ts", "runtime"],
    ["engine/src/operations/stop.ts", "runtime"],
    ["core/test/live/new-live.integration.test.ts", "providers"],
    ["core/test/live/mssql-activation-live.integration.test.ts", "providers"],
    ["plugins/service-lando/src/php-baseline.ts", "providers"],
    ["plugins/service-lando/test/php-baseline.integration.test.ts", "providers"],
    ["plugins/provider-lando/src/provider.ts", "providers"],
    ["bun.lock", "runtime"],
    ["docs/.bun-version", "runtime"],
    [".bun-version.bak", "runtime"],
    ["core/test/foo.test.ts", "runtime"],
    ["unknown", "runtime"],
  ])("classifies %s as %s", (path, profile) => {
    expect(selectPaths([path])).toMatchObject({
      profile,
      broad: false,
      providerChanges: profile === "providers",
    });
  });

  test.each([
    { paths: [".bun-version"], providerChanges: false },
    { paths: [".bun-version", "core/src/cli/run.ts"], providerChanges: false },
    { paths: ["core/src/cli/run.ts", ".bun-version"], providerChanges: false },
    { paths: [".bun-version", "docs/page.md"], providerChanges: false },
    { paths: ["docs/page.md", ".bun-version"], providerChanges: false },
    { paths: [".bun-version", "plugins/provider-lando/src/provider.ts"], providerChanges: true },
    { paths: ["plugins/provider-lando/src/provider.ts", ".bun-version"], providerChanges: true },
  ])("selects broad runtime CI for root Bun toolchain changes %j", ({ paths, providerChanges }) => {
    expect(selectPaths(paths)).toEqual({
      profile: "runtime",
      broad: true,
      reason: "Bun toolchain change",
      providerChanges,
      arm64PlanningChanges: false,
      windowsAppChanges: providerChanges,
    });
  });

  test.each([
    "container-runtime/src/podman/exec-transport.ts",
    "plugins/provider-lando/src/setup.ts",
    "plugins/ca-mkcert/src/root.ts",
    "plugins/file-sync-mutagen/src/docker-cli-pin.json",
    "plugins/file-sync-mutagen/docker-cli-versions.json",
    "plugins/file-sync-mutagen/mutagen-versions.json",
    "core/container-helper/main.go",
    "engine/src/operations/uninstall.ts",
    "engine/src/subsystems/host-proxy/run-directory.ts",
    "engine/src/subsystems/proxy/registry.ts",
    "engine/src/subsystems/detached-worker/claim.ts",
    "engine/src/operations/destroy-file-sync.ts",
    "engine/src/planner/file-sync.ts",
    "engine/src/plugins/file-sync-policy.ts",
    "engine/src/lifecycle/service-certificates.ts",
    "scripts/assemble-runtime-bundle.ts",
    "scripts/build-runtime-bundle.ts",
    "scripts/runtime-bundle-sources.ts",
    "core/test/live/native-app-lifecycle-live.integration.test.ts",
    ".github/workflows/ci.yml",
  ])("starts an app on Windows for %s, but never in the merge queue", (path) => {
    const windows = { "provider-integration-windows-x64": { result: "skipped" } };
    const queued = capMergeGroupSelection("merge_group", selectPaths([path]));
    expect(resultFailures(pullRequest([path]), windows)).not.toEqual([]);
    expect(resultFailures({ ...queued, mergeQueue: true }, windows)).toEqual([]);
  });

  test("names only paths that exist in the rule for starting an app on Windows", async () => {
    const tracked = (await Bun.$`git ls-files`.cwd(TEST_ROOT).text()).split("\n");
    const stale = WINDOWS_APP_PATHS.filter(
      // An alternation could hide a branch that matches nothing.
      (pattern) => pattern.source.includes("|") || !tracked.some((path) => pattern.test(path)),
    );
    expect(stale.map(String)).toEqual([]);
  });

  test("does not start an app on Windows for an unrelated change", () => {
    const windows = { "provider-integration-windows-x64": { result: "skipped" } };
    expect(resultFailures(pullRequest(["core/src/cli/run.ts"]), windows)).toEqual([]);
  });

  test("selects every existing platform tier for a Bun toolchain change", () => {
    const selection = pullRequest([".bun-version"]);
    for (const { id } of CI_PLATFORMS) {
      const suffix = id === "linux-x64" ? "-runner" : "";
      for (const job of [
        `build-${id}`,
        `guide-scenarios-${id}${suffix}`,
        `provider-integration-${id}${suffix}`,
      ]) {
        const tier = CI_JOB_TIERS[job];
        expect(tier).toBeDefined();
        expect(tier && jobSelected(tier, selection)).toBe(true);
      }
    }
    expect(Object.values(CI_JOB_TIERS).every((tier) => jobSelected(tier, selection))).toBe(true);
  });

  test.each(["failure", "cancelled", "skipped"])("fails closed on broad selected job result %s", (result) => {
    const selection = pullRequest([".bun-version"]);
    for (const id of Object.keys(CI_JOB_TIERS)) {
      expect(resultFailures(selection, { [id]: { result } })).toEqual([`${id}: ${result}`]);
    }
  });

  test("widens mixed changes and empty diffs conservatively", () => {
    expect(selectPaths(["docs/guides/start.mdx", "docs/intro.md"]).profile).toBe("guides");
    expect(selectPaths(["docs/intro.md", "scripts/tool.ts"]).profile).toBe("runtime");
    expect(selectPaths([])).toMatchObject({ profile: "runtime", reason: "empty diff" });
  });

  test("selects guides without unit shards when updating a guide fixture and its golden digest", () => {
    const selection = pullRequest([
      "docs/guides/start.mdx",
      "docs/guides/start/fixtures/demo/.lando.yml",
      "landofile/test/fixtures/golden-corpus-digests.json",
    ]);
    expect(selection).toMatchObject({ profile: "guides", broad: false });
    expect(jobSelected("guides", selection)).toBe(true);
    expect(jobSelected("runtime", selection)).toBe(false);
  });

  test("selects guides without unit shards when adding a guide and its sidebar entry", () => {
    const selection = pullRequest([
      "docs/guides/start.mdx",
      "docs/src/sidebar.ts",
      "docs/test/sidebar.test.ts",
    ]);
    expect(selection).toMatchObject({ profile: "guides", broad: false });
    expect(jobSelected("runtime", selection)).toBe(false);
  });

  test.each([
    ["plugins/service-lando/src/services/mssql.ts", true],
    ["engine/src/planner/service-types.ts", true],
    ["engine/src/planner/event-set.ts", true],
    ["engine/src/planner/service-seed.ts", true],
    ["engine/src/planner/service-seeds.ts", true],
    ["engine/src/planner/capability-source.ts", true],
    ["engine/src/planner/compose-capabilities.ts", true],
    ["engine/src/planner/resource-capabilities.ts", true],
    ["engine/src/services/planner.ts", true],
    ["engine/src/plugins/registry.ts", true],
    ["core/src/cli/commands/app-cache-refresh.ts", true],
    ["container-runtime/src/capabilities.ts", true],
    ["sdk/src/services/plugins.ts", true],
    ["sdk/src/schema/networking.ts", true],
    ["plugins/provider-docker/src/index.ts", true],
    ["plugins/provider-podman/src/index.ts", true],
    ["plugins/provider-lando/src/index.ts", true],
    ["plugins/provider-lando/src/capabilities.ts", true],
    ["plugins/provider-lando/src/managed-capabilities.ts", true],
    ["sdk/src/test/_shared.ts", true],
    ["core/src/testing/scenario-provider.ts", true],
    ["docs/guides/services/mssql.mdx", true],
    ["docs/guides/mssql/fixtures/mssql-demo/.lando.yml", true],
    ["docs/guides/start.mdx", false],
    ["docs/guides/mssql/fixtures-other/input.yml", false],
    ["plugins/provider-lando/src/provider.ts", false],
    ["plugins/service-lando/src/services/mysql.ts", false],
  ] as const)("selects Linux arm64 guide coverage for %s: %s", (path, selected) => {
    const selection = pullRequest([path]);
    for (const id of ["container-helper-arm64", "guide-scenarios-linux-arm64"]) {
      const tier = CI_JOB_TIERS[id];
      expect(tier && jobSelected(tier, selection)).toBe(selected);
      expect(resultFailures(selection, { [id]: { result: "skipped" } })).toEqual(
        selected ? [`${id}: skipped`] : [],
      );
    }
  });

  test("names only architecture-sensitive planning files that exist", async () => {
    const root = resolve(import.meta.dir, "../../..");
    const missing: string[] = [];
    for (const path of arm64PlanningPaths)
      if (!(await Bun.file(join(root, path)).exists())) missing.push(path);
    expect(missing).toEqual([]);
  });

  test("keeps the complete guide binary closure selected without broad provider coverage", () => {
    const selection = pullRequest(["docs/guides/start.mdx"]);
    for (const id of [
      "schema-snapshot",
      "library-and-recipe-tests",
      "container-helper",
      "build-linux-x64",
      "runtime-bundle-linux-x64",
      "guide-scenarios-linux-x64-runner",
      "guide-e2e-linux-x64-runner",
      "guide-scenarios-windows-x64",
    ]) {
      const tier = CI_JOB_TIERS[id];
      expect(tier && jobSelected(tier, selection)).toBe(true);
    }
    expect(jobSelected("broad", selection)).toBe(false);
    expect(jobSelected("runtime", selection)).toBe(false);
  });

  test.each(["docs/guides/start.mdx", "docs/guides/start/fixtures/input.json"])(
    "requires Windows guide execution for %s",
    (path) => {
      const selection = pullRequest([path]);
      const tier = CI_JOB_TIERS["guide-scenarios-windows-x64"];
      expect(tier && jobSelected(tier, selection)).toBe(true);
      expect(resultFailures(selection, { "guide-scenarios-windows-x64": { result: "skipped" } })).toEqual([
        "guide-scenarios-windows-x64: skipped",
      ]);
      expect(
        resultFailures(pullRequest(["docs/intro.md"]), {
          "guide-scenarios-windows-x64": { result: "skipped" },
        }),
      ).toEqual([]);
    },
  );

  test.each(["failure", "cancelled", "skipped"])("rejects selected %s results", (result) => {
    expect(resultFailures(pullRequest(["docs/intro.md"]), { "docs-build": { result } })).toEqual([
      `docs-build: ${result}`,
    ]);
  });

  test.each(["failure", "cancelled", "skipped"])(
    "requires native Darwin signal %s to fail selected CI",
    (result) => {
      for (const path of ["core/src/cli/process-signals.ts", "plugins/provider-lando/src/index.ts"]) {
        expect(
          resultFailures(pullRequest([path]), {
            "process-signal-tests-darwin": { result },
          }),
        ).toEqual([`process-signal-tests-darwin: ${result}`]);
      }
      expect(
        resultFailures(pullRequest(["docs/guides/start.mdx"]), {
          "process-signal-tests-darwin": { result: "skipped" },
        }),
      ).toEqual([]);
    },
  );

  test("allows only policy-excluded skips and never hides failures or unknown jobs", () => {
    const selection = pullRequest(["docs/intro.md"]);
    expect(resultFailures(selection, { "build-linux-x64": { result: "skipped" } })).toEqual([]);
    expect(resultFailures(selection, { "build-linux-x64": { result: "failure" } })).toHaveLength(1);
    expect(resultFailures(selection, { selection: { result: "cancelled" } })).toHaveLength(1);
    expect(resultFailures(selection, { surprise: { result: "success" } })).toHaveLength(1);
  });

  test("requires affected Linux provider jobs and Windows runtime scenarios to execute", () => {
    const providerSelection = pullRequest(["plugins/service-lando/test/php-baseline.integration.test.ts"]);
    const id = "provider-integration-linux-x64-runner";
    const tier = CI_JOB_TIERS[id];
    expect(tier && jobSelected(tier, providerSelection)).toBe(true);
    expect(resultFailures(providerSelection, { [id]: { result: "skipped" } })).toEqual([`${id}: skipped`]);
    const runtimeSelection = pullRequest(["landofile/src/include-fragment.ts"]);
    expect(
      resultFailures(runtimeSelection, { "guide-scenarios-windows-x64": { result: "skipped" } }),
    ).toEqual(["guide-scenarios-windows-x64: skipped"]);
    expect(jobSelected("broad", providerSelection)).toBe(false);
  });

  test("forces all jobs on push and dispatch even without history", () => {
    for (const event of ["push", "workflow_dispatch"]) {
      const selection = selectCi({ event, base: "", head: "", cwd: "/unusable" });
      expect(selection.broad).toBe(true);
      expect(selection.providerChanges).toBe(false);
      expect(Object.values(CI_JOB_TIERS).every((tier) => jobSelected(tier, selection))).toBe(true);
    }
  });

  test.each([
    ["pull_request", "providers"],
    ["merge_group", "runtime"],
  ])("falls back for unusable SHAs on %s without executing a diff", (event, profile) => {
    expect(selectCi({ event, base: "--bad", head: "", cwd: "/unusable" })).toMatchObject({
      profile,
      broad: false,
      providerChanges: true,
      arm64PlanningChanges: true,
      windowsAppChanges: event === "pull_request",
      mergeQueue: event === "merge_group",
    });
  });

  test("does not mistake a broken git execution for unavailable history", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ci-selection-broken-"));
    try {
      expect(() =>
        selectCi({ event: "pull_request", base: "a".repeat(40), head: "b".repeat(40), cwd }),
      ).toThrow(CiGitError);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("uses merge-base history and classifies both sides of renames with NUL-safe names", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ci-selection-"));
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(
        ["git", "-c", "user.name=CI test", "-c", "user.email=ci@example.test", ...args],
        { cwd },
      );
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim();
    };
    try {
      git("init");
      await mkdir(join(cwd, "docs"));
      await writeFile(join(cwd, "runtime.ts"), "runtime");
      git("add", ".");
      git("commit", "-m", "base");
      const ancestor = git("rev-parse", "HEAD");
      git("checkout", "-b", "base");
      await writeFile(join(cwd, "base-only.ts"), "base");
      git("add", ".");
      git("commit", "-m", "base advances");
      const base = git("rev-parse", "HEAD");
      git("checkout", "-b", "head", ancestor);
      await mkdir(join(cwd, "docs"), { recursive: true });
      const filename = process.platform === "win32" ? "new page.md" : "new\npage.md";
      await writeFile(join(cwd, "docs", filename), "docs");
      git("add", ".");
      git("commit", "-m", "docs");
      for (const event of ["pull_request", "merge_group"])
        expect(selectCi({ event, base, head: git("rev-parse", "HEAD"), cwd })).toMatchObject({
          profile: "docs",
          broad: false,
          providerChanges: false,
          mergeQueue: event === "merge_group",
        });
      git("mv", "runtime.ts", "docs/moved.md");
      git("commit", "-m", "move runtime to docs");
      expect(selectCi({ event: "pull_request", base, head: git("rev-parse", "HEAD"), cwd }).profile).toBe(
        "runtime",
      );
      expect(selectCi({ event: "pull_request", base: "f".repeat(40), head: ancestor, cwd })).toMatchObject({
        reason: "missing commit history",
        arm64PlanningChanges: true,
      });
      expect(selectCi({ event: "merge_group", base: "f".repeat(40), head: ancestor, cwd })).toMatchObject({
        profile: "runtime",
        broad: false,
        providerChanges: true,
        arm64PlanningChanges: true,
      });
      await mkdir(join(cwd, "plugins/provider-lando"), { recursive: true });
      await writeFile(join(cwd, "plugins/provider-lando/change.ts"), "provider");
      git("add", ".");
      git("commit", "-m", "provider change");
      for (const [event, profile] of [
        ["pull_request", "providers"],
        ["merge_group", "runtime"],
      ] as const) {
        expect(selectCi({ event, base, head: git("rev-parse", "HEAD"), cwd })).toMatchObject({
          profile,
          broad: false,
          providerChanges: true,
        });
      }
      await mkdir(join(cwd, "scripts"), { recursive: true });
      await writeFile(join(cwd, "scripts/build-compiled-binary.ts"), "platform build");
      git("add", ".");
      git("commit", "-m", "platform build change");
      expect(selectCi({ event: "merge_group", base, head: git("rev-parse", "HEAD"), cwd })).toMatchObject({
        profile: "runtime",
        broad: true,
        providerChanges: true,
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("does not broaden a PR for a Bun toolchain change made only on its base branch", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ci-selection-base-bun-"));
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(
        ["git", "-c", "user.name=CI test", "-c", "user.email=ci@example.test", ...args],
        { cwd },
      );
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim();
    };
    try {
      git("init");
      await writeFile(join(cwd, ".bun-version"), "1.4.2\n");
      git("add", ".");
      git("commit", "-m", "common ancestor");
      const ancestor = git("rev-parse", "HEAD");
      git("checkout", "-b", "base");
      await writeFile(join(cwd, ".bun-version"), "1.4.3\n");
      git("add", ".");
      git("commit", "-m", "base changes Bun");
      const base = git("rev-parse", "HEAD");
      git("checkout", "-b", "head", ancestor);
      await mkdir(join(cwd, "docs"));
      await writeFile(join(cwd, "docs/page.md"), "docs\n");
      git("add", ".");
      git("commit", "-m", "unrelated PR");
      expect(selectCi({ event: "pull_request", base, head: git("rev-parse", "HEAD"), cwd })).toEqual({
        profile: "docs",
        broad: false,
        reason: "changed paths",
        providerChanges: false,
        arm64PlanningChanges: false,
        windowsAppChanges: false,
        mergeQueue: false,
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("maintains the final gate and explicit selection on every required job", async () => {
    const workflow = Schema.decodeUnknownSync(
      Schema.Struct({
        jobs: Schema.Record(
          Schema.String,
          Schema.Struct({
            needs: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
            if: Schema.optional(Schema.String),
          }),
        ),
      }),
    )(Bun.YAML.parse(await readCiWorkflow()));
    expect(workflow.jobs.ci?.if).toContain("!cancelled()");
    expect(workflow.jobs.ci?.needs).toEqual([
      "selection",
      ...Object.keys(CI_JOB_TIERS).filter((id) => id !== "bun-install-isolated-experiment"),
    ]);
    for (const id of Object.keys(CI_JOB_TIERS)) {
      expect(workflow.jobs[id]?.needs).toContain("selection");
      expect(workflow.jobs[id]?.if).toContain("always()");
      expect(workflow.jobs[id]?.if).toContain("needs.selection.outputs");
    }
    expect(workflow.jobs["build-linux-x64"]?.if).toContain("!failure()");
  });

  test.each(
    (["docs", "guides", "runtime", "providers", "broad"] as const).flatMap((profile) =>
      [false, true].flatMap((mergeQueue) =>
        [false, true].flatMap((arm64PlanningChanges) =>
          // Every path that affects starting an app on Windows selects at least the runtime profile.
          (profile === "docs" || profile === "guides" ? [false] : [false, true]).map((windowsAppChanges) => ({
            profile,
            mergeQueue,
            arm64PlanningChanges,
            windowsAppChanges,
          })),
        ),
      ),
    ),
  )(
    "executes the %o graph without cascading policy-intended skips",
    async ({ profile, mergeQueue, arm64PlanningChanges, windowsAppChanges }) => {
      const jobs = Schema.decodeUnknownSync(
        Schema.Struct({
          jobs: Schema.Record(Schema.String, Schema.Struct({ if: Schema.optional(Schema.String) })),
        }),
      )(Bun.YAML.parse(await readCiWorkflow())).jobs;
      const docs = ["static-checks-platform", "docs-build"];
      const guides = [
        ...docs,
        "schema-snapshot",
        "library-and-recipe-tests",
        "container-helper",
        "build-linux-x64",
        "runtime-bundle-linux-x64",
        "guide-scenarios-linux-x64-runner",
        "guide-e2e-linux-x64-runner",
        "guide-scenarios-windows-x64",
      ];
      const runtime = [
        ...guides,
        "runtime-bundle-linux-arm64",
        "unit-tests-linux-x64-shard",
        "test-isolation-linux-x64",
        "process-signal-tests-darwin",
        "perf-budget-linux-x64",
      ];
      const providers = [
        ...runtime,
        "provider-integration-linux-x64-runner",
        "php-extension-builds-linux-x64",
      ];
      // Linux arm64 guide scenarios run for architecture-sensitive changes or in the merge queue.
      const linuxArm64Guides = ["container-helper-arm64", "guide-scenarios-linux-arm64"];
      const windowsApp = [
        "build-windows-x64",
        "runtime-bundle-win32-x64",
        "provider-integration-windows-x64",
      ];
      const withConditional = (selected: readonly string[]) => [
        ...selected,
        ...(mergeQueue || arm64PlanningChanges ? linuxArm64Guides : []),
        ...(windowsAppChanges ? windowsApp : []),
      ];
      const expected = {
        docs,
        guides: withConditional(guides),
        runtime: withConditional(runtime),
        providers: withConditional(providers),
        broad: Object.keys(CI_JOB_TIERS),
      }[profile];
      expect(Object.keys(jobs)).toEqual(expect.arrayContaining(expected));
      const selection = {
        profile: profile === "broad" ? "runtime" : profile,
        broad: profile === "broad",
        mergeQueue,
        arm64PlanningChanges,
        windowsAppChanges,
        reason: "graph",
      } as const;
      const needs = {
        ...Object.fromEntries(
          Object.keys(CI_JOB_TIERS).map((id) => [
            id,
            { result: expected.includes(id) ? "success" : "skipped" },
          ]),
        ),
        selection: {
          result: "success",
          outputs: {
            profile: selection.profile,
            broad: String(selection.broad),
            merge_queue: String(mergeQueue),
            arm64_planning_changes: String(arm64PlanningChanges),
            windows_app_changes: String(windowsAppChanges),
          },
        },
      };
      for (const id of Object.keys(CI_JOB_TIERS)) {
        const expression = jobs[id]?.if?.replace(/^\$\{\{ | \}\}$/g, "");
        expect(expression).toBeDefined();
        const evaluate = new Function("needs", "always", "cancelled", "failure", `return ${expression}`);
        const actual: unknown = evaluate(
          needs,
          () => true,
          () => false,
          () => false,
        );
        expect({ id, selected: actual }).toEqual({ id, selected: expected.includes(id) });
      }
      expect(resultFailures(selection, needs)).toEqual([]);
      for (const id of [...linuxArm64Guides, ...windowsApp]) {
        const verdict = resultFailures(selection, { [id]: { result: "skipped" } });
        expect({ id, verdict }).toEqual({ id, verdict: expected.includes(id) ? [`${id}: skipped`] : [] });
      }
    },
  );

  test.each(["failure", "cancelled", "skipped"])(
    "blocks builds when a selected static matrix is %s",
    async (result) => {
      const { jobs } = Schema.decodeUnknownSync(
        Schema.Struct({
          jobs: Schema.Record(Schema.String, Schema.Struct({ if: Schema.optionalKey(Schema.String) })),
        }),
      )(Bun.YAML.parse(await readCiWorkflow()));
      const expression = jobs["build-linux-x64"]?.if?.slice(3, -2);
      expect(expression).toBeDefined();
      const evaluate = new Function("needs", "always", "cancelled", "failure", `return ${expression}`);
      const needs = {
        ...Object.fromEntries(Object.keys(CI_JOB_TIERS).map((job) => [job, { result: "success" }])),
        selection: { result: "success", outputs: { profile: "runtime", broad: "false" } },
        "container-helper-arm64": { result: "skipped" },
      };
      const shouldBuild = (inputs: object): unknown =>
        evaluate(
          inputs,
          () => true,
          () => false,
          () => false,
        );
      expect(shouldBuild(needs)).toBe(true);
      expect(shouldBuild({ ...needs, "static-checks-platform": { result } })).toBe(false);
    },
  );

  test("validates each real gating job directly from the terminal ci job", async () => {
    const { jobs } = Schema.decodeUnknownSync(
      Schema.Struct({
        jobs: Schema.Record(
          Schema.String,
          Schema.Struct({
            needs: Schema.optionalKey(Schema.Array(Schema.String)),
            "continue-on-error": Schema.optionalKey(Schema.Boolean),
            steps: Schema.Array(Schema.Struct({ run: Schema.optionalKey(Schema.String) })),
          }),
        ),
      }),
    )(Bun.YAML.parse(await readCiWorkflow()));
    const gate = jobs.ci;
    const required = Object.keys(jobs).filter(
      (id) =>
        id !== "ci" &&
        id !== "deploy-docs" &&
        id !== "report-failure" &&
        jobs[id]?.["continue-on-error"] !== true,
    );
    expect([...(gate?.needs ?? [])].sort()).toEqual(required.sort());
    expect(gate?.steps.map(({ run }) => run)).toContain("bun run scripts/validate-ci.ts");
  });

  test("typechecks with bun check and tsc only on the Linux x64 static cell for every selected profile", async () => {
    const jobs = Schema.decodeUnknownSync(
      Schema.Struct({
        jobs: Schema.Record(
          Schema.String,
          Schema.Struct({
            steps: Schema.Array(
              Schema.Struct({
                name: Schema.optional(Schema.String),
                run: Schema.optional(Schema.String),
                if: Schema.optional(Schema.String),
                "timeout-minutes": Schema.optional(
                  Schema.Union([Schema.Number, Schema.String.check(Schema.isPattern(/^\$\{\{.+\}\}$/u))]),
                ),
              }),
            ),
          }),
        ),
      }),
    )(Bun.YAML.parse(await readCiWorkflow())).jobs;
    const typechecks = (steps: (typeof jobs)[string]["steps"]) =>
      steps.filter((step) => /\btypecheck\b|\btsc\b/.test(step.run ?? "") && !step.run?.includes("::notice"));
    const expected = [
      { name: "Typecheck", run: "bun run typecheck", if: "matrix.platform == 'linux-x64'" },
      {
        name: "Typecheck generated guide scenarios",
        run: "bun run typecheck:guides",
        if: "matrix.platform == 'linux-x64'",
      },
      {
        name: "Typecheck with tsc",
        run: "bun run typecheck:tsc --verbose",
        if: "matrix.platform == 'linux-x64'",
        "timeout-minutes": 10,
      },
    ];
    const steps = jobs["static-checks-platform"]?.steps ?? [];
    expect(typechecks(steps)).toEqual(expected);
    const commands = steps.map((step) => step.run);
    expect(commands).toContain("bun run codegen:check");
    expect(commands.indexOf("bun run codegen:check")).toBeLessThan(
      commands.indexOf("bun run typecheck:guides"),
    );
    expect(typechecks(Object.values(jobs).flatMap((job) => job.steps))).toEqual(expected);
    // The merge gate checks with the compiler that builds the packages, not only with bun check.
    expect(rootManifest.scripts["typecheck:tsc"]).toBe(
      "bun run scripts/heavy-command.ts typecheck-tsc -- tsc -b --builders 1",
    );
  });
});

describe("platform build path selection", () => {
  test("selects broad CI for build and native lock tests and their transitive relative imports", async () => {
    const files = await collectTestFiles();
    const buildSelections = TEST_SELECTIONS.filter(
      ({ id, jobs }) => id === "native-lock" || jobs.some(({ job }) => job.startsWith("build-")),
    );
    const paths = new Set(buildSelections.flatMap((selection) => resolveTestSelection(selection, files)));
    expect(paths.size).toBeGreaterThan(0);
    const ts = new Bun.Transpiler({ loader: "ts" });
    const tsx = new Bun.Transpiler({ loader: "tsx" });

    // Insertion order visits newly discovered imports, and the set breaks cycles.
    for (const path of paths) {
      if (!/\.[cm]?[jt]sx?$/u.test(path)) continue;
      const source = resolve(TEST_ROOT, path);
      const transpiler = path.endsWith("x") ? tsx : ts;
      for (const { path: specifier } of transpiler.scanImports(await Bun.file(source).text())) {
        if (!/^\.\.?\//u.test(specifier)) continue;
        const dependency = normalizeTestPath(
          relative(TEST_ROOT, Bun.resolveSync(specifier, dirname(source))),
        );
        if (!dependency.startsWith("../")) paths.add(dependency);
      }
    }

    const uncovered = [...paths].filter((path) => {
      const { broad, reason } = selectPaths([path]);
      return !broad || reason !== "platform build path";
    });
    expect(uncovered).toEqual([]);
  });

  test.each([
    "engine/src/execution/admission.ts",
    "engine/src/install/swap-file.ts",
    "engine/src/install/windows-file.ts",
    "engine/src/runtime/libc.ts",
    "engine/src/runtime/windows-program-lookup.ts",
    "engine/src/scratch-app/backup-exclusion.ts",
    "git/src/bundle.ts",
    "git/src/git-file-states.ts",
    "git/src/git-host.ts",
    "git/src/git-trust.ts",
    "git/src/linked-worktree.ts",
    "git/src/repository-request.ts",
    "git/src/repository.ts",
    "git/src/workspace-repository.ts",
    "git/src/worktree-pin.ts",
    "git/test/inert-fixture.ts",
    "git/test/inert-worktree.test.ts",
    "git/test/project-config-programs.test.ts",
    "git/test/support.ts",
    "state-store/src/native-lock.ts",
    "state-store/src/path-resolution.ts",
    "state-store/src/stage-claims.ts",
    "state-store/src/private-file-access.ts",
    "state-store/src/private-file-worker.ts",
    "state-store/src/private-file-worker-deadline.ts",
    "state-store/src/replaced-access.ts",
    "state-store/test/state-store/replaced-access.test.ts",
    "core/test/build/host-execution-compiled.integration.test.ts",
    "core/test/build/opentui-compiled-acceptance.integration.test.ts",
    "core/test/build/renderer-output-compiled.integration.test.ts",
    "core/test/scripts/install-windows.test.ts",
    "core/test/scripts/install-windows-compiled.integration.test.ts",
    "core/test/build/fixtures/opentui-loader-probe-preload.ts",
    "core/test/build/fixtures/plugin-authoring-project.ts",
    "core/src/plugins/authoring-kit/install.ts",
    "engine/src/operations/plugin-scaffold.ts",
    "core/src/cli/templates/files.ts",
    "core/src/cli/templates/pipeline.ts",
    "core/src/cli/templates/plan.ts",
    "core/src/cli/command-specs/templates.ts",
    "core/src/cli/templates/plugin.ts",
    "managed-file/src/batch.ts",
    "managed-file/src/batch-plan.ts",
    "managed-file/src/batch-recovery.ts",
    "managed-file/src/staged-create.ts",
    "managed-file/test/batch-crash-child.ts",
    "managed-file/test/batch-fixture.ts",
    "managed-file/test/staged-create-child.ts",
    "managed-file/test/staged-create.test.ts",
    "templates/plugin/template.yml",
    "templates/plugin/files/.gitignore",
    "core/src/cli/commands/plugin-test.ts",
    "core/src/cli/commands/plugin-build.ts",
    "core/src/cli/commands/plugin-publish.ts",
    "scripts/codegen.ts",
    "scripts/codegen-catalog.ts",
    "scripts/build-sdk-declarations.ts",
    "scripts/build-compiled-binary.ts",
    "scripts/compiled-binary-source-receipt.ts",
    "scripts/smoke-windows-binary.ts",
    "scripts/check-compiled-binary-notices.ts",
    "scripts/install.ps1",
    "scripts/install.sh",
    "scripts/render-installers.ts",
  ])("selects every platform build for %s", (path) => {
    // Given / When: classify a platform job's script or compiled-test input.
    const selection = pullRequest([path]);
    // Then: no platform build can be skipped for this PR.
    expect(selection).toEqual({
      profile: "runtime",
      broad: true,
      reason: "platform build path",
      providerChanges: false,
      arm64PlanningChanges: false,
      windowsAppChanges: expect.any(Boolean),
      mergeQueue: false,
    });
    for (const { id } of CI_PLATFORMS) {
      const tier = CI_JOB_TIERS[`build-${id}`];
      expect(tier).toBeDefined();
      expect(tier && jobSelected(tier, selection)).toBe(true);
      expect(resultFailures(selection, { [`build-${id}`]: { result: "skipped" } })).toEqual([
        `build-${id}: skipped`,
      ]);
    }
  });

  test.each([
    ["docs/page.md", "docs"],
    ["plugins/provider-lando/src/provider.ts", "providers"],
    ["core/test/build/workflow-job-env-contexts.test.ts", "runtime"],
    ["core/test/build/ci-root-isolation.test.ts", "runtime"],
  ])("keeps %s non-broad", (path, profile) => {
    expect(selectPaths([path])).toMatchObject({ profile, broad: false });
  });

  test("platform build selection precedes provider selection in a mixed diff", () => {
    expect(
      selectPaths([
        "plugins/provider-lando/src/provider.ts",
        "core/test/build/host-execution-compiled.integration.test.ts",
      ]),
    ).toEqual({
      profile: "runtime",
      broad: true,
      reason: "platform build path",
      providerChanges: true,
      arm64PlanningChanges: false,
      windowsAppChanges: true,
    });
  });
});
