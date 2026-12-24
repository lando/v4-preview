import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Exit, Fiber, Scope } from "effect";
import { managedStateDirForRoot } from "../src/publish.ts";
import { failure, fixture, scoped } from "./batch-fixture.ts";

const request = (appRoot: string) => ({
  appRoot,
  operations: [{ kind: "create" as const, path: "file", content: "data" }],
});

test("retire removes an app root's recovery state and leaves nothing behind", async () => {
  const { appRoot, dataRoot, batches } = await fixture();
  await scoped(batches.run(request(appRoot)));
  expect(existsSync(managedStateDirForRoot(appRoot, dataRoot))).toBe(true);

  expect(await scoped(batches.retire(appRoot))).toBe(true);

  expect(await readdir(join(dataRoot, "managed-files"))).toEqual([]);
  expect(await scoped(batches.retire(appRoot))).toBe(false);
});

test("retire creates nothing for an app root without recovery state", async () => {
  const { appRoot, dataRoot, batches } = await fixture();
  expect(await scoped(batches.retire(appRoot))).toBe(false);
  expect(await readdir(dataRoot)).toEqual([]);
});

test("retire refuses a journal written by a newer Lando and leaves it in place", async () => {
  const { appRoot, dataRoot, batches } = await fixture();
  await scoped(batches.run(request(appRoot)));
  const journal = join(managedStateDirForRoot(appRoot, dataRoot), "transaction.json");
  const newer = JSON.stringify({ version: 99, data: { future: true } });
  await writeFile(journal, newer, { mode: 0o600 });

  expect(await failure(batches.retire(appRoot))).toMatchObject({
    reason: "journal",
    path: journal,
    remediation: expect.stringContaining("newer Lando"),
  });
  expect(await readFile(journal, "utf8")).toBe(newer);
});

test("retire waits for a batch that holds the app root", async () => {
  const { appRoot, dataRoot, batches } = await fixture();
  const dir = managedStateDirForRoot(appRoot, dataRoot);
  await Effect.runPromise(
    Effect.gen(function* () {
      const holder = yield* Scope.make();
      yield* batches.prepare(request(appRoot)).pipe(Effect.provideService(Scope.Scope, holder));
      const retiring = yield* Effect.scoped(batches.retire(appRoot)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.sleep(100);
      expect(existsSync(join(dir, "transaction.json"))).toBe(true);
      yield* Scope.close(holder, Exit.void);
      expect(yield* Fiber.join(retiring)).toBe(true);
    }),
  );
  expect(existsSync(dir)).toBe(false);
});
