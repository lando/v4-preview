import { expect } from "bun:test";
import { type BatchRequest, makeManagedFileBatches } from "@lando/managed-file/batch";
import { Effect } from "effect";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

export const interruptBeforeBatchPublication = async (request: BatchRequest, dataRoot: string) => {
  const batches = makeManagedFileBatches({
    journalRoot: () => dataRoot,
    privateFileAccess: ownerOnlyFileAccess,
    checkpoint: (point) => (point === "committing" ? Effect.fail("interrupted") : Effect.void),
  });
  const result = await Effect.runPromise(batches.run(request).pipe(Effect.result));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ManagedFileTransactionError", reason: "checkpoint", phase: "commit" },
  });
  return batches;
};
