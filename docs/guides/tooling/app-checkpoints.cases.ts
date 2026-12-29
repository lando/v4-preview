import { expect } from "bun:test";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const sqliteStore = "sqlite-3eb002d8ba65f4480570db23531e91f1";

const writeSqliteApp = (root: string, name: string, volume?: string) => {
  const settings =
    volume === undefined
      ? "projectUser: www-data"
      : `storage:
      - store: ${volume}
        target: /app/data`;
  return Effect.promise(() =>
    Bun.write(
      join(root, ".lando.yml"),
      `name: ${name}
services:
  appserver:
    type: php:8.3
    via: cli
    appMount:
      target: /app
      accelerate: false
    sqlite:
      path: data/example.sqlite
    ${settings}
`,
    ),
  );
};

const startSqliteApp = Effect.fnUntraced(function* (context: ScenarioContext, mount: "bind" | "volume") {
  const name = `checkpoint-sqlite-${crypto.randomUUID().slice(0, 8)}`;
  const volume = mount === "volume" ? `lando-${name}--appserver--data` : undefined;
  yield* writeSqliteApp(context.testDir, name, volume);
  const run = Effect.fnUntraced(function* (command: string | readonly string[]) {
    const result = yield* context.runCli(command);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    return result.stdout;
  });
  yield* Effect.addFinalizer(() => run("lando destroy --yes --purge --format=json").pipe(Effect.orDie));
  yield* run("lando start --format=json");
  const php = (code: string) =>
    run([
      "exec",
      "appserver",
      "--",
      "php",
      "-r",
      `$db = new PDO("sqlite:/app/data/example.sqlite"); $sibling = "/app/data/sibling.txt"; ${code}`,
    ]);
  const readData = php(`echo json_encode([
    "rows" => $db->query("SELECT id FROM notes ORDER BY id")->fetchAll(PDO::FETCH_COLUMN),
    "sibling" => file_get_contents($sibling)
  ]);`);
  return { run, php, readData };
});

export const cases: readonly GuideCase[] = [
  {
    id: "sqlite-volume-boundary",
    reason: "Refuse a whole volume holding a declared SQLite file even when explicitly selected (#2915).",
    tags: ["checkpoints", "sqlite"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* writeSqliteApp(context.testDir, "checkpoint-sqlite", "app-data");
        const started = yield* context.runCli("lando start --format=json");
        expect(started.exitCode, started.stdout).toBe(0);
        for (const flags of [[], ["--store", "app-data"]]) {
          const refused = yield* context.runCli(["checkpoint:create", ...flags, "--format=json"]);
          expect(refused.exitCode, refused.stdout).toBe(1);
          expect(JSON.parse(refused.stdout)).toMatchObject({
            ok: false,
            error: {
              _tag: "AppCheckpointConflictError",
              reason: "overlapping-stores",
              message: expect.stringContaining("data/example.sqlite"),
              remediation: expect.stringContaining(`--store ${sqliteStore}`),
            },
          });
        }
        const listed = yield* context.runCli("lando checkpoint:list --format=json");
        expect(listed.exitCode, listed.stdout).toBe(0);
        expect(JSON.parse(listed.stdout)).toMatchObject({ result: { checkpoints: [] } });
      }),
  },
  {
    id: "sqlite-file-restore",
    reason: "Restore the declared SQLite file without rolling back its sibling on the same volume (#2915).",
    tags: ["checkpoints", "sqlite"],
    layer: "e2e",
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const { run, php, readData } = yield* startSqliteApp(context, "volume");
        yield* php(`$db->exec("CREATE TABLE notes (id INTEGER PRIMARY KEY); INSERT INTO notes VALUES (1),(2)");
          file_put_contents($sibling, "before");`);
        expect(JSON.parse(yield* readData)).toEqual({ rows: [1, 2], sibling: "before" });

        const created = yield* run(
          `lando checkpoint:create --store ${sqliteStore} --label file-only --format=json`,
        );
        const members = [{ service: "appserver", store: sqliteStore }];
        expect(JSON.parse(created)).toMatchObject({
          result: { selection: "explicit", recoveryReason: "manual", members },
        });

        yield* php(`$db->exec("UPDATE notes SET id = id + 10"); file_put_contents($sibling, "after");`);
        expect(JSON.parse(yield* readData)).toEqual({ rows: [11, 12], sibling: "after" });

        const restored = yield* run("lando checkpoint:restore file-only --yes --format=json");
        expect(JSON.parse(restored)).toMatchObject({
          result: { restored: [sqliteStore], recovery: { recoveryReason: "pre-restore", members } },
        });
        expect(JSON.parse(yield* readData)).toEqual({ rows: [1, 2], sibling: "after" });
      }),
  },
  {
    id: "sqlite-missing-file-restore",
    reason: "The project user can write the private SQLite file restored on a direct app bind (#2915).",
    tags: ["checkpoints", "sqlite"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const data = join(context.testDir, "data");
        const path = join(data, "example.sqlite");
        yield* Effect.promise(() => mkdir(data));
        const { run, php, readData } = yield* startSqliteApp(context, "bind");
        yield* php(`$db->exec("CREATE TABLE notes (id INTEGER); INSERT INTO notes VALUES (11)");`);
        const { uid, gid } = yield* Effect.promise(() => lstat(path));
        yield* run(`lando checkpoint:create --store ${sqliteStore} --label direct --format=json`);
        yield* Effect.promise(() => Bun.file(path).delete());
        yield* Effect.promise(() => Bun.write(join(data, "sibling.txt"), "22"));

        const restored = yield* run("lando checkpoint:restore direct --no-snapshot --yes --format=json");
        expect(JSON.parse(restored)).toMatchObject({ result: { restored: [sqliteStore] } });
        const file = yield* Effect.promise(() => lstat(path));
        expect(file).toMatchObject({ uid, gid });
        expect(file.mode & 0o777).toBe(0o600);
        yield* php(`$db->exec("INSERT INTO notes VALUES (42)");`);
        expect(JSON.parse(yield* readData)).toEqual({ rows: [11, 42], sibling: "22" });
      }),
  },
];
