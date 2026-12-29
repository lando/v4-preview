import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/core/paths";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import {
  create,
  git,
  lando,
  landofile,
  linkedPaths,
  list,
  read,
  refuse,
  repository,
  succeed,
  write,
} from "./git-worktrees-case-support.ts";

const retryTargetApproval: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "typed", {
      files: { ".lando.ts": "export default { services: { database: { type: 'postgres' } } };\n" },
    });
    git(context, shop, "rm", ".lando.yml");
    git(context, shop, "commit", "-m", "Use the TypeScript Landofile");
    yield* succeed(context, shop, ["app:trust"]);
    yield* succeed(context, shop, ["start"]);
    const target = join(context.testDir, "other");
    const request = ["app:worktree:create", "seeded", "--path", target, "--seed-data", "--start"];
    expect(yield* refuse(context, shop, request)).toMatchObject({
      reason: "seed-failed",
      cause: { _tag: "HostApprovalRequiredError", appRoot: target },
    });
    const override = join(target, ".lando.local.yml");
    const before = yield* read(override);
    const staged = (yield* list(context, shop)).get("other");
    yield* succeed(context, target, ["app:trust"]);
    // The scenario provider admits the retry but cannot prepare physical volumes.
    expect(yield* refuse(context, shop, request)).toMatchObject({
      reason: "seed-failed",
      cause: { operation: "prepare-worktree-seed" },
    });
    expect(staged).toMatchObject({ status: "uninitialized", provisioning: { phase: "staged" } });
    expect(yield* read(override)).toBe(before);
  });

export const retryStagedSeed: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    yield* retryTargetApproval(context);
    const shop = yield* repository(context, "shop", { files: { ".lando.dist.ts": "export default {};\n" } });
    const root = join(context.testDir, "shop-feature");
    const local = join(root, ".lando.local.yml");
    const request = ["worktree:create", "feature", "--copy-local", "--seed-data"];
    yield* write(
      join(shop, ".lando.local.yml"),
      "services:\n  web:\n    environment:\n      LOCAL_ONLY: original\n",
    );
    yield* succeed(context, shop, ["app:trust"]);
    expect(yield* refuse(context, shop, request)).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "seed-failed",
      cause: { _tag: "HostApprovalRequiredError", appRoot: root },
    });
    const original = yield* read(local);
    expect(original).toContain("LOCAL_ONLY: original");
    expect(yield* refuse(context, shop, [...request, "--start"])).toMatchObject({
      reason: "provision-changed",
    });
    yield* write(join(shop, ".lando.user.yml"), "services:\n  database:\n    type: mysql\n");
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "provision-changed" });
    yield* write(join(shop, ".lando.user.yml"), "{}\n");
    yield* write(join(shop, ".lando.local.yml"), "{}\n");
    yield* succeed(context, root, ["app:trust"]);
    const missing = { _tag: "AppWorktreeError", reason: "source-not-applied" };
    expect(yield* refuse(context, shop, request)).toMatchObject(missing);
    expect(yield* read(local)).toBe(original);
    expect((yield* list(context, shop)).get("shop-feature")).toMatchObject({
      status: "uninitialized",
      provisioning: { phase: "staged" },
    });
    const nested = yield* refuse(context, root, ["worktree:create", "nested", "--seed-data"]);
    expect(linkedPaths(context, shop).sort()).toEqual(["shop", "shop-feature"]);
    expect(nested).toMatchObject({ _tag: "AppWorktreeError", reason: "unfinished-worktree-seed" });
    expect(
      yield* refuse(context, root, ["worktree:create", "nested", "--from-checkpoint", "missing"]),
    ).toMatchObject({
      _tag: "AppCheckpointNotFoundError",
    });
    const blocked = yield* lando(context, root, ["start"]);
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stdout.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({
      _tag: "result",
      envelope: { error: { _tag: "ProviderUnavailableError" } },
    });
    for (const changed of [["--start"], ["--branch", "other"], ["--profile", "debug"]]) {
      expect(yield* refuse(context, shop, [...request, ...changed])).toMatchObject({
        reason: "provision-changed",
      });
    }
    yield* write(
      join(shop, ".lando.local.yml"),
      "services:\n  web:\n    environment:\n      LOCAL_ONLY: changed\n",
    );
    expect(yield* refuse(context, shop, request)).toMatchObject(missing);
    expect(yield* read(local)).toBe(original);
    yield* write(join(shop, ".lando.user.yml"), "services:\n  database:\n    type: mysql\n");
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "provision-changed" });
    yield* write(join(shop, ".lando.user.yml"), "{}\n");
    yield* write(join(root, ".lando.user.yml"), "name: other\n");
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "isolated-name-overridden" });
    yield* write(join(root, ".lando.user.yml"), "services:\n  database:\n    type: mysql\n");
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "provision-changed" });
    yield* write(join(root, ".lando.user.yml"), "{}\n");
    // The scenario provider stops at volume preparation. The live case continues through it.
    yield* succeed(context, shop, ["start"]);
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "seed-failed" });
    expect(yield* read(local)).toBe(original);
    yield* write(local, `${original}# mine\n`);
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "provision-changed" });
    expect(yield* read(local)).toBe(`${original}# mine\n`);
    expect(linkedPaths(context, shop).sort()).toEqual(["shop", "shop-feature"]);
  });

export const rejectMovedRef: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop");
    git(context, shop, "branch", "base");
    git(context, shop, "commit", "--allow-empty", "-m", "Next commit");
    const request = ["worktree:create", "feature", "--seed-data", "--from-ref", "base"];
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "source-not-applied" });
    const head = git(context, shop, "rev-parse", "feature");
    git(context, shop, "branch", "-f", "base", "HEAD");
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "provision-changed" });
    expect(git(context, shop, "rev-parse", "feature")).toBe(head);
  });

export const seedAppliedSource: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop");
    const overlay = join(shop, ".lando.user.yml");
    const request = ["worktree:create", "feature", "--seed-data"];
    yield* write(overlay, "services:\n  database:\n    type: mysql\n");
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "source-not-applied" });
    yield* write(overlay, "{}\n");
    yield* succeed(context, shop, ["start"]);
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "provision-changed" });
    yield* write(overlay, "services:\n  database:\n    type: mysql\n");
    // The applied Postgres database still matches the target. Only provider preparation fails.
    const fresh = ["worktree:create", "next", "--seed-data"];
    expect(yield* refuse(context, shop, fresh)).toMatchObject({ reason: "seed-failed" });
    yield* write(overlay, "{}\n");
    expect(yield* refuse(context, shop, fresh)).toMatchObject({ reason: "seed-failed" });

    // Approve before adoption writes the override. This provider stops before the final start.
    const target = join(context.testDir, "shop-seeded");
    git(context, shop, "worktree", "add", "--quiet", target, "-b", "seeded");
    const file = join(target, ".lando.yml");
    const event = `${landofile}events:\n  pre-start:\n    - service: ":host"\n      cmd: pwd > hook-cwd\n`;
    yield* write(file, event);
    yield* succeed(context, target, ["app:trust"]);
    const args = ["app:worktree:create", "seeded", "--adopt", "--path", target, "--seed-data", "--start"];
    expect(yield* refuse(context, shop, args)).toMatchObject({
      reason: "seed-failed",
      cause: { operation: "prepare-worktree-seed" },
    });
    yield* write(file, event.replace("pwd", "echo changed"));
    expect(yield* refuse(context, shop, args)).toMatchObject({
      reason: "seed-failed",
      cause: { _tag: "HostApprovalRequiredError", appRoot: target },
    });
    expect(existsSync(join(target, "hook-cwd"))).toBe(false);
  });

export const retryWithoutAcceleration: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const { pluginsDir } = makeLandoPaths({ userDataRoot: join(context.testDir, "host", "data") });
    const name = "lando-plugin-guide-sync";
    const plugin = join(pluginsDir, name);
    const version = "1.0.0";
    yield* Effect.promise(() => mkdir(plugin, { recursive: true }));
    yield* write(
      join(pluginsDir, "registry.json"),
      JSON.stringify({ [name]: { name, path: plugin, version } }),
    );
    // Planning needs the descriptor only; the seed must never acquire this engine.
    yield* write(
      join(plugin, "package.json"),
      JSON.stringify({
        landoPlugin: {
          name,
          version,
          api: 4,
          entry: "index.ts",
          contributes: {
            fileSyncEngines: [
              {
                id: "guide-sync",
                supports: { platform: ["linux", "darwin", "win32"] },
                capabilities: {
                  modes: ["two-way-safe"],
                  remoteAgentDeployment: "none",
                  exclusionPatterns: true,
                  conflictReporting: false,
                  progressReporting: false,
                },
              },
            ],
          },
        },
      }),
    );
    yield* write(join(plugin, "index.ts"), "export {};\n");
    const shop = yield* repository(context, "shop");
    const target = join(context.testDir, "shop-feature");
    const local = join(target, ".lando.local.yml");
    const ordinary = "services:\n  web:\n    appMount:\n      target: /app\n      accelerate: false\n";
    const request = ["worktree:create", "feature", "--seed-data"];
    yield* succeed(context, shop, ["config", "set", "defaultFileSyncEngine", "guide-sync"]);
    yield* write(join(shop, ".lando.user.yml"), ordinary);
    yield* succeed(context, shop, ["start"]);
    expect(yield* refuse(context, shop, request)).toMatchObject({ reason: "seed-target-file-sync" });
    expect((yield* list(context, shop)).get("shop-feature")).toMatchObject({
      status: "uninitialized",
      provisioning: { phase: "staged" },
    });
    const original = yield* read(local);
    const checkout = git(context, shop, "worktree", "list", "--porcelain");

    yield* write(join(target, ".lando.user.yml"), ordinary);
    const retry = yield* lando(context, shop, request);
    expect(retry.exitCode).toBe(1);
    // This provider models planning but cannot prepare physical seed volumes.
    expect(JSON.parse(retry.stdout)).toMatchObject({
      error: { reason: "seed-failed", cause: { operation: "prepare-worktree-seed" } },
    });
    expect(yield* read(local)).toBe(original);
    expect(git(context, shop, "worktree", "list", "--porcelain")).toBe(checkout);
  });

export const reuseRemovedWorktree: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop");
    const request = ["worktree:create", "feature", "--seed-data"];
    const missing = { reason: "source-not-applied" };
    expect(yield* refuse(context, shop, request)).toMatchObject(missing);
    const commit = git(context, shop, "rev-parse", "feature");
    yield* succeed(context, shop, ["worktree:destroy", "feature", "--remove-git-worktree", "--yes"]);
    expect(git(context, shop, "rev-parse", "feature")).toBe(commit);
    expect(yield* refuse(context, shop, request)).toMatchObject(missing);
    git(context, shop, "worktree", "remove", join(context.testDir, "shop-feature"));
    const { worktree } = yield* create(context, shop, ["feature", "--branch", "another"]);
    expect(worktree.branch).toBe("another");
    expect(worktree.provisioning).toBeUndefined();
    expect(git(context, shop, "rev-parse", "feature")).toBe(commit);
  });
