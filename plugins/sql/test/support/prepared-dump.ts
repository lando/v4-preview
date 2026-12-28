import { readFile } from "node:fs/promises";
import { stageVerifiedStream } from "@lando/data-mover/staged-stream";
import { AppId, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { prepareServiceDump } from "../../src/dump-file.ts";

type PrepareInput = Omit<Extract<Parameters<typeof prepareServiceDump>[1], { readonly file: string }>, "to">;

/** Prepares a server dump and reads back the one staged payload its delivery would send. */
export const readServiceDump = (stagingDir: string, input: PrepareInput) => {
  let staged = "";
  return prepareServiceDump(
    {
      prepareServiceTransfer: ({ body }) =>
        stageVerifiedStream({
          body,
          transferStagingDir: stagingDir,
          prefix: "service",
          privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
        }).pipe(
          Effect.map(({ path, verified }) => {
            staged = path;
            return {
              sizeBytes: verified.sizeBytes,
              digest: verified.sha256,
              deliver: Effect.die("preparation never delivers"),
            };
          }),
        ),
    },
    {
      ...input,
      to: {
        _tag: "serviceCmd",
        app: AppId.make("sql-app"),
        service: ServiceName.make("database"),
        command: ["load"],
      },
    },
  ).pipe(
    Effect.flatMap(({ transfer, adjustments }) =>
      Effect.promise(async () => ({
        digest: transfer.digest,
        adjustments,
        bytes: Uint8Array.from(await readFile(staged)),
      })),
    ),
    Effect.scoped,
  );
};
