import { ROLE_LABEL } from "@lando/container-runtime/labels";
import { type AdoptionReceipt, ownsServiceContainer } from "@lando/container-runtime/native-ownership";
import { type EventError, ProviderUnavailableError } from "@lando/sdk/errors";
import { MessageInfoEvent, PostServiceStopEvent, PreServiceStopEvent } from "@lando/sdk/events";
import { type AppPlanBase, type AppRef, planAppIdentity } from "@lando/sdk/schema";
import type {
  EventService,
  ProviderError,
  RuntimeProviderShape,
  ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { DateTime, Effect, Exit } from "effect";
import { mountedStoreNames } from "./mounted-stores.ts";

/** The one human notice for services the Landofile no longer defines. */
export const removalNotice = (
  services: ReadonlyArray<string>,
  ...purpose:
    | ["prune"]
    | ["start", { readonly applied: AppPlanBase | undefined; readonly desired: AppPlanBase }]
): string => {
  const names = services.join(", ");
  const one = services.length === 1;
  const notice = `${names} ${one ? "is" : "are"} no longer defined in the Landofile, so Lando removed ${one ? "its container" : "their containers"}.`;
  if (purpose[0] === "prune") return notice;
  const { applied, desired } = purpose[1];
  if (applied === undefined) return notice;
  const removed = new Set(services);
  const mounted = mountedStoreNames(
    Object.fromEntries(Object.entries(applied.services).filter(([name]) => removed.has(name))),
  );
  const declared = new Set(desired.stores.map((store) => store.name));
  const inUse: string[] = [];
  const unused: string[] = [];
  const global: string[] = [];
  for (const store of applied.stores) {
    if (store.kind !== "data" || !mounted.has(store.name)) continue;
    if (declared.has(store.name)) inUse.push(store.name);
    else if (store.scope === "global") global.push(store.name);
    else unused.push(store.name);
  }
  const parts = [notice];
  if (unused.length > 0)
    parts.push(
      `Named data volumes kept: ${unused.sort().join(", ")}. Run lando storage:prune to remove them once nothing mounts them.`,
    );
  if (inUse.length > 0) parts.push(`Named data volumes kept and in use: ${inUse.sort().join(", ")}.`);
  if (global.length > 0) parts.push(`Global data volumes kept: ${global.sort().join(", ")}.`);
  return parts.join(" ");
};

/** Both convergence and prune address an already ownership-verified observation by native ID. */
export const removeObservedService = Effect.fnUntraced(function* (
  provider: Pick<RuntimeProviderShape, "bringDownObserved">,
  observation: ServiceRuntimeInfo,
  context: {
    readonly app: AppRef;
    readonly events: EventService["Service"];
    readonly providerId: AppPlanBase["provider"];
    readonly onRemoved: () => void;
  },
) {
  const lifecycle = { appRef: context.app, serviceName: observation.service, providerId: context.providerId };
  yield* context.events.publish(
    PreServiceStopEvent.make({
      ...lifecycle,
      eventName: "pre-service-stop",
      timestamp: DateTime.nowUnsafe(),
    }),
  );
  const result = yield* provider.bringDownObserved(observation, "remove");
  if (result.action === "removed") context.onRemoved();
  yield* context.events.publish(
    PostServiceStopEvent.make({
      ...lifecycle,
      eventName: "post-service-stop",
      timestamp: DateTime.nowUnsafe(),
    }),
  );
  return result;
});

/** The deduplicated, sorted union of every removed-service list an operation collected. */
export const mergeRemovedServices = (
  ...groups: ReadonlyArray<ReadonlyArray<string> | undefined>
): ReadonlyArray<string> => [...new Set(groups.flatMap((group) => group ?? []))].sort();

const ownershipRefusal = (plan: AppPlanBase, observation: ServiceRuntimeInfo) => {
  const container = observation.containerId ?? String(observation.service);
  return new ProviderUnavailableError({
    providerId: String(plan.provider),
    operation: "start",
    message: `Start found container ${container} for service ${observation.service}, which ${plan.name} no longer defines, but its labels do not prove it belongs to this app at ${planAppIdentity(plan).appRoot}.`,
    remediation: `Inspect container ${container} with your container runtime and remove it if it is a leftover, then retry \`lando start\`.`,
  });
};

/**
 * The containers of services the plan no longer names, or a refusal when the labels of one do not
 * prove that it belongs to this app. Only reads.
 */
export const removedServiceContainers = Effect.fnUntraced(function* <E, R>(
  plan: AppPlanBase,
  observations: ReadonlyArray<ServiceRuntimeInfo>,
  adoptionReceipts: Effect.Effect<readonly AdoptionReceipt[], E, R>,
) {
  const desired = new Set(Object.values(plan.services).map((service) => String(service.name)));
  const appRoot = planAppIdentity(plan).appRoot;
  const candidates = observations
    .filter(
      (observation) =>
        // A service still in the applied record whose container is already gone has nothing to
        // remove; the complete apply drops it from the record.
        observation.containerId !== undefined &&
        observation.app === plan.id &&
        observation.appRoot === appRoot &&
        !desired.has(String(observation.service)) &&
        observation.labels?.[ROLE_LABEL] === undefined,
    )
    .sort((left, right) => String(left.service).localeCompare(String(right.service)));
  if (candidates.length === 0) return candidates;
  const receipts = plan.identity?.dataRoot === undefined ? [] : yield* adoptionReceipts;
  const foreign = candidates.find((observation) => !ownsServiceContainer(plan, observation, receipts));
  if (foreign !== undefined) return yield* Effect.fail(ownershipRefusal(plan, foreign));
  return candidates;
});

/**
 * Removes service containers this app owns that its desired plan no longer names.
 *
 * Runs only for whole-app starts. The caller passes the app's pre-apply observations, so start
 * pays one list round trip for convergence and its own before/after comparison. Every candidate
 * is ownership-prevalidated before anything is removed, so a contradictory container fails
 * closed with nothing changed. Completed removals stay committed even when a later removal or
 * the apply fails; a retry rediscovers the rest from labels.
 */
export const convergeRemovedServices = Effect.fn("AppOperation.convergeRemovedServices")(function* <
  AdmissionE,
  AdmissionR,
  ReceiptError,
>(
  plan: AppPlanBase,
  provider: Pick<RuntimeProviderShape, "bringDownObserved">,
  execution: {
    readonly applied: AppPlanBase | undefined;
    readonly app: AppRef;
    readonly events: EventService["Service"];
    readonly observations: ReadonlyArray<ServiceRuntimeInfo>;
    readonly receipts: Effect.Effect<readonly AdoptionReceipt[], ReceiptError>;
    readonly verifyAdmission: Effect.Effect<void, AdmissionE, AdmissionR>;
  },
): Effect.fn.Return<
  ReadonlyArray<string>,
  ProviderError | EventError | AdmissionE | ReceiptError,
  AdmissionR | EventService
> {
  const candidates = yield* removedServiceContainers(plan, execution.observations, execution.receipts);
  if (candidates.length === 0) return [];

  yield* execution.verifyAdmission;

  const removed: string[] = [];
  const outcome = yield* Effect.forEach(
    candidates,
    (observation) =>
      removeObservedService(provider, observation, {
        app: execution.app,
        events: execution.events,
        providerId: plan.provider,
        onRemoved: () => removed.push(String(observation.service)),
      }),
    { discard: true },
  ).pipe(Effect.exit);

  // Removals are committed as they happen, so announce them even when a later one fails.
  if (removed.length > 0)
    yield* execution.events.publish(
      MessageInfoEvent.make({
        body: removalNotice(removed, "start", { applied: execution.applied, desired: plan }),
        timestamp: DateTime.nowUnsafe(),
      }),
    );
  if (Exit.isFailure(outcome)) return yield* Effect.failCause(outcome.cause);
  return removed;
});
