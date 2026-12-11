import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { FileIoError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Result, Stream } from "effect";
import { resolveDumpStdio } from "../src/command-input.ts";
import { bindDbCommandPaths } from "../src/command-paths.ts";
import type { DbCommandInput } from "../src/command-types.ts";
import type { SqlServerTarget } from "../src/target.ts";

const target: SqlServerTarget = { kind: "server", name: "database", family: "mysql", type: "mysql:8.0" };
const cwd = AbsolutePath.make(resolve("invocation-directory"));
const fixture = () => {
  const calls: string[] = [];
  const deps = {
    hostEnvironment: {},
    invocationDirectory: Effect.sync(() => {
      calls.push("cwd");
      return cwd;
    }),
    canonicalizeSourcePath: (path: string) =>
      Effect.sync(() => {
        calls.push(path);
        return AbsolutePath.make(path);
      }),
  };
  const bind = (input: DbCommandInput) =>
    Effect.gen(function* () {
      return yield* bindDbCommandPaths(deps, input, target, yield* resolveDumpStdio(input));
    });
  return { calls, deps, bind };
};

test.each([
  ["export", undefined, "database.sql.gz"],
  ["export", "backup.sql.zst", "backup.sql.zst"],
  ["import", "backup.sql", "backup.sql"],
  ["seed", "backup.sql", "backup.sql"],
] as const)("binds %s %s to the invocation directory once", async (action, file, expected) => {
  const { bind, calls } = fixture();
  const bound = await Effect.runPromise(bind({ action, yes: true, ...(file === undefined ? {} : { file }) }));
  expect(bound.dump?.path).toBe(join(cwd, expected));
  expect(calls).toEqual(["cwd"]);
});

test("absolute, stream, and path-independent commands do not touch the invocation directory", async () => {
  const { bind, calls } = fixture();
  const file = join(cwd, "backup.sql");
  expect((await Effect.runPromise(bind({ action: "export", yes: true, file }))).dump?.path).toBe(file);
  const stream = await Effect.runPromise(
    bind({ action: "import", yes: true, file: "-", stdio: { stdin: Stream.empty } }),
  );
  expect(stream.dump?.path).toBe("-");
  expect(stream.dump?.stdio?._tag).toBe("stdin");
  expect((await Effect.runPromise(bind({ action: "snapshots", yes: true }))).dump).toBeUndefined();
  expect(calls).toEqual([]);
});

test("relative snapshot and seed source paths bind once before lookup", async () => {
  for (const action of ["snapshots", "prune", "seed"] as const) {
    const { bind, calls } = fixture();
    const bound = await Effect.runPromise(bind({ action, yes: true, fromPath: "..backups" }));
    expect(bound.sourceRoot).toBe(AbsolutePath.make(join(cwd, "..backups")));
    expect(calls).toEqual(["cwd", join(cwd, "..backups")]);
  }
});

test("an invalid invocation directory is a tagged refusal, never an app-root fallback", async () => {
  const { deps } = fixture();
  const failure = new FileIoError({
    message: "No working directory",
    path: cwd,
    remediation: "Choose an existing directory.",
  });
  const result = await Effect.runPromise(
    Effect.result(
      bindDbCommandPaths(
        { ...deps, invocationDirectory: Effect.fail(failure) },
        { action: "export", yes: true },
        target,
        undefined,
      ),
    ),
  );
  expect(Result.isFailure(result) && result.failure).toBe(failure);
});

test("conflicting snapshot selectors fail before resolving paths", async () => {
  const { bind, calls } = fixture();
  const result = await Effect.runPromise(
    Effect.result(bind({ action: "snapshots", yes: true, fromApp: "shop", fromPath: "missing" })),
  );
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  expect(calls).toEqual([]);
});
