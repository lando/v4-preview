import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, planAppIdentity } from "@lando/sdk/schema";
import { Cause, Deferred, Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import type { SqliteHelperDeps } from "../src/sqlite-helper.ts";
import { lockSqliteMutation } from "../src/sqlite-mutation-session.ts";

test.each([
  ["slow restore finishes without releasing the connection", "restore", ".settled"],
  ["slow backup finishes without releasing the connection", "backup", ".ready"],
  ["startup with no lock acknowledgement times out", "startup", ".version"],
  ["successful helper exit without a receipt fails", "exit", undefined],
  ["settlement without a valid receipt fails", "invalid", undefined],
  ["interruption during restore closes the helper", "interrupt", undefined],
  ["interruption after SQLite writes its receipt still reports the commit", "committed", undefined],
] as const)("SQLite mutation session: %s", async (_description, scenario, timedOutput) => {
  const root = AbsolutePath.make(makeProcessTestDir("sqlite-mutation-session-"));
  const target = { kind: "file", family: "sqlite", name: "app", type: "php", path: "site.sqlite" } as const;
  const started = Deferred.makeUnsafe<void>();
  const cleaned = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  let commits = 0;
  const probeEntered = Promise.withResolvers<void>();
  const outputs = new Map(
    [".version", ".ready", ".settled"].map((suffix) => [suffix, Promise.withResolvers<boolean>()]),
  );
  const sqlite: SqliteHelperDeps = {
    applied: { root, identity: planAppIdentity({ root }) },
    inspect: () => Effect.succeed({ status: "stopped", running: false }),
    pullArtifact: () => Effect.succeed({}),
    paths: { ownerSnapshotsDir: () => root },
    privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
    run: ({ stdinStream }) => {
      if (stdinStream === undefined) return Effect.succeed({ exitCode: 0, stdout: "ok\n", stderr: "" });
      return Effect.gen(function* () {
        const input = stdinStream[Symbol.asyncIterator]();
        const read = Effect.promise(() => input.next());
        const decode = (input: IteratorResult<Uint8Array>) => {
          if (input.done === true) throw new Error("SQLite helper input ended early.");
          return new TextDecoder().decode(input.value);
        };
        const writeOutput = (sql: string, name: string, value: string) => {
          const file = new RegExp(`^\\.output "/scratch/([^/"]+\\.${name})"$`, "mu").exec(sql)?.[1];
          if (file === undefined) throw new Error(`Missing ${name} output.`);
          writeFileSync(join(root, file), value);
          outputs.get(`.${name}`)?.resolve(true);
        };
        const prelude = decode(yield* read);
        if (scenario === "startup") {
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }
        writeOutput(prelude, "version", "3.45.1\n");
        if (scenario === "backup") {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(resume);
          const file = /^\.backup main "\/scratch\/([^/"]+)"$/mu.exec(prelude)?.[1];
          if (file === undefined) throw new Error("Missing recovery backup.");
          writeFileSync(join(root, file), "SQLite format 3\0captured recovery");
        }
        writeOutput(prelude, "ready", "ready\n");
        if (scenario !== "backup") {
          const mutation = decode(yield* read);
          if (scenario === "committed") writeOutput(mutation, "completed", "restore-id\n");
          yield* Deferred.succeed(started, undefined);
          if (scenario === "exit") return { exitCode: 0, stdout: "", stderr: "" };
          if (scenario !== "interrupt" && scenario !== "committed") {
            if (scenario === "restore") yield* Deferred.await(resume);
            writeOutput(mutation, "completed", scenario === "restore" ? "restore-id\n" : "");
            writeOutput(mutation, "settled", "settled\n");
          }
        }
        yield* read;
        return { exitCode: 0, stdout: "", stderr: "" };
      }).pipe(Effect.ensuring(Deferred.succeed(cleaned, undefined)));
    },
  };
  const helper = {
    dbPath: "/app/site.sqlite",
    existed: true,
    scratchHost: root,
    scratchRoot: root,
    scratchTarget: "/scratch",
    user: "1000:1000",
    spec: { image: "sqlite", remove: true },
  };
  const file = Bun.file;
  const open = spyOn(Bun, "file").mockImplementation((path, options) => {
    if (typeof path === "number") return file(path, options);
    if (path instanceof URL) return file(path, options);
    if (typeof path !== "string") return file(path, options);
    const handle = file(path, options);
    if (dirname(path) !== root) return handle;
    const suffix = extname(path);
    const output = outputs.get(suffix);
    if (output === undefined) return handle;
    const exists = handle.exists.bind(handle);
    return Object.assign(handle, {
      async exists() {
        if (suffix === timedOutput) probeEntered.resolve();
        return (await output.promise) && exists();
      },
    });
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const restore = yield* Effect.gen(function* () {
        const mutation = yield* lockSqliteMutation({
          sqlite,
          target,
          helper,
          captureRecovery: scenario === "backup",
          holdThroughScope: true,
        });
        if (scenario === "backup") {
          if (mutation.backup === undefined) return yield* Effect.die("Missing verified backup.");
          expect(yield* mutation.backup.version).toBe("3.45.1");
        } else {
          yield* mutation.commit("restore-id", "/scratch/source.sqlite", () => {
            commits++;
          });
        }
        expect(yield* Deferred.isDone(cleaned)).toBe(false);
      }).pipe(Effect.scoped, Effect.forkChild);
      yield* Deferred.await(started);
      if (timedOutput !== undefined) {
        // Advance only while the tested marker is withheld, not while real I/O is in flight.
        yield* Effect.promise(() => probeEntered.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Deferred.succeed(resume, undefined);
      } else if (scenario === "interrupt" || scenario === "committed") {
        yield* Fiber.interrupt(restore);
      }
      const result = yield* Fiber.await(restore);
      switch (scenario) {
        case "backup":
        case "restore":
          yield* result;
          break;
        case "interrupt":
        case "committed":
          expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
          break;
        case "startup":
        case "exit":
        case "invalid":
          if (Exit.isSuccess(result)) return yield* Effect.die("Accepted an unacknowledged mutation.");
          expect(Option.getOrUndefined(Cause.findErrorOption(result.cause))).toBeInstanceOf(
            SqlRecoveryUnavailableError,
          );
          break;
      }
      expect(commits).toBe(scenario === "restore" || scenario === "committed" ? 1 : 0);
      expect(yield* Deferred.isDone(cleaned)).toBe(true);
    }).pipe(
      Effect.provide(TestClock.layer()),
      Effect.timeout("4 seconds"),
      Effect.ensuring(
        Effect.sync(() => {
          open.mockRestore();
          for (const output of outputs.values()) output.resolve(false);
        }),
      ),
    ),
  );
});
