import { Effect, Result } from "effect";
import { mapFailures } from "../command-result/failure.ts";
import { ProviderInternalError } from "../errors/index.ts";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  type VolumeCreationFact,
  appIdentityKey,
} from "../schema/index.ts";
import type { RuntimeProviderShape } from "../services/index.ts";
import {
  type ContractFailure,
  TEST_SERVICE_NAME,
  makeTestAppPlan,
  makeTestServicePlan,
  mapProviderFailure,
  requireContract,
} from "./_shared.ts";

export const runProviderVolumeCreationContract = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  serviceStartCount: () => number,
): Effect.fn.Return<void, ContractFailure> {
  const destination = PortablePath.make("/data");
  const providerId = ProviderId.make(provider.id);
  const makePlan = (): AppPlan => {
    const id = `volume-receipt-${crypto.randomUUID()}`;
    const root = AbsolutePath.make(`/tmp/${id}`);
    return {
      ...makeTestAppPlan(providerId),
      id: AppId.make(id),
      slug: id,
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
      services: {
        [TEST_SERVICE_NAME]: {
          ...makeTestServicePlan(providerId),
          mounts: [{ type: "volume", store: `${id}-data`, target: destination, readOnly: false }],
        },
      },
      stores: [
        { name: `${id}-data`, scope: "app", kind: "data" },
        { name: `${id}-cache`, scope: "app", kind: "cache" },
      ],
    };
  };
  const plan = makePlan();
  const store = plan.stores[0];
  if (store === undefined) return yield* requireContract(false, "receipt contract has a volume");
  const ref = { app: plan.id, store: store.name, scope: store.scope };
  const metadataOnly = { metadataOnly: true } as const;
  const beforeLookup = serviceStartCount();
  const absent = yield* provider
    .locateVolume(ref, metadataOnly)
    .pipe(mapFailures(mapProviderFailure("inspect an absent native volume without a witness")));
  yield* requireContract(
    absent.presence === "absent" && serviceStartCount() === beforeLookup,
    "metadata-only volume lookup proves absence without starting a container",
  );
  const facts: VolumeCreationFact[] = [];
  const startsBefore = serviceStartCount();
  let early = true;
  const result = yield* Effect.scoped(
    provider.apply(plan, {
      reconcile: false,
      // A real async boundary: a provider that does not await the callback starts services meanwhile.
      onVolumeCreated: (fact) =>
        Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).pipe(
          Effect.andThen(
            Effect.sync(() => {
              early = early && serviceStartCount() === startsBefore;
              facts.push(fact);
            }),
          ),
        ),
    }),
  ).pipe(mapFailures(mapProviderFailure("apply with volume receipts succeeds")));
  yield* requireContract(
    early && serviceStartCount() > startsBefore,
    "every creation receipt precedes service startup",
  );
  yield* requireContract(
    facts.length === plan.stores.length &&
      facts.every(
        (fact, index) =>
          fact.nativeName === plan.stores[index]?.name &&
          fact.ownerRoot === plan.root &&
          fact.generation.length > 0,
      ) &&
      JSON.stringify(facts) === JSON.stringify(result.createdVolumes),
    "apply reports each verified creation exactly once through callback and result",
  );
  const beforePresentLookup = serviceStartCount();
  const present = yield* provider
    .locateVolume(ref, metadataOnly)
    .pipe(mapFailures(mapProviderFailure("inspect a present native volume without a witness")));
  yield* requireContract(
    present.presence === "present" &&
      present.identity?.generation === facts[0]?.generation &&
      present.identity?.nativeName === store.name &&
      serviceStartCount() === beforePresentLookup,
    "metadata-only volume lookup proves creation identity without starting a container",
  );
  if (provider.observeBoundVolume !== undefined) {
    const target = { app: plan.id, service: TEST_SERVICE_NAME, plan };
    const running = yield* provider
      .inspect(target)
      .pipe(mapFailures(mapProviderFailure("inspect the volume's running container")));
    if (running.containerId === undefined) {
      return yield* requireContract(false, "volume observation fixture exposes its native container ID");
    }
    const mounted = yield* provider
      .observeBoundVolume(
        {
          ...target,
          expectedContainerId: running.containerId,
        },
        destination,
      )
      .pipe(mapFailures(mapProviderFailure("observe the expected native container's mount")));
    yield* requireContract(
      mounted.ref.store === facts[0]?.nativeName && mounted.identity?.generation === facts[0]?.generation,
      "bound mount observation matches the created volume's native identity",
    );
    const wrong = yield* Effect.result(
      provider.observeBoundVolume(
        {
          ...target,
          expectedContainerId: `${running.containerId}-replaced`,
        },
        destination,
      ),
    );
    yield* requireContract(
      Result.isFailure(wrong),
      "bound mount observation rejects a mismatched native container ID",
    );
  }
  let adoptedCallbacks = 0;
  yield* Effect.scoped(
    provider.apply(plan, {
      reconcile: false,
      onVolumeCreated: () =>
        Effect.sync(() => {
          adoptedCallbacks += 1;
        }),
    }),
  ).pipe(mapFailures(mapProviderFailure("reapply with existing volumes succeeds")));
  yield* requireContract(adoptedCallbacks === 0, "existing volumes never emit creation receipts");
  yield* Effect.scoped(
    provider.bringDown({ app: plan.id, plan }, { containers: "remove", volumes: true }),
  ).pipe(mapFailures(mapProviderFailure("receipt contract cleanup succeeds")));

  const failingPlan = makePlan();
  const failure = new ProviderInternalError({
    providerId: provider.id,
    operation: "record-volume-creation",
    message: "Receipt persistence failed.",
    remediation:
      "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
  });
  const startsBeforeFailure = serviceStartCount();
  let failedCallbacks = 0;
  const failed = yield* Effect.result(
    Effect.scoped(
      provider.apply(failingPlan, {
        reconcile: false,
        onVolumeCreated: () =>
          Effect.sync(() => {
            failedCallbacks += 1;
          }).pipe(Effect.andThen(Effect.fail(failure))),
      }),
    ),
  );
  yield* requireContract(
    Result.isFailure(failed) &&
      failed.failure === failure &&
      failedCallbacks === 1 &&
      serviceStartCount() === startsBeforeFailure,
    "receipt failure aborts apply before any service starts",
  );
  yield* Effect.scoped(
    provider.bringDown({ app: failingPlan.id, plan: failingPlan }, { containers: "remove", volumes: true }),
  ).pipe(mapFailures(mapProviderFailure("failed receipt contract cleanup succeeds")));
});
