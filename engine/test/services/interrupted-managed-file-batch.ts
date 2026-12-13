import { expect, onTestFinished } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { Effect } from "effect";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

export const batchFile = "batch-input.txt";
export const beforeBatch = "before\n";
export const afterBatch = "after\n";
export const divergentBatch = "external edit\n";

export const interruptManagedFileBatch = async (options: {
  readonly appRoot: string;
  readonly dataRoot: string;
  readonly diverge?: boolean;
}) => {
  const { appRoot, dataRoot, diverge } = options;
  const path = join(appRoot, batchFile);
  await writeFile(path, beforeBatch, { flag: "wx" });
  onTestFinished(() => rm(path, { force: true }));
  const batches = makeManagedFileBatches({
    journalRoot: () => dataRoot,
    privateFileAccess: ownerOnlyFileAccess,
    checkpoint: (point) => (point === "committing" ? Effect.fail("interrupted") : Effect.void),
  });
  const interrupted = await Effect.runPromise(
    batches
      .run({ appRoot, operations: [{ kind: "write", path: batchFile, content: afterBatch }] })
      .pipe(Effect.result),
  );
  expect(interrupted).toMatchObject({ _tag: "Failure", failure: { reason: "checkpoint", phase: "commit" } });
  const journal = await Effect.runPromise(batches.readJournal(appRoot));
  expect(journal).toMatchObject({ state: "committing" });
  for (const entry of journal?.entries ?? []) {
    if (entry.before.present && entry.before.backup !== undefined) {
      const backup = join(appRoot, entry.before.backup);
      onTestFinished(() => rm(backup, { force: true }));
    }
  }
  if (diverge === true) await writeFile(path, divergentBatch);
  return { path, pending: () => Effect.runPromise(batches.pending(appRoot)) };
};
