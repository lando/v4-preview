import { expect } from "bun:test";
import { ok } from "node:assert/strict";
import { chmod, mkdtemp, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { PreviewAppResult } from "@lando/sdk/schema";
import { Duration, Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { podman } from "../config/secret-case-support.ts";
import { previewCatalogs, previewDestroy } from "./app-lifecycle-destroy-case-support.ts";

const reports = (cache: string) =>
  Effect.promise(async () =>
    (await readdir(cache, { recursive: true }))
      .filter((path) => path.endsWith(".html"))
      .map((path) => join(cache, path)),
  );

const StartResult = Schema.Struct({
  result: Schema.Struct({
    servicesStarted: Schema.Array(
      Schema.Struct({ name: Schema.String, container: Schema.Struct({ action: Schema.String }) }),
    ),
  }),
  warnings: Schema.Array(
    Schema.Struct({ code: Schema.String, context: Schema.optionalKey(Schema.JsonObject) }),
  ),
});
const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const decodeStart = Schema.decodeUnknownSync(StartResult);

/** What a start, restart, or rebuild did to each container, and every image volume warning it gave. */
const activate = Effect.fnUntraced(function* (
  context: ScenarioContext,
  command: string,
  env: Record<string, string> = {},
) {
  const run = yield* context.runCli(`${command} --format=json`, { env });
  expect(run.exitCode, run.stderr).toBe(0);
  const last = decodeFrame(run.stdout.trimEnd().split("\n").at(-1) ?? "");
  // A streaming command wraps its envelope in the last frame; `restart` prints only the envelope.
  const envelope = decodeStart(last.envelope ?? last);
  return {
    actions: Object.fromEntries(
      envelope.result.servicesStarted.map(({ name, container }) => [name, container.action]),
    ),
    volumeWarnings: envelope.warnings
      .filter(({ code }) => code === "LANDO_IMAGE_VOLUME_UNMAPPED")
      .map((warning) => warning.context),
  };
});

const destroyAfter = (context: ScenarioContext) =>
  Effect.addFinalizer(() =>
    context.runCli("lando destroy --volumes --yes --format=json").pipe(
      Effect.tap((run) => Effect.sync(() => expect(run.exitCode, run.stderr).toBe(0))),
      Effect.orDie,
    ),
  );

const decodeContainers = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ Id: Schema.String, State: Schema.String, StartedAt: Schema.Number })),
  ),
);
const PreviewEnvelope = Schema.Struct({ result: PreviewAppResult });

/** The id, state, and start time of every container of the app, straight from the engine. */
const containers = podman(
  `/v5.0.0/libpod/containers/json?all=true&filters=${encodeURIComponent('{"label":["dev.lando.app=app-lifecycle-demo"]}')}`,
).pipe(
  Effect.map((body) =>
    decodeContainers(body.toString())
      .map(({ Id, State, StartedAt }) => `${Id} ${State} ${StartedAt}`)
      .sort(),
  ),
);

/** The preview of `command`, checked to leave every container as it was. */
const preview = Effect.fnUntraced(function* (
  context: ScenarioContext,
  command: string,
  env: Record<string, string> = {},
) {
  const before = yield* containers;
  const run = yield* context.runCli(`${command} --dry-run --format=json`, { env });
  expect(run.exitCode, run.stderr).toBe(0);
  expect(yield* containers).toEqual(before);
  const last = decodeFrame(run.stdout.trimEnd().split("\n").at(-1) ?? "");
  return Schema.decodeUnknownSync(PreviewEnvelope)(last.envelope ?? last).result;
});

/** Each answer in the words of a start's own result; one that is not definite keeps its name. */
const RESULT_ACTIONS: Readonly<Record<string, string>> = {
  keep: "kept",
  start: "started",
  create: "created",
  replace: "replaced",
};
const promised = ({ services }: PreviewAppResult) =>
  Object.fromEntries(services.map(({ service, action }) => [service, RESULT_ACTIONS[action] ?? action]));

const execOutput = Effect.fnUntraced(function* (context: ScenarioContext, command: string) {
  const run = yield* context.runCli(`lando exec ${command}`);
  expect(run.exitCode, run.stderr).toBe(0);
  return run.stdout.trim();
});

export const cases: readonly GuideCase[] = [
  {
    id: "destroy-preview-catalogs",
    reason: "A retained catalog can be unreadable without hiding other inventory, but purge must refuse.",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: previewCatalogs,
  },
  {
    id: "destroy-preview",
    reason:
      "Preview deletion and retention without consent, lifecycle events, or a change to the running app.",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("app-lifecycle-demo");
        yield* Effect.promise(() =>
          Bun.write(
            join(app, ".lando.local.yml"),
            "events:\n  pre-stop:\n    - lando: app:destroy\n      flags: { dry-run: true }\n",
          ),
        );
        yield* destroyAfter(context);
        // Match the applied plan's provider to the one the scenario registry lists.
        const start = yield* context.runCli("lando start", { env: { LANDO_PROVIDER: "test" } });
        expect(start.exitCode, start.stderr).toBe(0);
        const preview = previewDestroy(context);
        expect(yield* preview("destroy")).toMatchObject({
          dryRun: true,
          actions: {
            containers: "remove",
            routes: "withdraw",
            dataVolumes: "remove",
            snapshots: "keep",
            checkpoints: "keep",
            cacheVolumes: "keep",
            builtImages: "keep",
          },
          inventory: {
            providers: [
              {
                recorded: [{ app: "app-lifecycle-demo", services: ["app", "db"] }],
                runtime: { state: "observed", containers: ["app", "db"] },
              },
            ],
          },
        });
        expect(yield* preview("app:destroy --keep-data --purge-caches")).toMatchObject({
          actions: {
            dataVolumes: "keep",
            cacheVolumes: "remove-unused",
            builtImages: "remove-unused",
            checkpoints: "keep",
          },
        });
        expect(yield* preview("destroy --provider=test --purge -y")).toMatchObject({
          providerId: "test",
          actions: {
            dataVolumes: "remove",
            snapshots: "remove",
            checkpoints: "remove",
            snapshotScope: "all-providers",
            cacheVolumes: "keep",
          },
        });
        expect(yield* preview("destroy --root gone --keep-data")).toMatchObject({
          target: { kind: "missing" },
          actions: { retainedFileSyncCopies: "keep" },
          inventory: { providers: [{ recorded: [], runtime: { containers: [] } }] },
        });
        const plain = yield* context.runCli("lando destroy --dry-run --keep-data");
        expect(plain.exitCode, plain.stderr).toBe(0);
        expect(plain.stdout).toMatch(/Keep:.*data volumes.*checkpoints/u);
        const conflict = yield* context.runCli(
          "lando destroy --dry-run --keep-data --purge -y --format=json",
        );
        expect(conflict.exitCode).toBe(2);
        expect(decodeFrame(conflict.stdout).error).toMatchObject({
          _tag: "CommandInputValidationError",
          reason: "conflict",
        });
        const exists = yield* context.runCli("lando destroy --dry-run --root . --format=json");
        expect(exists.exitCode).toBe(1);
        expect(decodeFrame(exists.stdout).error).toMatchObject({
          _tag: "AppResolveError",
          detail: "root-exists",
        });
        const info = yield* context.runCli("lando info --format=json");
        expect(info.exitCode, info.stderr).toBe(0);
        expect(decodeFrame(info.stdout).result).toMatchObject({
          services: expect.arrayContaining([expect.objectContaining({ service: "db", status: "running" })]),
        });
        const stop = yield* context.runCli("lando stop --format=json", { env: { LANDO_PROVIDER: "test" } });
        expect(stop.exitCode, stop.stdout + stop.stderr).toBe(0);
        expect(decodeFrame(stop.stdout).result, stop.stdout).toMatchObject({
          outcome: "stopped",
          landofileEvents: { status: "ran" },
        });
        expect(stop.events.some((event) => event._tag.startsWith("cli-app:destroy-"))).toBe(false);
      }),
  },
  {
    id: "web-status",
    reason: "Each non-interactive web command leaves a private report without terminal credentials.",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("app-lifecycle-demo");
        const cache = yield* Effect.promise(() => mkdtemp(join(context.testDir, "cache-")));
        const env = { LANDO_USER_CACHE_ROOT: cache, LANDO_SECRET_WEB_DB: "report-secret-7139" };
        yield* Effect.promise(() =>
          Bun.write(
            join(app, ".lando.local.yml"),
            `services:
  app:
    routes:
      - status.lndo.site:3000
      - preview.lndo.site:3000/invite/opaque-preview-7139
      - ${env.LANDO_SECRET_WEB_DB}.lndo.site:3000
  db:
    creds:
      user: snapshot_reader
      password: '\${secret:WEB_DB}'
`,
          ),
        );

        expect((yield* context.runCli("lando app:trust")).exitCode).toBe(0);
        const report = Effect.fnUntraced(function* (command: string, exitCode: number) {
          const before = yield* reports(cache);
          const run = yield* context.runCli(command, { env });
          expect(run.exitCode, run.stderr).toBe(exitCode);
          const after = yield* reports(cache);
          expect(after).toHaveLength(before.length + 1);
          const path = after.find((candidate) => !before.includes(candidate));
          ok(path);
          expect(run.stderr).toContain(path);
          expect(run.stdout).not.toContain(path);
          if (process.platform !== "win32") {
            const file = yield* Effect.promise(() => stat(path));
            expect(file.mode & 0o077).toBe(0);
          }
          const html = yield* Effect.promise(() => Bun.file(path).text());
          expect(html).toMatch(/<main\b/i);
          expect(html).not.toMatch(/<script\b|<meta\b[^>]*http-equiv\s*=\s*["']?refresh\b/i);
          expect(html).not.toContain("snapshot_reader");
          expect(html).not.toContain(env.LANDO_SECRET_WEB_DB);
          expect(html).not.toContain("preview.lndo.site");
          expect(html).not.toContain("opaque-preview-7139");
          return { html, stdout: run.stdout };
        });

        const started = yield* report("lando start --web", 0);
        expect(started.stdout).toContain("app-lifecycle-demo");
        const plain = yield* context.runCli("lando info", { env });
        expect(plain.exitCode, plain.stderr).toBe(0);
        expect(plain.stdout).toContain("snapshot_reader");
        expect(plain.stdout).toContain("preview.lndo.site");
        expect(yield* reports(cache)).toHaveLength(1);
        const snapshot = yield* report("lando info --web", 0);
        expect(snapshot.stdout).toBe(plain.stdout);
        for (const { html } of [started, snapshot]) {
          expect(html).toMatch(/<a\b[^>]*\bhref=["']https?:\/\/status\.lndo\.site[:/"']/i);
          expect(html).toMatch(/\bdb\b/);
        }
        const start = yield* context.runCli("lando start", { env });
        expect(start.exitCode, start.stderr).toBe(0);
        expect(yield* reports(cache)).toHaveLength(2);
        const failed = yield* report("lando start --web -s missing", 1);
        expect(failed.html).not.toContain("status.lndo.site");
        const stop = yield* context.runCli("lando stop", { env });
        expect(stop.exitCode, stop.stderr).toBe(0);
        const stopped = yield* report("lando info --web", 0);
        expect(stopped.html).not.toContain("status.lndo.site");
        expect(stopped.html).toContain("lando start --web");
      }),
  },
  {
    id: "web-refused-storage",
    reason: "A cache other users can write keeps the terminal output and names the directory and the fix.",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        yield* context.fixtures.use("app-lifecycle-demo");
        const cache = yield* Effect.promise(() => mkdtemp(join(context.testDir, "cache-")));
        const env = { LANDO_USER_CACHE_ROOT: cache };
        const plain = yield* context.runCli("lando info", { env });
        expect(plain.exitCode, plain.stderr).toBe(0);
        yield* Effect.promise(() => chmod(cache, 0o777));
        const refused = yield* context.runCli("lando info --web", { env });
        expect(refused.exitCode, refused.stderr).toBe(0);
        expect(refused.stdout).toBe(plain.stdout);
        const canonical = yield* Effect.promise(() => realpath(cache));
        expect(refused.stderr).toContain(`chmod o-w '${canonical}'`);
        expect(refused.stderr).not.toContain("Could not save the web report.");
        expect(yield* reports(cache)).toEqual([]);
      }),
  },
  {
    id: "info-restarts",
    reason:
      "Info reports policy restarts and the current container start time from the inspect it already makes.",
    tags: ["cli", "lifecycle"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const WorkerInfo = Schema.Struct({
          result: Schema.Struct({
            services: Schema.Array(
              Schema.Struct({
                service: Schema.String,
                restartCount: Schema.optionalKey(Schema.Number),
                startedAt: Schema.optionalKey(Schema.String),
              }),
            ),
          }),
        });
        const decodeInfo = Schema.decodeUnknownSync(Schema.fromJsonString(WorkerInfo));
        const readWorker = (stdout: string) => {
          const worker = decodeInfo(stdout.trimEnd()).result.services.find((row) => row.service === "worker");
          ok(worker, "Expected the worker service in info output");
          return worker;
        };

        yield* context.fixtures.use("app-lifecycle-restarts");
        yield* destroyAfter(context);
        const started = yield* context.runCli("lando start --format=json");
        expect(started.exitCode, started.stderr).toBe(0);

        const beforeRun = yield* context.runCli("lando info --format=json");
        expect(beforeRun.exitCode, beforeRun.stderr).toBe(0);
        const before = readWorker(beforeRun.stdout);
        expect(before.restartCount).toBe(0);
        const beforeStarted = Date.parse(before.startedAt ?? "");
        expect(Number.isNaN(beforeStarted)).toBe(false);

        const crashAndWait = Effect.fnUntraced(function* (startedAfter: number) {
          const crash = yield* context.runCli(
            `lando exec worker -- sh -c 'setsid sh -c "sleep 1; kill -KILL $(pidof sleep)" >/dev/null 2>&1 </dev/null &'`,
          );
          expect(crash.exitCode, crash.stderr).toBe(0);
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline) {
            yield* Effect.sleep(Duration.millis(500));
            const info = yield* context.runCli("lando info --format=json");
            if (info.exitCode !== 0) continue;
            const worker = readWorker(info.stdout);
            if (worker.restartCount === 1 && Date.parse(worker.startedAt ?? "") > startedAfter) return worker;
          }
          return undefined;
        });
        const restarted = yield* crashAndWait(beforeStarted);
        ok(restarted, "Expected the worker to restart once under its restart policy");
        const restartedStartedAt = restarted.startedAt;
        ok(restartedStartedAt, "Expected the restarted worker to report its start time");

        const jqCount = yield* context.runCli(
          `lando info --jq '.result.services[] | select(.service == "worker") | .restartCount'`,
        );
        expect(jqCount.exitCode, jqCount.stderr).toBe(0);
        expect(jqCount.stdout.trim()).toBe("1");
        const jqStartedAt = yield* context.runCli(
          `lando info --jq '.result.services[] | select(.service == "worker") | .startedAt'`,
        );
        expect(jqStartedAt.exitCode, jqStartedAt.stderr).toBe(0);
        expect(jqStartedAt.stdout.trim()).toBe(restartedStartedAt);

        const workerAfter = Effect.fnUntraced(function* (command: string) {
          const run = yield* context.runCli(command);
          expect(run.exitCode, run.stderr).toBe(0);
          const info = yield* context.runCli("lando info --format=json");
          expect(info.exitCode, info.stderr).toBe(0);
          return readWorker(info.stdout);
        });
        const afterRestart = yield* workerAfter("lando restart -s worker --format=json");
        expect(afterRestart.restartCount).toBe(0);
        const afterRestartStarted = Date.parse(afterRestart.startedAt ?? "");
        expect(afterRestartStarted).toBeGreaterThan(Date.parse(restartedStartedAt));

        const crashedAgain = yield* crashAndWait(afterRestartStarted);
        ok(crashedAgain, "Expected the worker to restart under its policy after a manual restart");
        expect((yield* workerAfter("lando stop -s worker --format=json")).restartCount).toBe(1);
        const afterStart = yield* workerAfter("lando start -s worker --format=json");
        expect(afterStart.restartCount).toBe(0);
        expect(Date.parse(afterStart.startedAt ?? "")).toBeGreaterThan(
          Date.parse(crashedAgain.startedAt ?? ""),
        );
      }),
  },
  {
    id: "image-volume-warnings",
    reason:
      "Lando warns before image VOLUME data can be lost, stays quiet otherwise, and declared storage keeps it.",
    tags: ["cli", "lifecycle"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: app-lifecycle-image-volumes
primary: cache
services:
  cache:
    type: compose
    image: docker.io/library/redis:7-alpine
    appMount: false
  saved:
    type: compose
    image: docker.io/library/redis:7-alpine
    appMount: false
    storage:
      - "/data"
`,
          ),
        );
        yield* destroyAfter(context);
        const mark = Effect.fnUntraced(function* (service: string) {
          yield* execOutput(context, `${service} -- sh -c 'echo kept > /data/marker'`);
        });
        const marker = (service: string) => execOutput(context, `${service} -- cat /data/marker`);
        const cacheAtRisk = (action: string) => [{ service: "cache", target: "/data", action }];

        const first = yield* activate(context, "lando start");
        expect(first.volumeWarnings).toEqual(cacheAtRisk("created"));
        yield* mark("cache");
        yield* mark("saved");

        const unchanged = yield* activate(context, "lando start");
        expect(unchanged).toEqual({ actions: { cache: "kept", saved: "kept" }, volumeWarnings: [] });
        const restarted = yield* activate(context, "lando restart");
        expect(restarted).toEqual({ actions: { cache: "started", saved: "started" }, volumeWarnings: [] });
        expect(yield* marker("cache")).toBe("kept");

        const rebuilt = yield* activate(context, "lando rebuild -y");
        expect(rebuilt.volumeWarnings).toEqual(cacheAtRisk("replaced"));
        expect(yield* execOutput(context, "cache -- ls /data")).not.toContain("marker");
        expect(yield* marker("saved")).toBe("kept");

        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.local.yml"),
            'services:\n  cache:\n    storage:\n      - "/data"\n',
          ),
        );
        const declared = yield* activate(context, "lando start");
        expect(declared).toEqual({
          actions: { cache: "replaced", saved: "kept" },
          volumeWarnings: cacheAtRisk("replaced"),
        });
        yield* mark("cache");
        expect((yield* activate(context, "lando rebuild -y")).volumeWarnings).toEqual([]);
        expect(yield* marker("cache")).toBe("kept");
      }),
  },
  {
    id: "stock-postgres-storage",
    reason:
      "PostgreSQL 18 keeps its data below the image VOLUME, so Lando never asks for storage at the parent path.",
    tags: ["cli", "lifecycle"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const InfoResult = Schema.Struct({
          result: Schema.Struct({
            services: Schema.Array(
              Schema.Struct({
                mounts: Schema.Array(
                  Schema.Struct({
                    target: Schema.String,
                    origin: Schema.String,
                    observation: Schema.String,
                    lifetime: Schema.String,
                  }),
                ),
              }),
            ),
          }),
        });
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: app-lifecycle-stock-postgres
services:
  db:
    type: postgres:18
    appMount: false
`,
          ),
        );
        yield* destroyAfter(context);
        const sql = (statement: string) =>
          execOutput(context, `db -- psql -U lando -d app-lifecycle-stock-postgres -Atc "${statement}"`);

        expect((yield* activate(context, "lando start")).volumeWarnings).toEqual([]);
        yield* sql("create table kept as select 42 as answer");

        const json = yield* context.runCli("lando info --format=json");
        expect(json.exitCode, json.stderr).toBe(0);
        const mounts = Schema.decodeUnknownSync(Schema.fromJsonString(InfoResult))(
          json.stdout,
        ).result.services.flatMap((service) => service.mounts);
        expect(mounts).toContainEqual({
          target: "/var/lib/postgresql/data",
          origin: "planned",
          observation: "present",
          lifetime: "retained",
        });
        expect(mounts).toContainEqual({
          target: "/var/lib/postgresql",
          origin: "runtime",
          observation: "present",
          lifetime: "unknown",
        });
        const human = yield* context.runCli("lando info");
        expect(human.exitCode, human.stderr).toBe(0);
        expect(human.stdout).toContain("/var/lib/postgresql/data");
        expect(human.stdout).not.toContain("storage:");

        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.local.yml"),
            'services:\n  db:\n    environment:\n      GUIDE_DRIFT: "yes"\n',
          ),
        );
        expect(yield* activate(context, "lando start")).toEqual({
          actions: { db: "replaced" },
          volumeWarnings: [],
        });
        expect(yield* sql("show data_directory")).toBe("/var/lib/postgresql/data");
        expect(yield* sql("select answer from kept")).toBe("42");
      }),
  },
  {
    id: "dry-run-matches",
    reason: "A dry run changes nothing and names what the real start, restart, and rebuild then do.",
    tags: ["cli", "lifecycle"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("app-lifecycle-demo");
        yield* destroyAfter(context);
        const compare = Effect.fnUntraced(function* (command: string, answer = "") {
          const before = yield* preview(context, command, env);
          const { actions } = yield* activate(context, `${command}${answer}`, env);
          expect(actions, command).toEqual(promised(before));
          return before;
        });
        const env = { LANDO_SECRET_API_TOKEN: "dry-run-secret-5521" };
        yield* compare("lando start");
        expect(yield* containers).toHaveLength(2);
        expect(promised(yield* compare("lando start"))).toEqual({ app: "kept", db: "kept" });
        expect(promised(yield* compare("lando restart"))).toEqual({ app: "started", db: "started" });

        yield* Effect.promise(() =>
          Bun.write(
            join(app, ".lando.yml"),
            `name: app-lifecycle-demo
primary: app
services:
  app:
    type: "node:22"
    environment:
      GREETING: hello
      API_TOKEN: "\${secret:API_TOKEN}"
`,
          ),
        );
        expect((yield* context.runCli("lando app:trust")).exitCode).toBe(0);
        const text = yield* context.runCli("lando start --dry-run");
        expect(text.exitCode, text.stderr).toBe(0);
        expect(text.stdout).toContain(
          "Changed since the last start: environment.API_TOKEN, environment.GREETING",
        );
        expect(text.stdout).toContain("db: no longer in the app");
        expect(text.stdout).toMatch(/lando-app-lifecycle-demo--db--postgresql-data: Lando keeps its data/);
        expect(text.stdout).toContain("API_TOKEN: missing");
        expect((yield* preview(context, "lando start")).secrets).toMatchObject([
          { name: "API_TOKEN", status: "missing", services: ["app"] },
        ]);
        const changed = yield* compare("lando start");
        expect(changed).toMatchObject({
          services: [{ service: "app", action: "replace", reason: "config" }],
          removed: [{ service: "db", observed: true }],
          secrets: [{ name: "API_TOKEN", status: "available" }],
        });
        expect(JSON.stringify(changed)).not.toContain(env.LANDO_SECRET_API_TOKEN);
        expect((yield* preview(context, "lando start", env)).removed).toEqual([]);

        yield* compare("lando restart --service app");
        expect(promised(yield* compare("lando rebuild", " --yes"))).toEqual({ app: "replaced" });
      }),
  },
  {
    id: "web-machine-output",
    reason: "Reject machine formats before starting any service or writing a web report.",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* context.fixtures.use("app-lifecycle-demo");
        const cache = yield* Effect.promise(() => mkdtemp(join(context.testDir, "cache-")));
        const env = { LANDO_USER_CACHE_ROOT: cache };
        const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
        const start = yield* context.runCli("lando start --web --format=json", { env });
        const snapshot = yield* context.runCli("lando info --web --format=json", { env });
        for (const format of ["yaml", "ndjson"]) {
          const refused = yield* context.runCli(`lando start --web --format=${format}`, { env });
          expect(refused.exitCode, refused.stderr).toBe(2);
        }
        const info = yield* context.runCli("lando info --format=json", { env });
        expect(info.exitCode, info.stderr).toBe(0);
        expect(decode(info.stdout)).toMatchObject({
          result: { services: [{ status: "stopped" }, { status: "stopped" }] },
        });
        expect(yield* reports(cache)).toEqual([]);
        const conflict = {
          ok: false,
          error: { _tag: "CommandInputValidationError", field: "web", reason: "conflict" },
        };
        expect(start.exitCode, start.stderr).toBe(2);
        expect(decode(start.stdout.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({
          _tag: "result",
          envelope: conflict,
        });
        expect(snapshot.exitCode, snapshot.stderr).toBe(2);
        expect(decode(snapshot.stdout)).toMatchObject(conflict);
      }),
  },
];
