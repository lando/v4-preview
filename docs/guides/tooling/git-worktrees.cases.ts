import { expect } from "bun:test";
import { existsSync } from "node:fs";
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
    id: "two-experiments-from-one-checkpoint",
    reason:
      "Two CLI clients seed independent worktrees from the same saved PostgreSQL and Redis data, then restoring and removing one leaves the other and the source intact",
    tags: ["worktree", "git", "sql", "checkpoint"],
    layer: "e2e",
    timeout: 600_000,
    run: checkpointExperiments,
  },
];
