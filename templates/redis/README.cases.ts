import { expect } from "bun:test";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../scripts/guides/guide-case.ts";

/** Write an app's Landofile and run JSON commands inside it. */
const appWith = Effect.fnUntraced(function* (context: ScenarioContext, file: string, landofile: string) {
  const root = join(context.testDir, "app");
  yield* Effect.promise(async () => {
    await mkdir(root);
    await writeFile(join(root, file), landofile);
  });
  return { root, run: runIn(context, root) };
});

const runIn = (context: ScenarioContext, cwd: string) =>
  Effect.fnUntraced(function* (exit: number, ...args: string[]) {
    const { exitCode, stdout, stderr } = yield* context.runCli([...args, "--format=json"], { cwd });
    expect(exitCode, stdout + stderr).toBe(exit);
    const envelope = JSON.parse(stdout);
    return exit === 0 ? envelope.result : envelope.error;
  });

export const cases: readonly GuideCase[] = [
  {
    id: "node-app",
    reason: "One command gives a Node app a Redis service, its URL, its start order and a client command",
    tags: ["template", "redis"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { run } = yield* appWith(
          context,
          ".lando.yml",
          `name: shop
runtime: 4
services:
  assets:
    type: node:22
  web:
    type: node:22
    environment:
      LOG_LEVEL: debug
    depends_on:
      - db
  db:
    type: mariadb
`,
        );
        const added = yield* run(0, "create", "redis", "--add");
        expect(added).toMatchObject({ status: "created", mode: "add", answers: { service: "web" } });
        const { landofile } = yield* run(0, "app:config");
        expect(landofile.services.redis).toEqual({ type: "redis" });
        expect(landofile.services.web).toMatchObject({
          type: "node:22",
          environment: { LOG_LEVEL: "debug", REDIS_URL: "redis://redis:6379" },
          depends_on: expect.arrayContaining(["db", "redis"]),
        });
        expect(landofile.services.assets).toEqual({ type: "node:22" });
        expect(landofile.tooling["redis-cli"]).toMatchObject({ service: "redis", cmds: ["redis-cli"] });
      }),
  },
  {
    id: "repeat",
    reason: "Repeating either of two Redis services changes nothing, and a deleted one comes back connected",
    tags: ["template", "redis"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { root, run } = yield* appWith(
          context,
          ".lando.yml",
          "name: shop\nruntime: 4\nservices:\n  web:\n    type: node:22\n",
        );
        const named = [[], ["--name", "sessions"]];
        for (const name of named) yield* run(0, "create", "redis", "--add", ...name);
        const { landofile } = yield* run(0, "app:config");
        for (const name of named)
          expect(yield* run(0, "create", "redis", "--add", ...name)).toMatchObject({
            files: [],
            unchanged: expect.arrayContaining([".lando.yml"]),
          });

        yield* Effect.promise(() => rm(join(root, ".lando", "redis.yml")));
        const restored = yield* run(0, "create", "redis", "--add");
        expect(restored.files.map(({ path }: { path: string }) => path)).toEqual([".lando/redis.yml"]);
        expect((yield* run(0, "app:config")).landofile).toEqual(landofile);
        expect(yield* run(1, "create", "redis", "--add", "--name", "web", "--dry-run")).toMatchObject({
          _tag: "TemplateRequirementError",
          remediation: expect.stringContaining("--name"),
        });
      }),
  },
  {
    id: "lamp-recipe-app",
    reason: "The primary service of a recipe app gets the URL even though it isn't called web",
    tags: ["template", "redis"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* runIn(context, context.testDir)(0, "init", "lamp", "--recipe", "lamp", "--yes");
        const run = runIn(context, join(context.testDir, "lamp"));
        yield* run(0, "create", "redis", "--add");
        const { services } = (yield* run(0, "app:config")).landofile;
        expect(services.redis).toEqual({ type: "redis" });
        expect(services.appserver.environment.REDIS_URL).toBe("redis://redis:6379");
        expect(services.appserver.depends_on).toEqual(expect.arrayContaining(["redis", "database"]));
        expect(services.database).not.toHaveProperty("environment.REDIS_URL");
      }),
  },
  {
    id: "same-named-service",
    reason: "A service already called redis stops the run before anything is written",
    tags: ["template", "redis"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = "name: shop\nruntime: 4\nservices:\n  redis:\n    type: node:22\n";
        const { root, run } = yield* appWith(context, ".lando.yml", landofile);
        expect(yield* run(1, "create", "redis", "--add")).toMatchObject({
          _tag: "TemplateRequirementError",
          remediation: expect.stringContaining("--name"),
        });
        expect(yield* Effect.promise(() => readdir(root))).toEqual([".lando.yml"]);
        expect(yield* Effect.promise(() => readFile(join(root, ".lando.yml"), "utf8"))).toBe(landofile);
        yield* run(0, "create", "redis", "--add", "--name", "cache");
        const { services } = (yield* run(0, "app:config")).landofile;
        expect(services.redis).toMatchObject({
          type: "node:22",
          environment: { REDIS_URL: "redis://cache:6379" },
        });
        expect(services.cache).toEqual({ type: "redis" });
      }),
  },
  {
    id: "two-instances",
    reason: "A second Redis keeps the first one's variable, start order and client command",
    tags: ["template", "redis"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { root, run } = yield* appWith(
          context,
          ".lando.yml",
          "name: shop\nruntime: 4\nservices:\n  api:\n    type: node:22\n",
        );
        // `job-queue` sorts before `redis`, so the first add-on's service must not become the second's default.
        yield* run(0, "create", "redis", "--add");
        const second = yield* run(0, "create", "redis", "--add", "--name", "job-queue");
        expect(second.answers).toEqual({ service: "api" });
        const { services, tooling } = (yield* run(0, "app:config")).landofile;
        expect(services.api.environment).toEqual({
          REDIS_URL: "redis://redis:6379",
          JOB_QUEUE_URL: "redis://job-queue:6379",
        });
        expect(services.api.depends_on.toSorted()).toEqual(["job-queue", "redis"]);
        expect(tooling["redis-cli"].service).toBe("redis");
        expect(tooling["job-queue-cli"].service).toBe("job-queue");

        yield* Effect.promise(async () => {
          const file = join(root, ".lando.yml");
          const text = await readFile(file, "utf8");
          await writeFile(
            file,
            text.replace("type: node:22", "type: node:22\n    environment:\n      - SPARE_URL=taken"),
          );
        });
        expect(yield* run(1, "create", "redis", "--add", "--name", "spare")).toMatchObject({
          _tag: "TemplateRequirementError",
          remediation: expect.stringContaining("--name"),
        });
      }),
  },
  {
    id: "variable-taken-in-a-list",
    reason: "A REDIS_URL written as a KEY=value list entry counts as taken and keeps its value",
    tags: ["template", "redis"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { run } = yield* appWith(
          context,
          ".lando.yml",
          `name: shop
runtime: 4
services:
  web:
    type: node:22
    environment:
      - REDIS_URL=redis://elsewhere:6379
`,
        );
        yield* run(0, "create", "redis", "--add", "--name", "cache");
        expect((yield* run(0, "app:config")).landofile.services.web.environment).toEqual({
          REDIS_URL: "redis://elsewhere:6379",
          CACHE_URL: "redis://cache:6379",
        });
      }),
  },
  {
    id: "unlisted-services",
    reason: "A TypeScript Landofile can't be listed, so the service is typed in and nothing is guessed",
    tags: ["template", "redis"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { root, run } = yield* appWith(
          context,
          ".lando.ts",
          'export default { name: "shop", runtime: 4, services: { web: { type: "node:22" } } };\n',
        );
        const alone = yield* run(0, "create", "redis", "--add");
        expect(alone.lando.fragments).toEqual([{ path: ".lando/redis.yml", included: false }]);
        const fragment = (name: string) =>
          Effect.promise(async () =>
            Bun.YAML.parse(await readFile(join(root, ".lando", `${name}.yml`), "utf8")),
          );
        expect(yield* fragment("redis")).toHaveProperty("services", { redis: { type: "redis" } });
        expect(yield* run(1, "create", "redis", "--add", "--name", "web", "--service", "web")).toMatchObject({
          _tag: "TemplateRequirementError",
        });
        yield* run(0, "create", "redis", "--add", "--name", "cache", "--service", "web");
        expect(yield* fragment("cache")).toHaveProperty("services", {
          cache: { type: "redis" },
          web: { environment: { REDIS_URL: "redis://cache:6379" }, depends_on: ["cache"] },
        });
      }),
  },
  {
    id: "no-services",
    reason: "A project without services gets Redis without a question or a half-written service",
    tags: ["template", "redis"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { run } = yield* appWith(context, ".lando.yml", "name: shop\nruntime: 4\n");
        const added = yield* run(0, "create", "redis", "--add");
        expect(added.answers).toEqual({ service: "" });
        expect((yield* run(0, "app:config")).landofile.services).toEqual({ redis: { type: "redis" } });
      }),
  },
];
