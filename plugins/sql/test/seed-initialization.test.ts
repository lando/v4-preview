import { afterEach, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber } from "effect";

import { executeDbCommand } from "../src/execute.ts";
import { makeSqlTestDeps, sqlResult } from "./support/fakes.ts";

const harnesses: ReturnType<typeof makeSqlTestDeps>[] = [];
const setup = (type = "mysql:8.0", version = "8.0") => {
  const harness = makeSqlTestDeps({
    type,
    password: "test-only",
    countStdout: "0",
    observedVersion: version,
    snapshotVersion: version,
  });
  harnesses.push(harness);
  return harness;
};
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.dispose();
});
const input = { action: "seed", file: "dump.sql.gz" } as const;

test("seed failure persists quarantine and refuses another claim", async () => {
  const harness = setup();
  const deps = {
    ...harness.deps,
    prepareServiceTransfer: harness.prepareWithDelivery(() => Effect.fail(new Error("import failed"))),
  };
  const exit = await Effect.runPromiseExit(executeDbCommand(deps, input));
  expect(Exit.isFailure(exit)).toBe(true);
  const volume = await Effect.runPromise(harness.deps.inspectVolume("database", "sql-app_database_data"));
  if (!volume?.identity) throw new Error("fixture identity missing");
  const state = await Effect.runPromise(deps.initialization(volume.identity));
  expect((await Effect.runPromise(state.read))?.state._tag).toBe("failed");
  expect(await Effect.runPromise(state.begin("retry"))).toBe(false);
});

test.each([
  ["mysql:8.4", "1\n", "8.4"],
  ["mariadb:10.11", "1\n", "10.11-MariaDB"],
  ["mariadb:10.11", "0\n1\n", "10.11-MariaDB"],
  ["mysql:8.4", "warning 0\n", "8.4"],
  ["postgres:16", "1\n", "16.6"],
  ["postgres:16", "0\n1\n", "16.6"],
])("%s refuses a seed when the locked routine check reports %j", async (type, stdout, version) => {
  const harness = setup(type, version);
  const result = await Effect.runPromise(
    executeDbCommand(
      {
        ...harness.deps,
        exec: (service, command, env) =>
          harness.lifecycle().includes("lock") &&
          /information_schema\.routines|pg_catalog\.pg_proc/iu.test(command.join(" "))
            ? sqlResult({ exitCode: 0, stdout, stderr: "" })
            : harness.deps.exec(service, command, env),
      },
      input,
    ).pipe(Effect.result),
  );

  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "SqlSeedStateError", status: "fresh" } });
  expect(harness.transfers()).toEqual([]);
  const volume = await Effect.runPromise(harness.deps.inspectVolume("database", "sql-app_database_data"));
  if (!volume?.identity) throw new Error("fixture identity missing");
  const state = await Effect.runPromise(harness.deps.initialization(volume.identity));
  expect((await Effect.runPromise(state.read))?.state._tag).toBe("fresh");
});

test("zero tables do not authorize seeding when shared state is absent", async () => {
  const harness = setup();
  const deps = {
    ...harness.deps,
    initialization: () =>
      Effect.succeed({
        read: Effect.succeed(null),
        begin: () => Effect.succeed(false),
        finish: () => Effect.succeed(false),
      }),
  };
  const exit = await Effect.runPromiseExit(executeDbCommand(deps, input));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(harness.transfers()).toHaveLength(0);
});

test("adopted volumes cannot seed even if a caller supplies fresh state", async () => {
  const harness = setup();
  const deps = {
    ...harness.deps,
    inspectVolume: (service: string, store: string) =>
      harness.deps.inspectVolume(service, store).pipe(
        Effect.map((volume) =>
          volume?.identity === undefined
            ? volume
            : {
                ...volume,
                identity: { ...volume.identity, origin: "adopted" as const },
              },
        ),
      ),
  };
  const exit = await Effect.runPromiseExit(executeDbCommand(deps, input));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(harness.transfers()).toHaveLength(0);
});

test("interruption after claim persists failed quarantine", async () => {
  const harness = setup();
  const state = await Effect.runPromise(
    Effect.gen(function* () {
      const volume = yield* harness.deps.inspectVolume("database", "sql-app_database_data");
      if (!volume?.identity) throw new Error("fixture identity missing");
      return yield* harness.deps.initialization(volume.identity);
    }),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        executeDbCommand(
          {
            ...harness.deps,
            prepareServiceTransfer: harness.prepareWithDelivery(() =>
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            ),
          },
          input,
        ),
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
    }),
  );
  expect((await Effect.runPromise(state.read))?.state._tag).toBe("failed");
  expect(await Effect.runPromise(state.begin("retry"))).toBe(false);
});

test("replacement after claim prevents all database mutation", async () => {
  const harness = setup();
  let replaced = false;
  const deps = {
    ...harness.deps,
    initialization: (identity: Parameters<typeof harness.deps.initialization>[0]) =>
      harness.deps.initialization(identity).pipe(
        Effect.map((state) => ({
          ...state,
          begin: (operationId: string) =>
            state.begin(operationId).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  replaced = true;
                }),
              ),
            ),
        })),
      ),
    inspectVolume: (service: string, store: string) =>
      harness.deps
        .inspectVolume(service, store)
        .pipe(
          Effect.map((volume) =>
            replaced && volume?.identity
              ? { ...volume, identity: { ...volume.identity, generation: "replacement" } }
              : volume,
          ),
        ),
  };
  const exit = await Effect.runPromiseExit(executeDbCommand(deps, input));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(harness.transfers()).toHaveLength(0);
  expect(harness.lifecycle()).toEqual(["lock"]);
});

test.each([
  ["mysql:8.0", "8.0"],
  ["postgres:16", "16.6"],
])("a snapshot seed waits for the empty %s database", async (type, version) => {
  const harness = setup(type, version);
  const steps: string[] = [];
  let notReady = 2;
  const deps = {
    ...harness.deps,
    resume: (...args: Parameters<typeof harness.deps.resume>) =>
      harness.deps.resume(...args).pipe(Effect.tap(() => Effect.sync(() => steps.push("resume")))),
    exec: (...args: Parameters<typeof harness.deps.exec>) => {
      const [, command] = args;
      if (!steps.includes("resume") || !command.includes("SELECT 1")) return harness.deps.exec(...args);
      if (notReady > 0) {
        notReady -= 1;
        steps.push("not-ready");
        return sqlResult({ exitCode: 1, stdout: "", stderr: "Connection refused" });
      }
      steps.push("ready");
      return harness.deps.exec(...args);
    },
  };

  const result = await Effect.runPromise(
    executeDbCommand(deps, { action: "seed", snapshotId: "before-reset" }),
  );

  expect(result.seedStatus).toBe("seeded");
  expect(harness.restores()).toHaveLength(1);
  expect(steps).toEqual(["resume", "not-ready", "not-ready", "ready"]);
});
