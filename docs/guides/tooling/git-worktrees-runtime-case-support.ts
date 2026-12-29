import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { RuntimeProviderRegistry } from "@lando/core/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry, withService } from "@lando/core/testing";
import { Deferred, Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { git, linkedPaths, repository, write } from "./git-worktrees-case-support.ts";

export const runtimeWorktrees: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop", {
      landofile: `provider: ${TestRuntimeProvider.id}\nservices:\n  web:\n    image: alpine\n`,
    });
    const applying = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const provider: typeof TestRuntimeProvider = {
      ...TestRuntimeProvider,
      apply: (plan, options) =>
        Deferred.succeed(applying, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(TestRuntimeProvider.apply(plan, options)),
        ),
    };
    // Lando's own roots sit beside the repository, so they never show up as untracked files.
    const roots = join(context.testDir, "roots");
    const runtime = yield* openLandoRuntime({
      bootstrap: "app",
      cwd: shop,
      configSources: { user: false, env: false },
      config: {
        userConfRoot: join(roots, "conf"),
        userDataRoot: join(roots, "data"),
        userCacheRoot: join(roots, "cache"),
      },
      plugins: {
        policy: "bundled-only",
        layers: [
          withService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) }),
          ),
        ],
      },
    });

    const created = yield* runtime.worktrees.create({ name: "library" });
    expect(created).toMatchObject({ main: false, branch: "library", name: "shop-library" });
    expect(basename(created.path)).toBe("shop-library");
    const { worktrees } = yield* runtime.worktrees.list();
    expect(worktrees.map(({ path, main }) => [basename(path), main])).toEqual([
      ["shop", true],
      ["shop-library", false],
    ]);

    yield* write(join(created.path, "notes.txt"), "not committed\n");
    const refused = yield* Effect.flip(
      runtime.worktrees.destroy({ name: "library", removeGitWorktree: true }),
    );
    expect(refused).toMatchObject({ _tag: "AppWorktreeError", reason: "dirty" });
    yield* Effect.promise(() => rm(join(created.path, "notes.txt")));

    const purged = yield* runtime.worktrees.destroy({ name: created.path, purge: true });
    expect(purged).toMatchObject({
      path: created.path,
      removedGitWorktree: false,
      outcome: "unchanged",
      servicesDestroyed: [],
      dataVolumesRemoved: false,
      cacheVolumesRemoved: false,
      snapshotsRemoved: 0,
    });
    const destroyed = yield* runtime.worktrees.destroy({ name: "library", removeGitWorktree: true });
    expect(destroyed).toMatchObject({ removedGitWorktree: true, outcome: "unchanged" });
    expect(linkedPaths(context, shop)).toEqual(["shop"]);

    // An unseeded target may spend minutes starting. The source must already be free.
    const source = yield* runtime.app();
    const [started, stopped] = yield* Effect.all(
      [
        runtime.worktrees.create({ name: "preview", start: true, copyLocal: true }),
        Deferred.await(applying).pipe(
          Effect.andThen(source.stop().pipe(Effect.timeout("5 seconds"))),
          Effect.ensuring(Deferred.succeed(release, undefined)),
        ),
      ],
      { concurrency: "unbounded" },
    );
    expect(stopped.outcome).toBe("unchanged");
    expect(started.name).toBe("shop-preview");

    const path = join(shop, ".git", "inside");
    git(context, shop, "worktree", "add", "--quiet", path, "-b", "inside");
    const error = yield* Effect.flip(
      runtime.worktrees.create({ name: "inside", path, adopt: true, seedData: true }),
    );
    expect(error).toMatchObject({ _tag: "AppWorktreeError", reason: "invalid-destination" });
    expect(existsSync(join(path, ".lando.local.yml"))).toBe(false);
    const inside = (yield* runtime.worktrees.list()).worktrees.find((tree) => tree.branch === "inside");
    expect(inside).toMatchObject({ status: "uninitialized" });
    expect(inside?.provisioning).toBeUndefined();

    yield* write(join(shop, ".lando.local.ts"), "throw new Error('must not load this layer');\n");
    for (const seedData of [false, true]) {
      expect(
        yield* Effect.flip(runtime.worktrees.create({ name: "typed", copyLocal: true, seedData })),
      ).toMatchObject({ reason: "unsupported-local-form" });
    }
    expect(linkedPaths(context, shop).sort()).toEqual(["inside", "shop", "shop-preview"]);
  });
