import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DestroyPreview } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import {
  create,
  destroyByName,
  git,
  landofile,
  linkedPaths,
  list,
  localOverrides,
  lockStaysInGitFolder,
  read,
  refuse,
  repository,
  succeed,
  teardownReceipts,
  write,
} from "./git-worktrees-case-support.ts";
import {
  checkoutFilters,
  createListAndAdopt,
  preflightCheckout,
  retryUnseededStart,
} from "./git-worktrees-create-case-support.ts";
import {
  rejectMovedRef,
  retryStagedSeed,
  retryWithoutAcceleration,
  reuseRemovedWorktree,
  seedAppliedSource,
} from "./git-worktrees-provision-case-support.ts";
import { runtimeWorktrees } from "./git-worktrees-runtime-case-support.ts";
import { checkpointExperiments, seededWorktrees } from "./git-worktrees-seeded-case-support.ts";
import {
  smallWorkspaceClaim,
  workspaceApprovalRequired,
  workspaceBudgetAndDryRun,
  workspaceExportPatch,
  workspaceFetchCommits,
  workspaceFetchShallow,
  workspaceList,
  workspaceProjectAccess,
  workspaceReceipt,
  workspaceRefuse,
  workspaceRemoveRefusals,
  workspaceRemoveWithoutFolder,
  workspaceStartApproval,
  workspaceStartRedirected,
  workspaceStatus,
  workspaceSucceed,
  workspaceTrustProject,
  workspaceTtlAndWait,
} from "./git-worktrees-workspace-case-support.ts";

type CaseContext = Parameters<GuideCase["run"]>[0];

const registerWorkspaceCleanup = (context: CaseContext, folder: string) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (!existsSync(join(folder, ".lando.local.yml"))) return;
      const run = yield* context.runCli(["lando", "destroy", "--purge", "--yes", "--format=json"], {
        cwd: folder,
        timeoutMs: 90_000,
      });
      expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    }).pipe(Effect.orDie),
  );

export const cases: readonly GuideCase[] = [
  {
    id: "preflight-checkout",
    reason: "A missing Landofile or committed local override must not leave a new branch or checkout behind.",
    tags: ["worktree", "git", "landofile"],
    layer: "scenario",
    run: preflightCheckout,
  },
  {
    id: "retry-unseeded-start",
    reason:
      "After target approval, a failed unseeded start needs explicit adoption and keeps the original override.",
    tags: ["worktree", "git"],
    layer: "scenario",
    run: retryUnseededStart,
  },
  {
    id: "checkout-filters",
    reason:
      "A new worktree warns about skipped checkout filters before startup or seeding, but adoption preserves prepared files.",
    tags: ["worktree", "git"],
    layer: "scenario",
    run: checkoutFilters,
  },
  {
    id: "retry-staged-seed-with-ordinary-mounts",
    reason: "A staged seed can disable target file sync without changing the original checkout or request.",
    tags: ["worktree", "git", "database"],
    layer: "scenario",
    faults: ["provider.slow-app-mounts"],
    run: retryWithoutAcceleration,
  },
  {
    id: "reuse-removed-worktree",
    reason: "A preflight refusal reserves the existing checkout, not a missing directory or its branch.",
    tags: ["worktree", "git"],
    layer: "scenario",
    run: reuseRemovedWorktree,
  },
  {
    id: "seed-applied-source",
    reason:
      "A new seed reads the applied stores, but starting a different source cannot redirect an older request.",
    tags: ["worktree", "database"],
    layer: "scenario",
    run: seedAppliedSource,
  },
  {
    id: "retry-staged-seed",
    reason:
      "Before any seed write the original request can continue in place, but another request or a modified checkout cannot take over its override.",
    tags: ["worktree", "git", "database"],
    layer: "scenario",
    timeout: 120_000,
    run: retryStagedSeed,
  },
  {
    id: "retry-moved-ref",
    reason: "An unchanged --from-ref argument cannot redirect a staged seed to another commit.",
    tags: ["worktree", "git"],
    layer: "scenario",
    run: rejectMovedRef,
  },
  {
    id: "create-list-and-adopt",
    reason:
      "worktree:create adds a linked checkout as an isolated app without touching the main checkout, list reports each checkout's app state, and adoption only accepts a linked worktree it can write safely",
    tags: ["worktree", "git"],
    layer: "scenario",
    timeout: 120_000,
    run: createListAndAdopt,
  },
  {
    id: "local-overrides-stay-opt-in",
    reason:
      "A worktree gets the main checkout's local overrides only with --copy-local, and an unignored local file is created with a warning instead of silently",
    tags: ["worktree", "git", "landofile"],
    layer: "scenario",
    timeout: 120_000,
    run: localOverrides,
  },
  {
    id: "guarded-removal",
    reason:
      "worktree:destroy refuses a dirty, unmerged, or main checkout before any teardown, so the refused worktree's app keeps running, and --force never stands in for --yes",
    tags: ["worktree", "git"],
    layer: "scenario",
    timeout: 120_000,
    run: (rawContext) =>
      Effect.gen(function* () {
        // Pin LANDO_PROVIDER so a live-guide runner's env does not override this test-provider scenario.
        const context: typeof rawContext = {
          ...rawContext,
          runCli: (argv, options) =>
            rawContext.runCli(argv, { ...options, env: { ...options?.env, LANDO_PROVIDER: "test" } }),
        };
        const shop = yield* repository(context, "shop");
        const feature = join(context.testDir, "shop-feature");
        // The scenario registry lists "test"; both routed apps and their shared router must use it.
        yield* succeed(context, shop, ["config", "set", "defaultProvider", "test"]);
        yield* create(context, shop, ["feature", "--start"]);
        const running = (yield* list(context, shop)).get("shop-feature");
        if (running === undefined)
          return yield* Effect.die("worktree:list omits the worktree it just created");
        expect(running.status).toBe("active");
        const remove = ["worktree:destroy", "feature", "--remove-git-worktree", "--volumes"];
        const untouched = Effect.fnUntraced(function* () {
          expect((yield* list(context, shop)).get("shop-feature")).toEqual(running);
          expect(linkedPaths(context, shop)).toContain("shop-feature");
        });

        const decodePreview = Schema.decodeUnknownSync(DestroyPreview, { onExcessProperty: "error" });
        const defaults = yield* succeed(context, shop, ["worktree:destroy", "feature", "--dry-run"]);
        expect(decodePreview(defaults.result())).toMatchObject({
          dryRun: true,
          target: { kind: "worktree", branch: "feature", checkout: "keep", branches: "keep" },
          actions: { dataVolumes: "keep", snapshots: "keep", checkpoints: "keep", cacheVolumes: "keep" },
          inventory: {
            providers: [
              {
                recorded: [
                  {
                    app: "shop-feature",
                    routes: expect.arrayContaining([expect.stringContaining("shop--feature.lndo.site")]),
                  },
                ],
                runtime: { state: "observed", containers: ["database", "web"] },
              },
            ],
          },
        });
        expect(defaults.events.some((event) => event._tag.startsWith("cli-"))).toBe(false);
        const clean = yield* succeed(context, shop, [...remove, "--dry-run"]);
        expect(decodePreview(clean.result())).toMatchObject({
          target: { checkout: "remove", branches: "keep" },
          actions: { dataVolumes: "remove", checkpoints: "keep" },
          deferredChecks: expect.arrayContaining(["git-recheck", "lifecycle-hooks"]),
        });
        yield* untouched();

        // Uncommitted work.
        yield* write(join(feature, "notes.txt"), "not committed\n");
        expect(yield* refuse(context, shop, [...remove, "--dry-run"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "dirty",
        });
        const forced = yield* succeed(context, shop, [
          "app:worktree:destroy",
          feature,
          "--remove-git-worktree",
          "--force",
          "--purge",
          "--dry-run",
          "--yes",
        ]);
        expect(decodePreview(forced.result())).toMatchObject({
          target: { checkout: "force-remove", branches: "keep" },
          actions: {
            dataVolumes: "remove",
            snapshots: "remove",
            checkpoints: "remove",
            cacheVolumes: "keep",
            builtImages: "keep",
          },
        });
        yield* untouched();
        expect(yield* refuse(context, shop, [...remove, "--yes"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "dirty",
        });
        expect(yield* read(join(feature, "notes.txt"))).toBe("not committed\n");
        yield* untouched();

        // Committed work the main checkout doesn't have. The list row moves to the new commit and nothing else.
        git(context, feature, "add", "notes.txt");
        git(context, feature, "commit", "--quiet", "--message", "Keep notes");
        expect(yield* refuse(context, shop, [...remove, "--dry-run"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "unmerged",
        });
        expect(yield* refuse(context, shop, [...remove, "--yes"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "unmerged",
        });
        expect((yield* list(context, shop)).get("shop-feature")).toEqual({
          ...running,
          head: git(context, feature, "rev-parse", "HEAD"),
        });

        // Neither the main checkout nor the checkout the command runs in, with or without --force.
        expect(
          yield* refuse(context, feature, [
            "worktree:destroy",
            shop,
            "--remove-git-worktree",
            "--force",
            "--dry-run",
          ]),
        ).toMatchObject({ _tag: "AppWorktreeError", reason: "main-checkout" });
        expect(
          yield* refuse(context, feature, [
            "worktree:destroy",
            shop,
            "--remove-git-worktree",
            "--force",
            "--yes",
          ]),
        ).toMatchObject({ _tag: "AppWorktreeError", reason: "main-checkout" });
        expect(yield* refuse(context, feature, ["worktree:destroy", shop, "--yes"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "main-checkout",
        });
        expect(yield* refuse(context, feature, [...remove, "--force", "--yes"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "calling-checkout",
        });
        expect(yield* read(join(shop, ".lando.yml"))).toBe(landofile);

        // A partial name selects nothing, and --force without --yes is still unconfirmed.
        expect(yield* refuse(context, shop, ["worktree:destroy", "feat", "--yes"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "not-found",
        });
        expect(yield* refuse(context, shop, [...remove, "--force"])).toMatchObject({
          _tag: "CommandConfirmationError",
        });
        expect(existsSync(join(feature, "notes.txt"))).toBe(true);

        // --force removes the checkout and its app. The commits stay on the branch.
        const removed = yield* succeed(context, shop, [...remove, "--force", "--yes"]);
        expect(removed.result()).toMatchObject({ removedGitWorktree: true, dataVolumesRemoved: true });
        expect(existsSync(feature)).toBe(false);
        expect(linkedPaths(context, shop)).toEqual(["shop"]);
        expect(git(context, shop, "log", "--format=%s", "-1", "feature")).toBe("Keep notes");
        expect([...(yield* list(context, shop)).keys()]).toEqual(["shop"]);
      }),
  },
  {
    id: "destroy-by-name",
    reason:
      "Destroy accepts the name used at creation but never guesses between checkouts or treats a missing path as a name.",
    tags: ["worktree", "git"],
    layer: "scenario",
    run: destroyByName,
  },
  {
    id: "lock-stays-in-git-folder",
    reason: "A link in the Git folder must not move the worktree lock, which creates and deletes its file.",
    tags: ["worktree", "git"],
    layer: "scenario",
    run: lockStaysInGitFolder,
  },
  {
    id: "teardown-receipts",
    reason: "A retained checkout reports actual app removals and the same no-op as ordinary destroy.",
    tags: ["worktree", "git"],
    layer: "scenario",
    timeout: 120_000,
    run: teardownReceipts,
  },
  {
    id: "runtime-worktrees",
    reason:
      "runtime.worktrees creates, lists, and destroys worktree apps from the runtime's retained cwd without a prompt, whatever directory the host process is in",
    tags: ["worktree", "git", "library"],
    layer: "scenario",
    timeout: 120_000,
    run: runtimeWorktrees,
  },
  {
    id: "seeded-worktrees-keep-their-data",
    reason:
      "On a real provider a worktree seeded from live data or from a checkpoint gets the main checkout's rows in its own database, and a dirty, unmerged, or main-checkout removal is refused with that app's route still answering and its rows intact",
    tags: ["worktree", "git", "sql", "checkpoint"],
    layer: "e2e",
    timeout: 600_000,
    run: seededWorktrees,
  },
  {
    id: "workspace-budget-and-dry-run",
    reason:
      "workspace:budget shows and configures installation capacity outside any Git repo, and workspace:create --dry-run quotes placement without reading .lando.ts or writing workspace state.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceBudgetAndDryRun,
  },
  {
    id: "workspace-ttl-and-wait",
    reason:
      "workspace:create and workspace:start accept --ttl and --wait, reconciling an expired workspace while waiting in the foreground.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceTtlAndWait,
  },
  {
    id: "workspace-create-source-dirty",
    reason: "A workspace starts from a commit, so an untracked file is refused before anything is stored.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        yield* write(join(shop, "notes.txt"), "not committed\n");
        const { error } = yield* workspaceRefuse(context, shop, [
          "workspace:create",
          "spike",
          ...smallWorkspaceClaim,
        ]);
        expect(error).toMatchObject({ _tag: "WorkspaceSourceError", reason: "source-dirty" });
        expect(error.context).toBeUndefined();
      }),
  },
  {
    id: "workspace-create-linked-worktree",
    reason:
      "A linked Git worktree is refused with the exact main-checkout command that starts the workspace from its commit.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const linked = join(context.testDir, "shop-linked");
        const other = git(context, shop, "rev-parse", "HEAD");
        git(context, shop, "branch", "other", other);
        git(context, shop, "worktree", "add", "--quiet", "-b", "linked", linked);
        git(context, linked, "commit", "--allow-empty", "--message", "Move linked HEAD");
        yield* write(join(linked, "notes.txt"), "not committed\n");
        const flags = ["--cpus", "4", "--memory", "8GiB"];
        const { error } = yield* workspaceRefuse(context, linked, [
          "workspace:create",
          "spike",
          "--ref",
          "other",
          ...flags,
        ]);
        expect(error).toMatchObject({ _tag: "WorkspaceSourceError", reason: "not-main-worktree" });
        expect(error.message).toContain(`This folder is a linked Git worktree of ${shop}.`);
        expect(error.message).toContain("This worktree has uncommitted changes.");
        expect(error.remediation).toBe(
          `In ${shop}, run \`lando workspace:create spike --ref ${other} --cpus 4 --memory 8GiB\`.`,
        );
        const unresolved = yield* workspaceRefuse(context, linked, [
          "workspace:create",
          "spike",
          "--ref",
          "other; echo",
          ...flags,
        ]);
        expect(unresolved.error.remediation).toContain(
          `lando workspace:create spike --ref ${process.platform === "win32" ? '"other; echo"' : "'other; echo'"} --cpus 4 --memory 8GiB`,
        );
      }),
  },
  {
    id: "workspace-create-name-in-use",
    reason: "A project cannot create two active workspaces with the same name.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const receipt = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "spike",
          ...smallWorkspaceClaim,
        ]);
        expect(receipt.workspace).toMatchObject({
          state: "running",
          claim: { cpus: 0.125, memoryBytes: 268_435_456 },
        });
        const { error } = yield* workspaceRefuse(context, shop, [
          "workspace:create",
          "spike",
          ...smallWorkspaceClaim,
        ]);
        expect(error).toMatchObject({ _tag: "WorkspaceRequestError", reason: "name-in-use" });
      }),
  },
  {
    id: "workspace-create-over-budget",
    reason: "A refused resource claim leaves the name available for a smaller claim.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const { error } = yield* workspaceRefuse(context, shop, [
          "workspace:create",
          "spike",
          "--cpus",
          "1000000",
        ]);
        expect(error).toMatchObject({
          _tag: "WorkspaceAdmissionError",
          reason: "over-budget",
          remediation: expect.stringContaining("lando workspace:stop"),
        });
        expect((yield* workspaceList(context, shop)).workspaces).toEqual([]);
        const receipt = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "spike",
          ...smallWorkspaceClaim,
        ]);
        expect(receipt.workspace?.state).toBe("running");
      }),
  },
  {
    id: "workspace-create-event-refused",
    reason: "A Landofile event may not create a workspace.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop", {
          landofile: `${landofile}\nevents:\n  pre-start:\n    - lando: apps:workspace:create\n      args: {name: spike}\n`,
        });
        const lint = yield* context.runCli(
          [
            "lando",
            "app:config:lint",
            "--jq",
            '[.result.violations[] | select(.reason == "refused-command") | .path]',
          ],
          { cwd: shop },
        );
        expect(lint.exitCode, lint.stdout + lint.stderr).toBe(1);
        expect(JSON.parse(lint.stdout)).toEqual([["events", "pre-start", 0, "lando"]]);
      }),
  },
  {
    id: "workspace-status-unknown",
    reason: "Status answers WorkspaceNotFoundError for a name no workspace in the project uses.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const { error } = yield* workspaceRefuse(context, shop, ["workspace:status", "ghost"]);
        expect(error).toMatchObject({ _tag: "WorkspaceNotFoundError", reason: "unknown" });
      }),
  },
  {
    id: "workspace-list-empty",
    reason: "A project with no workspaces lists an empty array without starting a provider.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        expect((yield* workspaceList(context, shop)).workspaces).toEqual([]);
      }),
  },
  {
    id: "workspace-create-request-inputs",
    reason:
      "A retry with an unknown request fails unknown-request, and --request refuses --ref as an input error.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const unknown = yield* workspaceRefuse(context, shop, [
          "workspace:create",
          "--request",
          "req_missing",
        ]);
        expect(unknown.error).toMatchObject({
          _tag: "WorkspaceRequestError",
          reason: "unknown-request",
        });
        const conflict = yield* workspaceRefuse(
          context,
          shop,
          ["workspace:create", "spike", "--request", "req_missing", "--ref", "HEAD"],
          2,
        );
        expect(conflict.error).toMatchObject({
          _tag: "CommandInputValidationError",
          field: "ref",
          kind: "flag",
        });
      }),
  },
  {
    id: "workspace-start-unknown-request",
    reason: "A start retry with no matching stored request cannot select a workspace or start it.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const { error } = yield* workspaceRefuse(context, shop, [
          "workspace:start",
          "--request",
          "req_missing",
        ]);
        expect(error).toMatchObject({ _tag: "WorkspaceRequestError", reason: "unknown-request" });
      }),
  },
  {
    id: "workspace-start-approval",
    reason: "A workspace can stop without approval, and a new start approves only its own checkout.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: workspaceStartApproval,
  },
  {
    id: "workspace-start-redirected",
    reason: "A workspace refuses to start if its Git metadata no longer matches the checkout pin.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceStartRedirected,
  },
  {
    id: "workspace-export-patch",
    reason:
      "Only a stopped workspace can export a tracked patch. The receipt identifies omitted files and the patch applies to the project base.",
    tags: ["workspace", "git"],
    layer: "scenario",
    platforms: ["linux"],
    run: workspaceExportPatch,
  },
  {
    id: "workspace-fetch-commits",
    reason:
      "Fetch brings a workspace's branches and stashes home without changing the project, and every command it prints works there.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceFetchCommits,
  },
  {
    id: "workspace-fetch-shallow",
    reason:
      "A workspace made shallow by hand names the command that completes it, and then its commits come.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceFetchShallow,
  },
  {
    id: "workspace-remove-refusals",
    reason:
      "Removing a workspace stops for work that would be lost, and following each printed command removes it with its commits in the project.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceRemoveRefusals,
  },
  {
    id: "workspace-remove-without-folder",
    reason:
      "A workspace whose folder was replaced by hand is removed, and a person and a script both learn that the other folder stays.",
    tags: ["workspace", "git"],
    layer: "scenario",
    run: workspaceRemoveWithoutFolder,
  },
  {
    id: "workspace-create-status-list-and-stop",
    reason:
      "A created workspace is a clean standalone Git checkout with no host-proxy, status and list report it live, and stopping its app from its folder shows stopped without status first",
    tags: ["workspace", "git", "database"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
        const shop = yield* repository(context, name, {
          landofile: `name: ${name}\nservices:\n  database:\n    type: postgres\n`,
          ignoreLocal: false,
        });
        const receipt = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "demo",
          "--cpus",
          "1",
          "--memory",
          "512MiB",
        ]);
        const workspace = receipt.workspace;
        if (workspace?.directory === undefined) return yield* Effect.die("Missing workspace directory.");
        const folder = workspace.directory;
        yield* registerWorkspaceCleanup(context, folder);
        expect(workspace.state).toBe("running");
        expect(existsSync(folder)).toBe(true);
        expect(git(context, folder, "status", "--porcelain")).toBe("");
        expect(git(context, folder, "rev-parse", "--git-common-dir")).toBe(".git");
        expect(git(context, folder, "check-ignore", ".lando.local.yml")).toBe(".lando.local.yml");

        const status = yield* workspaceStatus(context, shop, "demo");
        expect(status.workspace).toMatchObject({ state: "running", directory: folder });
        const listed = yield* workspaceList(context, shop);
        expect(listed.workspaces).toMatchObject([
          { name: "demo", state: "running", fresh: true, directory: folder },
        ]);
        const info = yield* workspaceSucceed(context, folder, ["info"]);
        expect(info).toMatchObject({
          hostProxy: {
            runLando: {
              availability: "unavailable",
              reason: "The app is a workspace; host-proxy runLando is disabled.",
            },
          },
        });

        yield* succeed(context, folder, ["stop"]);
        const stopped = yield* workspaceList(context, shop);
        expect(stopped.workspaces).toMatchObject([{ name: "demo", state: "stopped", fresh: true }]);

        const linked = join(context.testDir, `${name}-linked`);
        git(context, shop, "worktree", "add", "--quiet", "-b", "linked", linked);
        yield* write(join(linked, ".lando.user.ts"), "throw new Error('calling Landofile evaluated');\n");
        const plugins = join(linked, ".lando", "plugins", "throw");
        yield* Effect.promise(() => mkdir(plugins, { recursive: true }));
        const plugin = { name: "@acme/lando-plugin-throw", version: "1.0.0" };
        yield* write(
          join(linked, ".lando", "plugins", "registry.json"),
          JSON.stringify({ [plugin.name]: { ...plugin, path: plugins } }),
        );
        yield* write(
          join(plugins, "package.json"),
          JSON.stringify({
            landoPlugin: {
              ...plugin,
              api: 4,
              entry: "index.ts",
              contributes: { commands: [{ id: "throw:run", summary: "Must not be loaded." }] },
            },
          }),
        );
        yield* write(join(plugins, "index.ts"), "throw new Error('calling plugin loaded');\n");
        const start = ["workspace:start", "demo"];
        const stop = ["workspace:stop", "demo"];
        expect((yield* workspaceReceipt(context, shop, start)).workspace?.state).toBe("running");
        expect((yield* workspaceReceipt(context, linked, stop)).workspace?.state).toBe("stopped");
        expect((yield* workspaceReceipt(context, linked, start)).workspace?.state).toBe("running");
        expect((yield* workspaceReceipt(context, folder, stop)).workspace?.state).toBe("stopped");
        expect((yield* workspaceReceipt(context, folder, start)).workspace?.state).toBe("running");

        const planted = join(folder, ".lando", "plugins");
        yield* Effect.promise(() => mkdir(planted, { recursive: true }));
        const refused = yield* workspaceRefuse(context, folder, start).pipe(
          Effect.ensuring(Effect.promise(() => rm(planted, { recursive: true, force: true }))),
        );
        expect(refused.error).toMatchObject({ _tag: "WorkspaceSourceError", reason: "app-plugins" });
      }),
  },
  {
    id: "workspace-limits-each-container",
    reason:
      "The requested CPUs and memory limit every container unless the Landofile sets less, and an ordinary start and rebuild in the folder keep them without replacing an unchanged container",
    tags: ["workspace", "git"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
        const service = (id: string) =>
          `  ${id}:\n    type: lando\n    image: alpine:3.22\n    home: false\n    command: sleep infinity\n`;
        const shop = yield* repository(context, name, {
          landofile: `name: ${name}\nservices:\n${service("web")}${service("small")}    deploy:\n      resources:\n        limits:\n          cpus: 0.5\n          memory: 128M\n`,
          ignoreLocal: false,
        });
        const limits = { cpus: 1, memoryBytes: 512 * 1024 ** 2 };
        const claim = { ...limits, limits, enforcement: "per-container" } as const;
        const { workspace } = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "capped",
          "--cpus",
          "1",
          "--memory",
          "512MiB",
        ]);
        const folder = workspace?.directory;
        if (folder === undefined) return yield* Effect.die("Missing workspace directory.");
        yield* registerWorkspaceCleanup(context, folder);
        expect(workspace?.claim).toEqual(claim);

        const check = (service: string, script: string) =>
          succeed(context, folder, ["exec", service, "--", "sh", "-c", script]);
        const expectLimits = Effect.gen(function* () {
          yield* check("web", 'test "$(cat /sys/fs/cgroup/memory.max)" = 536870912');
          yield* check("web", 'test "$(cat /sys/fs/cgroup/cpu.max)" = "100000 100000"');
          yield* check("small", 'test "$(cat /sys/fs/cgroup/memory.max)" = 134217728');
          yield* check("small", 'test "$(cat /sys/fs/cgroup/cpu.max)" = "50000 100000"');
          expect((yield* workspaceStatus(context, shop, "capped")).workspace?.claim).toEqual(claim);
        });
        yield* expectLimits;
        yield* check("web", "touch /kept");
        yield* succeed(context, folder, ["start"]);
        yield* check("web", "test -e /kept");
        yield* expectLimits;
        yield* succeed(context, folder, ["rebuild", "--yes"]);
        yield* expectLimits;
      }),
  },
  {
    id: "workspace-restricts-apps-below-it",
    reason:
      "An app added in a subfolder of a workspace starts with the workspace's limits and without lando in its container",
    tags: ["workspace", "git"],
    layer: "e2e",
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const name = `workspace-${crypto.randomUUID().slice(0, 8)}`;
        const app = (id: string) =>
          `name: ${id}\nservices:\n  web:\n    type: lando\n    image: alpine:3.22\n    home: false\n    command: sleep infinity\n`;
        const shop = yield* repository(context, name, { landofile: app(name), ignoreLocal: false });
        const { workspace } = yield* workspaceReceipt(context, shop, [
          "workspace:create",
          "parent",
          "--cpus",
          "1",
          "--memory",
          "512MiB",
        ]);
        const folder = workspace?.directory;
        if (folder === undefined) return yield* Effect.die("Missing workspace directory.");
        yield* registerWorkspaceCleanup(context, folder);

        const below = join(folder, "below");
        yield* Effect.promise(() => mkdir(below));
        yield* write(join(below, ".lando.yml"), app(`${name}-below`));
        yield* Effect.addFinalizer(() =>
          succeed(context, below, ["destroy", "--purge", "--yes"]).pipe(Effect.orDie),
        );
        yield* succeed(context, below, ["start"]);
        const check = (cwd: string, script: string) =>
          succeed(context, cwd, ["exec", "web", "--", "sh", "-c", script]);
        yield* check(below, 'test "$(cat /sys/fs/cgroup/memory.max)" = 536870912');
        yield* check(below, 'test "$(cat /sys/fs/cgroup/cpu.max)" = "100000 100000"');
        yield* check(below, "! command -v lando");

        // The same app outside the workspace has the command, so its absence above means something.
        yield* Effect.addFinalizer(() =>
          succeed(context, shop, ["destroy", "--purge", "--yes"]).pipe(Effect.orDie),
        );
        yield* succeed(context, shop, ["start"]);
        yield* check(shop, "command -v lando");
      }),
  },
  {
    id: "workspace-create-approval-required",
    reason:
      "Approval refusal keeps the checkout stopped; replay shows its folder and the same safe next action.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: workspaceApprovalRequired,
  },
  {
    id: "workspace-project-access",
    reason:
      "Without a terminal, a workspace uses the outside mount its project has approved, until the project's approval is revoked.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: workspaceProjectAccess,
  },
  {
    id: "workspace-create-trust-project",
    reason:
      "Without a terminal, --trust-project approves the project and the new workspace; a retry asks nothing, so it refuses the flag.",
    tags: ["workspace", "git", "landofile"],
    layer: "scenario",
    run: workspaceTrustProject,
  },
  {
    id: "two-experiments-from-one-checkpoint",
    reason:
      "Two CLI clients seed independent worktrees from the same saved PostgreSQL and Redis data, then restoring and removing one leaves the other and the source intact",
    tags: ["worktree", "git", "sql", "checkpoint"],
    layer: "e2e",
    timeout: 600_000,
    run: checkpointExperiments,
  },
];
