import type { DataVersionRead } from "@lando/container-runtime/data-version-records";
import { readOfflineVersion } from "@lando/container-runtime/data-version-records";
import { volumeUsers } from "@lando/container-runtime/ephemeral-data-helpers";
import {
  finishInterruptedPublication,
  interruptedPublicationRefusalText,
  publicationAction,
  publicationCleanupFailure,
} from "@lando/container-runtime/interrupted-publication";
import type { QuietVolumeHolder } from "@lando/container-runtime/quiet-volume";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  type AppPlanBase,
  type ServiceName,
  type VolumeRef,
  clonedServiceParent,
  planDataId,
} from "@lando/sdk/schema";
import { EventService, type StateStoreShape } from "@lando/sdk/services";
import { type VolumePublicationRecord, readVolumePublication } from "@lando/state-store/volume-publication";
import { Context, DateTime, Effect, Option, Result } from "effect";
import { bringDownSelectedServices } from "../operations/bring-down-services.ts";
import { ownedContainers } from "../operations/owned-containers.ts";
import { markStartMutation } from "../operations/start-incomplete-notice.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { buildAppKind } from "../services/build-app-kind.ts";
import { activeLocatedVolumes } from "./volume-coordination.ts";

/**
 * The command that brings back what this operation stopped. Set from its stop until its create, so
 * an obstacle found in between says what is down and how to start it.
 */
export const StartAfterStop = Context.Reference<string | undefined>("@lando/engine/StartAfterStop", {
  defaultValue: () => undefined,
});

/** Services of this app that the operation applies or removes, so it may stop them first. */
export type ReturningServices = "all" | ReadonlySet<ServiceName>;

interface RestoreScope {
  readonly provider: PreparedRuntimeProvider;
  readonly stateStore: StateStoreShape;
  /** The desired plan first, then any other plan of this app whose containers may still exist. */
  readonly plans: readonly [AppPlanBase, ...AppPlanBase[]];
  readonly returning: ReturningServices;
  readonly signal?: AbortSignal | undefined;
}

interface InterruptedRestore {
  readonly plan: AppPlanBase;
  readonly ref: VolumeRef;
  readonly coordinationKey: string;
  /** Absent when only the volume shows the interruption. */
  readonly record: VolumePublicationRecord | undefined;
}

/** The service whose data this is, or the volume when no single service stands for it. */
const subjectOf = (plans: readonly AppPlanBase[], store: string): string => {
  const mounting = plans
    .flatMap((plan) => Object.values(plan.services))
    .filter(
      (service) =>
        clonedServiceParent(service) === undefined &&
        service.mounts.some((mount) => mount.type === "volume" && mount.store === store),
    );
  const database = mounting.find(({ connection }) => connection !== undefined);
  if (database !== undefined) return database.name;
  const [only, ...others] = new Set(mounting.map(({ name }) => name));
  return only === undefined || others.length > 0 ? `volume ${store}` : only;
};

const START_WHOLE_APP = {
  user: "run `lando start`",
  global: "run `lando global:start`",
  scratch: "start the scratch app again",
} as const;

type OwnHolder = QuietVolumeHolder & { readonly service: ServiceName };
const isOwn = (holder: QuietVolumeHolder): holder is OwnHolder => holder.service !== undefined;

const say = Effect.fnUntraced(function* (body: string) {
  const events = yield* Effect.serviceOption(EventService);
  if (Option.isSome(events))
    yield* events.value
      .publish(MessageInfoEvent.make({ body, timestamp: yield* DateTime.now }))
      .pipe(Effect.ignore);
});

/** Stops exactly the observed containers of this app that have the volume open. */
const stopOwnHolders = Effect.fnUntraced(function* (
  { provider, plans, signal }: RestoreScope,
  holders: readonly OwnHolder[],
) {
  const events = yield* Effect.serviceOption(EventService);
  const ids = new Set(holders.map(({ id }) => id));
  const seen = new Set<string>();
  const planOrder = [
    ...new Set(plans.flatMap(({ services }) => Object.values(services).map(({ name }) => name))),
  ];
  yield* markStartMutation(plans[0]);
  for (const plan of plans) {
    if (seen.has(plan.id)) continue;
    seen.add(plan.id);
    const observed = yield* provider.list({ app: plan.id, includeUnplanned: true, includeScratch: true });
    const rows = ownedContainers(plan, observed).filter(({ containerId }) => ids.has(containerId));
    const running = new Set(rows.map(({ service }) => service));
    yield* bringDownSelectedServices({
      app: { kind: buildAppKind(plan), id: plan.id, root: plan.root },
      services: planOrder.filter((name) => running.has(name)),
      rows,
      disposition: "stop",
      providerId: plan.provider,
      provider,
      events: Option.getOrElse(events, () => ({ publish: () => Effect.void })),
      signal,
    });
  }
});

interface SettleScope extends RestoreScope {
  readonly leaveToRelaunch?: boolean | undefined;
  /** How to bring back what is already stopped. Settling a volume sets it, so later ones report it. */
  startAgain: string | undefined;
}

const commandAfterStop = StartAfterStop.pipe(
  Effect.map((command) => (command === undefined ? undefined : `run \`${command}\``)),
);

/**
 * Finishes or discards one restore that was cut short, first stopping the app's own services that
 * have the volume open. Succeeds only once the volume is settled, because a server must not open
 * half-replaced data. Refuses before stopping anything it cannot bring back.
 */
const settleInterruptedRestore = Effect.fnUntraced(function* (
  scope: SettleScope,
  { plan, ref, coordinationKey, record }: InterruptedRestore,
): Effect.fn.Return<void, VolumeOperationError> {
  const { provider, stateStore, plans, returning } = scope;
  const action = publicationAction(record?.operation);
  const subject = subjectOf(plans, ref.store);
  const unfinished = (why: {
    readonly reason: string;
    readonly remediation: string;
    readonly inUseBy?: readonly string[];
    readonly cause?: unknown;
  }) =>
    new VolumeOperationError({
      providerId: provider.id,
      operation: "finishInterruptedRestore",
      store: ref.store,
      message: `An earlier ${action} of volume ${ref.store} was cut short, and Lando could not finish it: ${why.reason}.${scope.startAgain === undefined ? "" : " The services this command stopped are still stopped."}`,
      remediation: why.remediation,
      ...(why.inUseBy === undefined ? {} : { inUseBy: why.inUseBy }),
      ...(why.cause === undefined ? {} : { cause: why.cause }),
    });
  const finish = finishInterruptedPublication({
    stateStore,
    provider,
    plan,
    ownPlans: plans,
    ref,
    coordinationKey,
    force: record === undefined,
  }).pipe(mapFailures((cause, role) => unfinished(publicationCleanupFailure(cause, role, scope.startAgain))));
  let result = yield* finish;
  if (result.kind === "refused" && result.reason === "held" && result.holders.every(isOwn)) {
    const holders = result.holders.filter(isOwn);
    const names = [...new Set(holders.map(({ service }) => service))];
    const listed = volumeUsers(holders.map(({ id, service }) => ({ id, name: service }))).names;
    const startWholeApp = scope.startAgain ?? START_WHOLE_APP[buildAppKind(plan)];
    const outside = returning === "all" ? [] : names.filter((name) => !returning.has(name));
    if (outside.length > 0) {
      const users = volumeUsers(outside.map((name) => ({ id: name, name })));
      return yield* unfinished({
        reason: `${users.using} and ${outside.length === 1 ? "isn't" : "aren't"} part of this command`,
        remediation: `To stop ${users.names}, finish the ${action}, and start everything again, ${startWholeApp}.`,
        inUseBy: outside,
      });
    }
    if (scope.leaveToRelaunch === true) return;
    scope.startAgain = startWholeApp;
    yield* stopOwnHolders(scope, holders).pipe(
      mapFailures((cause) =>
        unfinished({
          reason: `${listed} could not be stopped`,
          remediation: `${causeRemediation(cause) ?? "Run `lando doctor` to check the container runtime."} Then ${startWholeApp}.`,
          cause,
        }),
      ),
    );
    yield* say(`Stopped ${listed} to finish an interrupted ${action}.`);
    result = yield* finish;
  }
  switch (result.kind) {
    case "none":
    case "retired":
      return;
    case "reconciled":
      if (result.outcome === "nothing-to-do") return;
      yield* markStartMutation(plans[0]);
      yield* say(
        result.outcome === "finished-swap"
          ? `Finished an interrupted ${action} of ${subject}.`
          : `Discarded an interrupted ${action} of ${subject}; its previous data is unchanged.`,
      );
      return;
    case "refused": {
      // Name only what the user has to stop; Lando stops the app's own services itself.
      const foreign = result.reason === "held" ? result.holders.filter((holder) => !isOwn(holder)) : [];
      const refusal =
        result.reason === "held" && foreign.length > 0 ? { ...result, holders: foreign } : result;
      return yield* unfinished({
        ...interruptedPublicationRefusalText(refusal, scope.startAgain),
        ...(refusal.reason === "held" ? { inUseBy: refusal.holders.map(({ name }) => name) } : {}),
        ...("cause" in refusal && refusal.cause !== undefined ? { cause: refusal.cause } : {}),
      });
    }
    default:
      return result satisfies never;
  }
});

/**
 * Settles every interrupted restore on the volumes this coordination holds, before anything opens
 * them. Without a saved record a volume costs one local file check and no engine call.
 */
export const finishInterruptedRestores = Effect.fn("Lifecycle.finishInterruptedRestores")(function* (
  scope: RestoreScope & {
    /** Stores about to be deleted; removing the volume settles them. */
    readonly discarded?: ReadonlySet<string> | undefined;
    /**
     * The caller stops its services itself and applies afterwards, which settles what they block.
     * Set it only when nothing opens or reads the volumes before that stop.
     */
    readonly leaveToRelaunch?: boolean | undefined;
  },
) {
  const settling: SettleScope = { ...scope, startAgain: yield* commandAfterStop };
  for (const { ref, locator } of yield* activeLocatedVolumes) {
    const plan = scope.plans.find(
      (candidate) =>
        planDataId(candidate) === ref.app &&
        candidate.stores.some((store) => store.name === ref.store && store.scope === ref.scope),
    );
    if (plan === undefined || scope.discarded?.has(ref.store) === true) continue;
    const read = yield* Effect.result(readVolumePublication(scope.stateStore, locator.coordinationKey));
    if (Result.isSuccess(read) && read.success === null) continue;
    yield* settleInterruptedRestore(settling, {
      plan,
      ref,
      coordinationKey: locator.coordinationKey,
      record: Result.isSuccess(read) ? (read.success ?? undefined) : undefined,
    });
  }
});

/**
 * Reads a stopped volume's version. When the volume itself shows a restore that was cut short and
 * nothing was saved about it, finishes that first and reads again.
 */
export const readSettledVersion = Effect.fnUntraced(function* (
  scope: RestoreScope,
  input: Omit<Parameters<typeof readOfflineVersion>[0], "provider"> &
    Pick<InterruptedRestore, "ref" | "coordinationKey">,
): Effect.fn.Return<DataVersionRead, VolumeOperationError> {
  const read = readOfflineVersion({ ...input, provider: scope.provider });
  const first = yield* read;
  if (first.kind !== "unavailable" || first.interrupted !== true) return first;
  yield* settleInterruptedRestore(
    { ...scope, startAgain: yield* commandAfterStop },
    { ...input, record: undefined },
  );
  return yield* read;
});
