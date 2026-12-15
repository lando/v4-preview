import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import {
  publishInPlace,
  templateBatchRequest,
  templateBatches,
  withTemplateMutation,
} from "../../../src/cli/templates/files.ts";

const [root, destination, stopAt] = process.argv.slice(2);
if (root === undefined || destination === undefined || (stopAt !== "prepared" && stopAt !== "after-mutation"))
  throw new Error("Expected fixture paths and an interruption checkpoint.");
const paths = makeLandoPaths({ userDataRoot: join(root, "data") });
const outputs = ["first.txt", "second.txt"].map((path) => ({
  path,
  action: "copy" as const,
  mode: 0o640,
  content: new TextEncoder().encode(path),
}));

await Effect.runPromise(
  Effect.gen(function* () {
    const access = yield* PrivateFileAccessService;
    yield* withTemplateMutation(
      destination,
      Effect.gen(function* () {
        const batches = yield* templateBatches((point, index) =>
          point === stopAt && (point === "prepared" || index === 0)
            ? Effect.sync(() => process.exit(73))
            : Effect.void,
        );
        yield* publishInPlace(templateBatchRequest(destination, outputs), false, batches);
      }),
    ).pipe(
      Effect.provideService(PathsService, paths),
      Effect.provideService(StateStore, makeStateStore({ privateFileAccess: access, roots: paths.roots })),
    );
  }).pipe(Effect.provide(PrivateFileAccessService.layer)),
);
throw new Error("The interruption checkpoint did not fire.");
