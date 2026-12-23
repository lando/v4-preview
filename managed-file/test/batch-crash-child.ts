import { basename } from "node:path";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Schema } from "effect";
import { BatchRequest, makeManagedFileBatches } from "../src/batch.ts";

const [dataRoot, point, encoded] = process.argv.slice(2);
if (dataRoot === undefined || point === undefined || encoded === undefined) {
  throw new Error("Expected a data root, crash checkpoint, and batch request");
}
const request = Schema.decodeUnknownSync(Schema.fromJsonString(BatchRequest))(encoded);

await Effect.runPromise(
  Effect.gen(function* () {
    const access = yield* PrivateFileAccessService;
    const batches = makeManagedFileBatches({
      journalRoot: () => dataRoot,
      privateFileAccess: {
        enforce: async (path) => {
          await access.enforce(path);
          if (point === "during-backup" && basename(path).startsWith(".lando-bak-tmp.")) process.exit(137);
        },
        verify: (path) => access.verify(path),
      },
      checkpoint: (name, index) =>
        Effect.sync(() => {
          if (name === point && (name === "committing" || index === 0)) process.exit(137);
        }),
    });
    yield* batches.run(request);
  }).pipe(Effect.provide(PrivateFileAccessService.layer), Effect.scoped),
);
throw new Error("Batch completed without reaching the crash checkpoint");
