import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import {
  create,
  git,
  landofile,
  linkedPaths,
  list,
  localOverrides,
  read,
  refuse,
  repository,
  succeed,
  write,
} from "./git-worktrees-case-support.ts";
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
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const feature = join(context.testDir, "shop-feature");

        const before = yield* list(context, shop);
        expect([...before.keys()]).toEqual(["shop"]);
        expect(before.get("shop")).toMatchObject({
          main: true,
          branch: "main",
          head: git(context, shop, "rev-parse", "HEAD"),
          status: "uninitialized",
        });

        const { worktree, events } = yield* create(context, shop, ["feature"]);
        expect(worktree).toMatchObject({
          main: false,
          branch: "feature",
          name: "shop-feature",
          status: "uninitialized",
        });
        expect(basename(worktree.path)).toBe("shop-feature");
        expect(events.some((event) => event._tag === "message.warn")).toBe(false);
        expect(git(context, feature, "branch", "--show-current")).toBe("feature");
        expect(yield* read(join(feature, ".lando.local.yml"))).toMatch(/^name: "?shop-feature"?$/m);
        // The main checkout keeps its files, its branch, and its own name.
        expect(git(context, shop, "status", "--porcelain")).toBe("");
        expect(git(context, feature, "status", "--porcelain")).toBe("");
        expect(yield* read(join(shop, ".lando.yml"))).toBe(landofile);

        // The same list from either checkout, and each app's state is its own.
        expect([...(yield* list(context, feature)).keys()].sort()).toEqual(["shop", "shop-feature"]);
        yield* succeed(context, feature, ["start"]);
        const started = yield* list(context, shop);
        expect(started.get("shop-feature")).toMatchObject({
          status: "active",
          name: "shop-feature",
          dataName: "shop-feature",
        });
        expect(started.get("shop")).toMatchObject({ status: "uninitialized" });
        // The hostname the main checkout claims is suffixed, not shared.
        const routes = started.get("shop-feature")?.routes.join(" ") ?? "";
        expect(routes).toContain("shop--feature.lndo.site");
        expect(routes).not.toContain("//shop.lndo.site");
        yield* succeed(context, feature, ["stop"]);
        expect((yield* list(context, shop)).get("shop-feature")).toMatchObject({ status: "stopped" });

        // A taken name, a folder with files, and a path inside .git leave Git and the files alone.
        expect(yield* refuse(context, shop, ["worktree:create", "feature"])).toMatchObject({
          _tag: "AppWorktreeError",
        });
        const occupied = join(context.testDir, "occupied");
        yield* write(join(occupied, "keep.txt"), "mine\n");
        expect(
          yield* refuse(context, shop, ["worktree:create", "occupied", "--path", occupied]),
        ).toMatchObject({
          _tag: "AppWorktreeError",
        });
        expect(yield* read(join(occupied, "keep.txt"))).toBe("mine\n");
        expect(
          yield* refuse(context, shop, ["worktree:create", "inside", "--path", join(shop, ".git", "inside")]),
        ).toMatchObject({ _tag: "AppWorktreeError" });
        const bothSources = ["worktree:create", "both", "--seed-data", "--from-checkpoint", "baseline"];
        expect(yield* refuse(context, shop, bothSources)).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "conflicting-options",
        });
        // A profile selects services to start, so it needs something that starts them.
        expect(yield* refuse(context, shop, ["worktree:create", "idle", "--profile", "debug"])).toMatchObject(
          {
            _tag: "AppWorktreeError",
            reason: "profile-without-activation",
          },
        );
        expect(linkedPaths(context, shop).sort()).toEqual(["shop", "shop-feature"]);
        expect(git(context, shop, "branch", "--list", "occupied", "inside", "both", "idle")).toBe("");

        // Adoption configures a worktree Git already has and changes nothing else in it.
        git(context, shop, "worktree", "add", "--quiet", "../shop-hotfix", "-b", "hotfix");
        const adopted = yield* create(context, shop, ["hotfix", "--adopt", "--path", "../shop-hotfix"]);
        expect(adopted.worktree).toMatchObject({ main: false, branch: "hotfix", name: "shop-hotfix" });
        expect(git(context, join(context.testDir, "shop-hotfix"), "status", "--porcelain")).toBe("");

        expect(yield* refuse(context, shop, ["worktree:create", "nowhere", "--adopt"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "conflicting-options",
        });
        expect(
          yield* refuse(context, shop, ["worktree:create", "again", "--adopt", "--path", shop]),
        ).toMatchObject({ _tag: "AppWorktreeError" });
        expect(existsSync(join(shop, ".lando.local.yml"))).toBe(false);
        expect(
          yield* refuse(context, shop, ["worktree:create", "plain", "--adopt", "--path", occupied]),
        ).toMatchObject({ _tag: "AppWorktreeError", reason: "not-a-worktree" });

        // A TypeScript local layer is never replaced or shadowed.
        const typed = join(context.testDir, "shop-typed");
        git(context, shop, "worktree", "add", "--quiet", typed, "-b", "typed");
        yield* write(join(typed, ".lando.local.ts"), "export default {};\n");
        expect(
          yield* refuse(context, shop, ["worktree:create", "typed", "--adopt", "--path", typed]),
        ).toMatchObject({ _tag: "LandofileFormConflictError" });
        expect(yield* read(join(typed, ".lando.local.ts"))).toBe("export default {};\n");
        expect(existsSync(join(typed, ".lando.local.yml"))).toBe(false);

        // So is a local file the reader wrote by hand.
        const handmade = join(context.testDir, "shop-handmade");
        git(context, shop, "worktree", "add", "--quiet", handmade, "-b", "handmade");
        yield* write(join(handmade, ".lando.local.yml"), "name: mine\n");
        yield* refuse(context, shop, ["worktree:create", "handmade", "--adopt", "--path", handmade]);
        expect(yield* read(join(handmade, ".lando.local.yml"))).toBe("name: mine\n");
      }),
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
    run: (context) =>
      Effect.gen(function* () {
        const shop = yield* repository(context, "shop");
        const feature = join(context.testDir, "shop-feature");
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

        // Uncommitted work.
        yield* write(join(feature, "notes.txt"), "not committed\n");
        expect(yield* refuse(context, shop, [...remove, "--yes"])).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "dirty",
        });
        expect(yield* read(join(feature, "notes.txt"))).toBe("not committed\n");
        yield* untouched();

        // Committed work the main checkout doesn't have. The list row moves to the new commit and nothing else.
        git(context, feature, "add", "notes.txt");
        git(context, feature, "commit", "--quiet", "--message", "Keep notes");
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
        expect(removed.result()).toMatchObject({ removedGitWorktree: true, volumes: true, purge: false });
        expect(existsSync(feature)).toBe(false);
        expect(linkedPaths(context, shop)).toEqual(["shop"]);
        expect(git(context, shop, "log", "--format=%s", "-1", "feature")).toBe("Keep notes");
        expect([...(yield* list(context, shop)).keys()]).toEqual(["shop"]);

        // Without --remove-git-worktree or --volumes the containers go and the checkout and its data stay,
        // so the app reads as stopped. A clean, merged worktree then needs no --force.
        yield* create(context, shop, ["keep", "--start"]);
        const destroyed = yield* succeed(context, shop, ["worktree:destroy", "shop-keep", "--yes"]);
        expect(destroyed.result()).toMatchObject({ removedGitWorktree: false, volumes: false, purge: false });
        expect((yield* list(context, shop)).get("shop-keep")).toMatchObject({
          status: "stopped",
          branch: "keep",
        });
        yield* succeed(context, shop, ["worktree:destroy", "keep", "--remove-git-worktree", "--yes"]);
        expect(linkedPaths(context, shop)).toEqual(["shop"]);
      }),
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
