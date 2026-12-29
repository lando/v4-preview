import { publishCheckpoint } from "@lando/data-mover/checkpoints";
import { listAppCheckpoints } from "@lando/engine/operations/app-checkpoint";
import { AbsolutePath, ServiceName, planAppIdentity, planDataId } from "@lando/sdk/schema";
import { DataMover, RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { atApp, type storageTestApp } from "../../_support/storage-reset-cli.ts";

export const checkpointId = "ed645274-0ca8-44cb-b49d-453acdefcb71";
export const checkpointLabel = "confirmation-fixture";

export const prepareRecoveryRefusals = async (source: Effect.Success<typeof storageTestApp>) => {
  const checkpoint = await Effect.runPromise(
    Effect.scoped(
      atApp(
        source,
        Effect.gen(function* () {
          const registry = yield* RuntimeProviderRegistry;
          const plan = yield* registry.resolveAppliedPlan(AbsolutePath.make(source.root), undefined, "exact");
          const service = ServiceName.make("files");
          const mount = plan?.services[service]?.mounts.find((candidate) => candidate.type === "volume");
          if (plan === undefined || mount === undefined) return yield* Effect.die("Missing fixture volume");
          const owner = planAppIdentity(plan);
          const dataName = planDataId(plan);
          const reference = { app: dataName, store: mount.store };
          const provider = yield* registry.select(plan);
          const mover = yield* DataMover;
          // The modeled provider writes no live data; set up a real catalog pin without testing capture here.
          const handle = yield* mover
            .snapshot(reference)
            .pipe(Effect.provideService(RuntimeProvider, provider));
          const fixture = {
            id: checkpointId,
            owner,
            dataName,
            recoveryReason: "manual",
            label: checkpointLabel,
            createdAt: yield* DateTime.now,
            members: [{ service, store: mount.store, handle }],
          } as const;
          yield* publishCheckpoint(fixture);
          return fixture;
        }),
      ),
    ),
  );
  const checkpointState = () =>
    Effect.runPromise(
      Effect.scoped(
        atApp(
          source,
          Effect.all({
            checkpoints: listAppCheckpoints(),
            snapshots: DataMover.use((mover) => mover.listSnapshots({ ownerKey: checkpoint.owner.ownerKey })),
          }),
        ),
      ),
    );

  return { checkpointState };
};
