import { expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { previewAppStorageReset, resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { fixture, resetDb } from "./storage-reset-app-support.ts";

test("a reviewed reset cannot use the default plan after the selected file disappears", async () => {
  const f = fixture();
  await f.seed();
  const before = await f.resources();
  const target = { ...f.target, source: { kind: "file", name: "selected.yml" } as const };
  const file = join(f.target.root, target.source.name);
  await writeFile(file, "name: test-start\nservices: {}\n");
  const reviewed = await Effect.runPromise(
    previewAppStorageReset(resetDb, target).pipe(Effect.provide(f.layer)),
  ).finally(() => rm(file));
  const failure = await Effect.runPromise(
    Effect.flip(resetAppStorage(resetDb, target, undefined, { reviewed }).pipe(Effect.provide(f.layer))),
  );
  expect(failure._tag).toMatch(/Landofile|AppResolve/);
  expect(await f.resources()).toEqual(before);
});
