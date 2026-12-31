import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import {
  create,
  git,
  lando,
  list,
  refuse,
  repository,
  succeed,
  write,
} from "./git-worktrees-case-support.ts";

type Context = Parameters<GuideCase["run"]>[0];

const registerPurge = (context: Context, cwd: string) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (!existsSync(join(cwd, ".lando.yml"))) return;
      const run = yield* context.runCli(["lando", "destroy", "--purge", "--yes", "--format=json"], {
        cwd,
        timeoutMs: 90_000,
      });
      expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    }).pipe(Effect.orDie),
  );

const tool = Effect.fnUntraced(function* (context: Context, cwd: string, args: readonly string[]) {
  const run = yield* context.runCli(["lando", ...args], { cwd });
  expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  return run.stdout.trim();
});

const postgres = (context: Context) => (cwd: string, sql: string) =>
  tool(context, cwd, ["psql", "-v", "ON_ERROR_STOP=1", "-tAc", sql]);

export const seededWorktrees: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    // A fresh folder name keeps this run's apps apart from anything already on the host.
    const name = `shop-${crypto.randomUUID().slice(0, 8)}`;
    const shop = join(context.testDir, name);
    // Committed, so every worktree serves it. The route is HTTP only on a hostname this run owns.
    yield* repository(context, name, {
      files: { "index.html": "served from a worktree\n" },
      landofile: `services:
  web:
    type: nginx
    routes:
      - hostname: ${name}.lndo.site
        scheme: http
  database:
    type: postgres
`,
    });
    expect(git(context, shop, "ls-files", "index.html")).toBe("index.html");
    const live = join(context.testDir, `${name}-live`);
    const pinned = join(context.testDir, `${name}-pinned`);
    const psql = postgres(context);
    const products = (cwd: string) => psql(cwd, "SELECT count(*) FROM products;");
    // The main checkout claims `<name>.lndo.site`, so the worktree named `live` is suffixed onto this host.
    const host = `${name}--live.lndo.site`;
    /** The worktree's list row and what the router serves for its route, asked on loopback like the proxy's clients. */
    const served = Effect.fnUntraced(function* () {
      const row = (yield* list(context, shop)).get(`${name}-live`);
      const route = row?.routes.map((url) => new URL(url)).find((url) => url.hostname === host);
      if (row === undefined || route === undefined)
        return yield* Effect.die(`The running worktree app lists no route on ${host}`);
      expect(route.protocol).toBe("http:");
      const response = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${route.port === "" ? "80" : route.port}${route.pathname}`, {
          headers: { Host: route.host },
          redirect: "manual",
        }),
      );
      return { row, status: response.status, body: yield* Effect.promise(() => response.text()) };
    });

    yield* registerPurge(context, shop);
    yield* registerPurge(context, live);
    const request = ["live", "--seed-data", "--start"];
    expect(yield* refuse(context, shop, ["worktree:create", ...request])).toMatchObject({
      reason: "source-not-applied",
    });
    expect((yield* list(context, shop)).get(`${name}-live`)).toMatchObject({
      status: "uninitialized",
      provisioning: { phase: "staged" },
    });
    yield* succeed(context, shop, ["start"]);
    yield* psql(shop, "CREATE TABLE products (id int); INSERT INTO products VALUES (1), (2), (3);");
    yield* succeed(context, shop, ["stop"]);
    expect(yield* refuse(context, shop, ["worktree:create", ...request])).toMatchObject({
      reason: "source-database-not-running",
      remediation: expect.stringContaining("lando start"),
    });
    expect((yield* list(context, shop)).get(`${name}-live`)).toMatchObject({
      provisioning: { phase: "staged" },
    });
    yield* succeed(context, shop, ["start"]);
    yield* succeed(context, shop, ["checkpoint:create", "--label", "baseline"]);
    yield* psql(shop, "INSERT INTO products VALUES (4);");

    // Live data: the worktree starts with the main checkout's four rows and then goes its own way.
    const overlay = join(live, ".lando.user.yml");
    yield* write(
      overlay,
      `events:
  pre-start:
    - lando: app:checkpoint:create
      flags: {label: startup}
  post-start:
    - lando: app:checkpoint:restore
      args: {reference: startup}
      flags: {yes: true}
`,
    );
    const seeded = yield* create(context, shop, request);
    yield* Effect.promise(() => Bun.file(overlay).delete());
    expect(seeded.worktree.provisioning).toBeUndefined();
    expect(seeded.worktree).toMatchObject({ name: `${name}-live`, status: "active" });
    // Post-start failures can be warnings. Verify the manual checkpoint and the restore's undo point.
    expect((yield* succeed(context, live, ["checkpoint:list"])).result()).toMatchObject({
      checkpoints: [{ recoveryReason: "pre-restore" }, { recoveryReason: "manual", label: "startup" }],
    });
    expect(yield* products(live)).toBe("4");
    yield* psql(live, "INSERT INTO products VALUES (5);");
    expect(yield* products(shop)).toBe("4");

    // Only the suffixed hostname is the worktree's, and it serves the committed page.
    const before = yield* served();
    expect(before.row.status).toBe("active");
    expect(before.row.routes.map((url) => new URL(url).hostname)).toEqual([host]);
    expect({ status: before.status, body: before.body }).toEqual({
      status: 200,
      body: "served from a worktree\n",
    });

    // Every refusal happens before teardown: same running app, same route answer, same rows.
    const remove = ["worktree:destroy", "live", "--remove-git-worktree", "--purge", "--yes"];
    const intact = Effect.fnUntraced(function* (head: string) {
      const after = yield* served();
      expect(after).toEqual({ ...before, row: { ...before.row, head } });
      expect(yield* products(live)).toBe("5");
    });
    yield* write(join(live, "notes.txt"), "not committed\n");
    expect(yield* refuse(context, shop, remove)).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "dirty",
    });
    yield* intact(before.row.head);

    git(context, live, "add", "notes.txt");
    git(context, live, "commit", "--quiet", "--message", "Keep notes");
    const unmerged = git(context, live, "rev-parse", "HEAD");
    expect(yield* refuse(context, shop, remove)).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "unmerged",
    });
    yield* intact(unmerged);

    expect(
      yield* refuse(context, live, ["worktree:destroy", shop, "--remove-git-worktree", "--force", "--yes"]),
    ).toMatchObject({ _tag: "AppWorktreeError", reason: "main-checkout" });
    expect(yield* products(shop)).toBe("4");
    yield* intact(unmerged);

    // A checkpoint: the saved three rows, whatever the main checkout has done since, left stopped without --start.
    yield* registerPurge(context, pinned);
    const fromCheckpoint = yield* create(context, shop, ["pinned", "--from-checkpoint", "baseline"]);
    expect(fromCheckpoint.worktree).toMatchObject({ status: "stopped" });
    yield* succeed(context, pinned, ["start"]);
    expect(yield* products(pinned)).toBe("3");
    expect(yield* products(shop)).toBe("4");

    // --force removes the unmerged worktree, its app, and its data. The main checkout's app is untouched.
    yield* succeed(context, shop, [...remove.slice(0, -1), "--force", "--yes"]);
    expect(existsSync(live)).toBe(false);
    expect(yield* products(shop)).toBe("4");
  });

export const checkpointExperiments: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const name = `shop-${crypto.randomUUID().slice(0, 8)}`;
    const shop = yield* repository(context, name, {
      landofile: `services:
  database:
    type: postgres
  cache:
    type: redis
`,
    });
    const first = join(context.testDir, `${name}-index-a`);
    const second = join(context.testDir, `${name}-index-b`);
    for (const cwd of [shop, first, second]) yield* registerPurge(context, cwd);

    const psql = postgres(context);
    const setCache = Effect.fnUntraced(function* (cwd: string, value: string) {
      expect(yield* tool(context, cwd, ["redis-cli", "SET", "experiment", value])).toBe("OK");
    });
    const diverge = Effect.fnUntraced(function* (cwd: string, value: "main" | "index-a" | "index-b") {
      yield* psql(cwd, `UPDATE products SET variant = '${value}';`);
      yield* setCache(cwd, value);
    });
    const expectState = Effect.fnUntraced(function* (cwd: string, value: string) {
      const database = yield* psql(cwd, "SELECT variant FROM products;");
      const cache = yield* tool(context, cwd, ["redis-cli", "GET", "experiment"]);
      expect({ database, cache }, cwd).toEqual({ database: value, cache: value });
    });

    yield* succeed(context, shop, ["start"]);
    yield* psql(shop, "CREATE TABLE products (variant text); INSERT INTO products VALUES ('baseline');");
    yield* setCache(shop, "baseline");
    yield* succeed(context, shop, ["checkpoint:create", "--label", "baseline"]);
    yield* diverge(shop, "main");

    // Each e2e invocation spawns its own CLI process with the same Lando roots.
    const creates = yield* Effect.all(
      ["index-a", "index-b"].map((branch) =>
        lando(context, shop, ["worktree:create", branch, "--from-checkpoint", "baseline", "--start"]),
      ),
      { concurrency: "unbounded" },
    );
    for (const run of creates) expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    const running = yield* list(context, shop);
    expect(running.get(`${name}-index-a`)?.status).toBe("active");
    expect(running.get(`${name}-index-b`)?.status).toBe("active");
    yield* expectState(first, "baseline");
    yield* expectState(second, "baseline");

    yield* succeed(context, first, ["checkpoint:create", "--label", "before-migration"]);
    yield* diverge(first, "index-a");
    yield* diverge(second, "index-b");
    yield* expectState(first, "index-a");
    yield* expectState(second, "index-b");
    yield* expectState(shop, "main");

    yield* succeed(context, first, ["checkpoint:restore", "before-migration", "--yes"]);
    yield* expectState(first, "baseline");
    const removed = yield* succeed(context, shop, [
      "worktree:destroy",
      "index-a",
      "--remove-git-worktree",
      "--purge",
      "--yes",
    ]);
    // Both the manual checkpoint and the pre-restore checkpoint cover PostgreSQL and Redis.
    expect(removed.result()).toMatchObject({
      removedGitWorktree: true,
      outcome: "destroyed",
      dataVolumesRemoved: true,
      snapshotsRemoved: 4,
    });
    yield* expectState(second, "index-b");
    yield* expectState(shop, "main");
  });
