import { DataTransferError, SnapshotNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppIdentity,
  type DataEndpoint,
  type DataTransferSpec,
  planAppIdentity,
} from "@lando/sdk/schema";
import { DataMover, type DataMoverShape } from "@lando/sdk/services";
import { collectVerifiedStream, mapVerifiedStreamFailures } from "@lando/sdk/verified-stream";
import { Effect, Stream } from "effect";
import { singleDelivery } from "./single-delivery.ts";

export interface TestDataMoverHandle {
  readonly service: DataMoverShape;
  readonly transfers: () => Effect.Effect<ReadonlyArray<DataTransferSpec>>;
  readonly streams: () => Effect.Effect<ReadonlyArray<DataTransferSpec>>;
  readonly reads: () => Effect.Effect<ReadonlyArray<DataEndpoint>>;
}

export const makeTestDataMover = (
  owner: AppIdentity = planAppIdentity({ root: AbsolutePath.make("/test") }),
): TestDataMoverHandle => {
  const transfers: DataTransferSpec[] = [];
  const streams: DataTransferSpec[] = [];
  const reads: DataEndpoint[] = [];

  const service = DataMover.of({
    transfer: (spec) =>
      Effect.sync(() => {
        transfers.push(spec);
        return { accelerated: false, sizeBytes: 0 };
      }),
    prepareServiceTransfer: ({ body, ...spec }) =>
      collectVerifiedStream({ body }).pipe(
        mapVerifiedStreamFailures(
          (error) =>
            new DataTransferError({
              message: error.message,
              operation: "stage",
              cause: error,
              remediation: error.remediation,
            }),
        ),
        Effect.flatMap(({ sizeBytes, sha256 }) =>
          singleDelivery(
            Effect.sync(() => {
              transfers.push(spec);
              return { accelerated: true, sizeBytes, digest: sha256 };
            }),
          ).pipe(Effect.map((deliver) => ({ sizeBytes, digest: sha256, deliver }))),
        ),
      ),
    transferWithProgress: (spec) =>
      Stream.suspend(() => {
        streams.push(spec);
        return Stream.make(
          { phase: "started" as const, transferredBytes: 0 },
          { phase: "completed" as const, transferredBytes: 0 },
        );
      }),
    read: (from) =>
      Stream.suspend(() => {
        reads.push(from);
        return Stream.empty;
      }),
    snapshot: (store) => Effect.succeed({ id: `test-${store.store}`, store, ownerKey: owner.ownerKey }),
    restore: () => Effect.void,
    upgradeVolume: () => Effect.void,
    listSnapshots: () => Effect.succeed([]),
    resolveSnapshot: (reference, _scope) =>
      Effect.fail(
        new SnapshotNotFoundError({
          message: `Snapshot ${reference} was not found.`,
          snapshotId: reference,
          remediation: "List snapshots in this scope and retry with an existing id or label.",
        }),
      ),
    findOrphanedSnapshots: Effect.succeed([]),
    removeOrphanedSnapshot: () => Effect.void,
    removeSnapshot: (_handle) => Effect.void,
    pruneSnapshots: () => Effect.succeed([]),
  });

  return {
    service,
    transfers: () => Effect.succeed([...transfers]),
    streams: () => Effect.succeed([...streams]),
    reads: () => Effect.succeed([...reads]),
  };
};

export const TestDataMover: TestDataMoverHandle = makeTestDataMover();
