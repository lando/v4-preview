import { Effect, Stream } from "effect";
import type { AppPlan } from "../schema/index.ts";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "../services/index.ts";
import { TEST_SERVICE_NAME, makeTestServicePlan, requireContract } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";
import { waitForProviderFixture } from "./provider-fixture-logs.ts";

/** Every console line the contract program writes starts with this. */
const FIXTURE_OUTPUT_PREFIX = "lando-contract-";

/**
 * A provider that declares `parkedServices` holds a parked service's container with Lando's
 * process, so the service's own program never writes its fixture output. Switching a service
 * between parked and normal replaces its container in both directions, applying the same parked
 * service again keeps it, and the app listing reports the same parked fact as the per-service
 * observation. Others are not asked.
 */
export const checkParkedServices = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  fixture: AppPlan,
) {
  if (provider.capabilities.parkedServices !== true) return;
  const service = makeTestServicePlan(fixture.provider);
  const ordinary: AppPlan = { ...fixture, stores: [], services: { [TEST_SERVICE_NAME]: service } };
  const parked: AppPlan = { ...ordinary, services: { [TEST_SERVICE_NAME]: { ...service, parked: true } } };
  const target = { app: fixture.id, service: TEST_SERVICE_NAME };
  const apply = (plan: AppPlan, step: string) =>
    Effect.scoped(provider.apply(plan, { reconcile: false })).pipe(providerContractStep(step));
  const observe = Effect.fnUntraced(function* (plan: AppPlan, label: string) {
    const inspected = yield* provider
      .inspect({ ...target, plan })
      .pipe(providerContractStep(`inspect the ${label} service`));
    const listed = (yield* provider
      .list({ app: fixture.id, kind: "user" })
      .pipe(providerContractStep(`list the app with a ${label} service`))).find(
      (entry: ServiceRuntimeInfo) => entry.service === TEST_SERVICE_NAME,
    );
    yield* requireContract(
      listed !== undefined && listed.parked === inspected.parked,
      `the app listing reports the ${label} service's parked fact as inspect does`,
      { inspected: inspected.parked, listed: listed?.parked },
    );
    return inspected;
  });
  const requireParked = (observed: ServiceRuntimeInfo, assertion: string) =>
    requireContract(observed.status === "running" && observed.parked === true, assertion, observed);
  const requireOrdinary = (observed: ServiceRuntimeInfo, assertion: string) =>
    requireContract(observed.status === "running" && observed.parked === undefined, assertion, observed);
  const requireReplaced = (before: ServiceRuntimeInfo, after: ServiceRuntimeInfo, assertion: string) =>
    requireContract(before.containerId !== undefined && after.containerId !== before.containerId, assertion, {
      before: before.containerId,
      after: after.containerId,
    });

  yield* provider
    .bringDown({ app: fixture.id }, { containers: "remove", volumes: false })
    .pipe(providerContractStep("bringDown remove before the parked fixture"));
  yield* apply(parked, "apply succeeds for a parked service");
  const held = yield* observe(parked, "parked");
  yield* requireParked(held, "a parked service is observed running and parked");
  yield* apply(parked, "apply succeeds again for the same parked service");
  const kept = yield* observe(parked, "re-applied parked");
  yield* requireParked(kept, "a re-applied parked service is still observed parked");
  yield* requireContract(
    kept.containerId === held.containerId,
    "applying the same parked service again keeps its container",
    { before: held.containerId, after: kept.containerId },
  );
  // The fixture program writes its first log piece at once. A mistakenly started one has had the
  // re-apply and two observations to write it; the short pause covers a provider that answers those
  // without engine round trips.
  yield* Effect.sleep("200 millis");
  const lines = yield* provider
    .logs({ ...target, plan: parked }, { follow: false })
    .pipe(Stream.runCollect, providerContractStep("read the parked service's logs"));
  yield* requireContract(
    !Array.from(lines).some((chunk) => chunk.line.startsWith(FIXTURE_OUTPUT_PREFIX)),
    "a parked service does not run its own program",
    Array.from(lines).map((chunk) => chunk.line.slice(0, 120)),
  );

  yield* apply(ordinary, "apply succeeds for the same service without parking");
  const resumed = yield* observe(ordinary, "unparked");
  yield* requireOrdinary(resumed, "an unparked service is observed running and not parked");
  yield* requireReplaced(held, resumed, "unparking a service replaces its container");
  yield* waitForProviderFixture(provider, { ...target, plan: ordinary });

  yield* apply(parked, "apply succeeds when parking a running service");
  const reparked = yield* observe(parked, "re-parked");
  yield* requireParked(reparked, "parking a running service observes it parked");
  yield* requireReplaced(resumed, reparked, "parking a running service replaces its container");
  yield* provider
    .bringDown({ app: fixture.id }, { containers: "remove", volumes: false })
    .pipe(providerContractStep("bringDown remove after the parked fixture"));
});
