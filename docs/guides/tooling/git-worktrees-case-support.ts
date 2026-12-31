import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { AppWorktreeInfo, AppWorktreeListResult } from "@lando/core/schema";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

type Context = Parameters<GuideCase["run"]>[0];
type Worktree = typeof AppWorktreeInfo.Encoded;

// The route is one the main checkout claims by name, so a worktree has to move off it.
export const landofile = `primary: web
services:
  web:
    type: node:22
    port: 8080
    routes:
      - hostname: shop.lndo.site
        scheme: http
  database:
    type: postgres
`;

const Envelope = Schema.Struct({
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(
    Schema.Struct({
      _tag: Schema.String,
      reason: Schema.optionalKey(Schema.String),
      path: Schema.optionalKey(Schema.String),
      remediation: Schema.optionalKey(Schema.String),
      appRoot: Schema.optionalKey(Schema.String),
      cause: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
const decodeEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(Envelope));
const decodeWorktree = Schema.decodeUnknownSync(Schema.toEncoded(AppWorktreeInfo));
const decodeWorktrees = Schema.decodeUnknownSync(Schema.toEncoded(AppWorktreeListResult));

/** Git reads no host configuration, so a contributor's hooks, signing, and identity stay out. */
export const gitEnv = (context: Context) => ({
  GIT_CONFIG_GLOBAL: join(context.testDir, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Guide",
  GIT_AUTHOR_EMAIL: "guide@example.invalid",
  GIT_COMMITTER_NAME: "Guide",
  GIT_COMMITTER_EMAIL: "guide@example.invalid",
});

export const git = (context: Context, cwd: string, ...args: readonly string[]) => {
  const run = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: context.testDir,
      XDG_CONFIG_HOME: context.testDir,
      ...(process.platform === "win32" ? { USERPROFILE: context.testDir } : {}),
      ...gitEnv(context),
    },
  });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  return run.stdout.toString().trim();
};

const normalizeHostPath = (path: string): string =>
  process.platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path;

const expectSameDirectory = Effect.fnUntraced(function* (actual: string, expected: string) {
  const [resolvedActual, resolvedExpected] = yield* Effect.promise(() =>
    Promise.all([realpath(actual), realpath(expected)]),
  );
  expect(normalizeHostPath(resolvedActual)).toBe(normalizeHostPath(resolvedExpected));
});

export const write = (path: string, text: string) => Effect.promise(() => Bun.write(path, text));
export const read = (path: string) => Effect.promise(() => Bun.file(path).text());

/** A committed main checkout in the scenario directory. `ignoreLocal` commits the page's `.gitignore` rule, and `files` are committed with it. */
export const repository = Effect.fnUntraced(function* (
  context: Context,
  name: string,
  options: {
    readonly landofile?: string;
    readonly ignoreLocal?: boolean;
    readonly files?: Readonly<Record<string, string>>;
  } = {},
) {
  const root = join(context.testDir, name);
  yield* Effect.promise(() => mkdir(root, { recursive: true }));
  const excludes = join(context.testDir, "gitignore");
  yield* write(excludes, "");
  yield* write(
    gitEnv(context).GIT_CONFIG_GLOBAL,
    `[core]\n\texcludesFile = ${excludes.replaceAll("\\", "/")}\n`,
  );
  git(context, root, "init", "--quiet", "--initial-branch=main");
  yield* write(join(root, ".lando.yml"), options.landofile ?? landofile);
  if (options.ignoreLocal !== false) yield* write(join(root, ".gitignore"), ".lando.local.yml\n");
  for (const [path, text] of Object.entries(options.files ?? {})) yield* write(join(root, path), text);
  git(context, root, "add", ".");
  git(context, root, "commit", "--quiet", "--message", "Add the app");
  return root;
});

export const lando = (context: Context, cwd: string, args: readonly string[]) =>
  context.runCli(["lando", "--format=json", ...args], { cwd, env: gitEnv(context) });

export const succeed = Effect.fnUntraced(function* (context: Context, cwd: string, args: readonly string[]) {
  const run = yield* lando(context, cwd, args);
  expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  // Read on demand: lifecycle commands succeed without a single-document result.
  return { result: () => decodeEnvelope(run.stdout).result, events: run.events };
});

/** The tagged error of a refused command. */
export const refuse = Effect.fnUntraced(function* (context: Context, cwd: string, args: readonly string[]) {
  const run = yield* lando(context, cwd, args);
  expect(run.exitCode, run.stdout + run.stderr).toBe(1);
  return decodeEnvelope(run.stdout).error;
});

export const create = (context: Context, cwd: string, args: readonly string[]) =>
  succeed(context, cwd, ["worktree:create", ...args]).pipe(
    Effect.map(({ result, events }) => ({ worktree: decodeWorktree(result()), events })),
  );

/** Every checkout the repository lists, keyed by folder name so host path spelling does not matter. */
export const list = (context: Context, cwd: string) =>
  succeed(context, cwd, ["worktree:list"]).pipe(
    Effect.map(
      ({ result }) =>
        new Map<string, Worktree>(
          decodeWorktrees(result()).worktrees.map((row) => [basename(row.path), row]),
        ),
    ),
  );

export const linkedPaths = (context: Context, root: string) =>
  git(context, root, "worktree", "list", "--porcelain")
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => basename(line));

export const destroyByName: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop");
    const { worktree } = yield* create(context, shop, ["Feature_X"]);
    for (const name of ["./Feature_X", "Feature\\X", "Shop_Feature_X"]) {
      expect(yield* refuse(context, shop, ["worktree:destroy", name, "--yes"])).toMatchObject({
        _tag: "AppWorktreeError",
        reason: "not-found",
      });
    }
    for (const name of ["feature-x", "Feature_X"]) {
      const destroyed = yield* succeed(context, shop, ["worktree:destroy", name, "--yes"]);
      expect(destroyed.result()).toMatchObject({ path: worktree.path });
    }

    const longName = `${"X".repeat(54)}_Preview`;
    const { worktree: long } = yield* create(context, shop, [longName, "--branch", "preview"]);
    const byName = yield* succeed(context, shop, ["worktree:destroy", longName, "--yes"]);
    expect(byName.result()).toMatchObject({ path: long.path });

    // The long app's exact name truncates to a different checkout's slug.
    const appName = long.name;
    if (appName === undefined) return yield* Effect.die("Missing app name for the new worktree");
    yield* create(context, shop, [appName]);
    expect(yield* refuse(context, shop, ["worktree:destroy", appName, "--yes"])).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "ambiguous-target",
    });
    const byPath = yield* succeed(context, shop, ["worktree:destroy", long.path, "--yes"]);
    expect(byPath.result()).toMatchObject({ path: long.path });
  });

export const lockStaysInGitFolder: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop");
    const notes = join(context.testDir, "notes");
    yield* Effect.promise(async () => {
      await mkdir(notes);
      await writeFile(`${notes}.lck`, "keep\n", { mode: 0o600 });
      await symlink(notes, join(shop, ".git", "lando-worktrees"), "junction");
    });
    yield* create(context, shop, ["feature"]);
    yield* succeed(context, shop, ["worktree:destroy", "feature", "--remove-git-worktree", "--yes"]);
    expect(yield* read(`${notes}.lck`)).toBe("keep\n");
    expect(yield* Effect.promise(() => readdir(notes))).toEqual([]);
  });

export const teardownReceipts: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop");

    // Without --remove-git-worktree or --volumes the containers go and the checkout and its data stay,
    // so the app reads as stopped. A clean, merged worktree then needs no --force.
    yield* create(context, shop, ["keep", "--start"]);
    const destroyed = yield* succeed(context, shop, ["worktree:destroy", "shop-keep", "--yes"]);
    expect(destroyed.result()).toMatchObject({
      removedGitWorktree: false,
      outcome: "destroyed",
      servicesDestroyed: expect.arrayContaining(["web", "database"]),
      dataVolumesRemoved: false,
    });
    expect((yield* list(context, shop)).get("shop-keep")).toMatchObject({
      status: "stopped",
      branch: "keep",
    });
    yield* succeed(context, shop, ["worktree:destroy", "keep", "--remove-git-worktree", "--yes"]);
    expect(linkedPaths(context, shop)).toEqual(["shop"]);

    const { worktree } = yield* create(context, shop, ["feature"]);
    const args = ["worktree:destroy", worktree.path, "--volumes", "--yes"];
    const run = yield* succeed(context, shop, args);
    expect(run.result()).toMatchObject({
      app: "shop-feature",
      path: worktree.path,
      removedGitWorktree: false,
      outcome: "unchanged",
      servicesDestroyed: [],
      dataVolumesRemoved: false,
      cacheVolumesRemoved: false,
      snapshotsRemoved: 0,
    });

    const plain = Effect.fnUntraced(function* (cwd: string, command: readonly string[]) {
      const result = yield* context.runCli(["lando", "--renderer=plain", ...command], {
        cwd,
        env: gitEnv(context),
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      return result.stdout.trim();
    });
    const repeated = yield* plain(shop, args);
    const ordinary = yield* plain(worktree.path, ["destroy", "--volumes", "--yes"]);
    expect(ordinary).toContain("shop-feature");
    expect(repeated).toContain(ordinary);
    expect(repeated).toContain(worktree.path);
    expect(linkedPaths(context, shop)).toEqual(["shop", "shop-feature"]);
  });

export const localOverrides: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop", { ignoreLocal: false });
    const local = `services:
  web:
    environment:
      LOCAL_ONLY: main-checkout
events:
  pre-start:
    - service: ":host"
      cmd: pwd > hook-cwd
  pre-destroy:
    - service: ":host"
      cmd: pwd >> teardown-cwd
`;
    yield* write(join(shop, ".lando.local.yml"), local);

    const plain = yield* create(context, shop, ["plain"]);
    expect(plain.events.filter((event) => event._tag === "message.warn")).toMatchObject([
      {
        code: "LANDO_LOCAL_OVERRIDE_GIT",
        context: {
          file: join(plain.worktree.path, ".lando.local.yml"),
          layer: "local",
          reason: "local-file-not-ignored",
        },
      },
    ]);
    const withoutCopy = yield* read(join(context.testDir, "shop-plain", ".lando.local.yml"));
    expect(withoutCopy).toMatch(/^name: "?shop-plain"?$/m);
    expect(withoutCopy).not.toContain("LOCAL_ONLY");

    const { worktree } = yield* create(context, shop, ["copied", "--copy-local"]);
    const target = worktree.path;
    const withCopy = yield* read(join(target, ".lando.local.yml"));
    expect(withCopy).toMatch(/^name: "?shop-copied"?$/m);
    expect(withCopy).toContain("LOCAL_ONLY: main-checkout");
    expect(yield* read(join(shop, ".lando.local.yml"))).toBe(local);

    // Copying a local host step does not copy approval, even with the caller's --trust-project.
    const args = ["copied", "--adopt", "--path", target, "--start"];
    yield* succeed(context, shop, ["app:trust"]);
    expect(yield* refuse(context, shop, ["worktree:create", ...args, "--trust-project"])).toMatchObject({
      _tag: "HostApprovalRequiredError",
      appRoot: target,
    });
    expect(existsSync(join(target, "hook-cwd"))).toBe(false);
    yield* succeed(context, target, ["app:trust"]);
    yield* create(context, shop, args);
    yield* expectSameDirectory((yield* read(join(target, "hook-cwd"))).trim(), target);
    expect(existsSync(join(shop, "hook-cwd"))).toBe(false);

    const destroy = ["worktree:destroy", target, "--yes"];
    yield* succeed(context, target, ["app:trust", "--revoke"]);
    expect(yield* refuse(context, shop, [...destroy, "--trust-project"])).toMatchObject({
      _tag: "HostApprovalRequiredError",
      appRoot: target,
    });
    expect(existsSync(join(target, "teardown-cwd"))).toBe(false);
    expect((yield* list(context, shop)).get("shop-copied")?.status).toBe("active");

    yield* succeed(context, target, ["app:trust"]);
    const nested = join(shop, "nested");
    yield* write(join(nested, ".lando.yml"), landofile);
    yield* succeed(context, nested, destroy);
    yield* expectSameDirectory((yield* read(join(target, "teardown-cwd"))).trim(), target);
    expect((yield* list(context, shop)).get("shop-copied")?.status).toBe("stopped");
  });
