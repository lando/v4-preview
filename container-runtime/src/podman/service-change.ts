import {
  type AppPlanBase,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  BuildPrepareJob,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  DependencyEnvironmentJob,
  LANDO_DATA_ROOT_LABEL,
  type ServiceChangeFact,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ServiceChange, ServiceChangePreview } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import type { BringUpInspectSnapshot, BringUpRecreateReason } from "./bring-up-recreate.ts";
import { startObservation } from "./start-observation.ts";

/** A service's container as one engine inspect reports it. */
export interface InspectedContainer extends BringUpInspectSnapshot {
  readonly exists: boolean;
  readonly running: boolean;
  readonly publishFingerprint: string;
  readonly bindSources: Readonly<Record<string, string>> | undefined;
  readonly networkNames: ReadonlyArray<string> | undefined;
  readonly body?: unknown;
}

/** What the decision reads. Bring-up and its preview supply the same reads and differ only in facts. */
export interface ServiceChangeReads<E> {
  readonly plan: AppPlanBase;
  readonly reconcile: boolean;
  /** Judge every running container as stopped. */
  readonly afterStop: boolean;
  readonly openFacts: (service: ServicePlan) => ReadonlyArray<ServiceChangeFact>;
  readonly inspect: (service: ServicePlan) => Effect.Effect<InspectedContainer, E>;
  /** Every reason that holds whatever the open facts turn out to be. */
  readonly recreateReasons: (
    service: ServicePlan,
    inspected: InspectedContainer,
  ) => Effect.Effect<ReadonlyArray<BringUpRecreateReason>, E>;
  /** Asked only about a stopped container; `undefined` when the content is not known. */
  readonly secretFilesChanged: (
    service: ServicePlan,
    inspected: InspectedContainer,
  ) => Effect.Effect<boolean | undefined, E>;
  /** What can still keep a stopped container from starting again as it is. */
  readonly openStartFacts: (
    service: ServicePlan,
    inspected: InspectedContainer,
  ) => Effect.Effect<ReadonlyArray<ServiceChangeFact>, E>;
}

const nonEmpty = (
  facts: ReadonlyArray<ServiceChangeFact>,
): readonly [ServiceChangeFact, ...ServiceChangeFact[]] | undefined => {
  const [first, ...rest] = new Set(facts);
  return first === undefined ? undefined : [first, ...rest];
};

const undecided = (otherwise: "keep" | "start", facts: ReadonlyArray<ServiceChangeFact>): ServiceChange => {
  const open = nonEmpty(facts);
  return open === undefined ? { action: otherwise } : { action: "undecided", otherwise, open };
};

/**
 * What an apply does to one service's container. `secretFiles: "ignore"` is for a one-shot job, which
 * a new secret value alone does not run again.
 */
export const decideServiceChange = Effect.fnUntraced(function* <E>(
  reads: ServiceChangeReads<E>,
  service: ServicePlan,
  inspected: InspectedContainer,
  secretFiles: "compare" | "ignore" = "compare",
): Effect.fn.Return<ServiceChange, E> {
  if (!inspected.exists) return { action: "create" };
  if (reads.reconcile) return { action: "replace", reason: "reconcile" };
  // A container from before Lando recorded its data root.
  if (reads.plan.identity?.dataRoot !== undefined && inspected.labels?.[LANDO_DATA_ROOT_LABEL] === undefined)
    return { action: "replace", reason: "data-root" };
  const [reason] = yield* reads.recreateReasons(service, inspected);
  if (reason !== undefined) return { action: "replace", reason };
  const open = reads.openFacts(service);
  const running = inspected.running && !reads.afterStop;
  if (running) return undecided("keep", open);
  if (secretFiles === "ignore")
    return undecided("start", [...open, ...(yield* reads.openStartFacts(service, inspected))]);
  const changed = yield* reads.secretFilesChanged(service, { ...inspected, running });
  if (changed === true) return { action: "replace", reason: "secret-file" };
  return undecided("start", [
    ...open,
    ...(changed === undefined ? (["secret-files"] as const) : []),
    ...(yield* reads.openStartFacts(service, inspected)),
  ]);
});

interface DecidedServiceChange extends ServiceChangePreview {
  readonly inspected: InspectedContainer;
}

/** The services a one-shot job runs for; none for an ordinary service. */
export const oneShotJobConsumers = (service: ServicePlan): ReadonlyArray<ServiceName> => {
  const environmentJob = service.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY];
  if (Schema.is(DependencyEnvironmentJob)(environmentJob))
    return environmentJob.consumers.map((name) => ServiceName.make(name));
  const prepareJob = service.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY];
  return Schema.is(BuildPrepareJob)(prepareJob) ? [ServiceName.make(prepareJob.consumer)] : [];
};

type JobNeed = boolean | ReadonlyArray<ServiceChangeFact>;

/** What an apply does to every service's container, one-shot jobs included. */
export const decideServiceChanges = Effect.fnUntraced(function* <E>(
  reads: ServiceChangeReads<E>,
): Effect.fn.Return<ReadonlyMap<ServiceName, DecidedServiceChange>, E> {
  const { plan } = reads;
  const inspections = new Map<ServiceName, InspectedContainer>();
  const inspect = Effect.fnUntraced(function* (service: ServicePlan) {
    const inspected = inspections.get(service.name) ?? (yield* reads.inspect(service));
    inspections.set(service.name, inspected);
    return inspected;
  });
  const changes = new Map<ServiceName, ServiceChange>();
  const changeOf = Effect.fnUntraced(function* (service: ServicePlan) {
    const change =
      changes.get(service.name) ?? (yield* decideServiceChange(reads, service, yield* inspect(service)));
    changes.set(service.name, change);
    return change;
  });
  /** An environment job runs whenever a consumer starts. */
  const environmentJobNeed = Effect.fnUntraced(function* (job: typeof DependencyEnvironmentJob.Type) {
    const open: ServiceChangeFact[] = [];
    for (const name of job.consumers) {
      const consumer = plan.services[ServiceName.make(name)];
      if (consumer === undefined) continue;
      if (reads.reconcile) return true;
      const change = yield* changeOf(consumer);
      if (change.action === "undecided" && change.otherwise === "keep") open.push(...change.open);
      else if (change.action !== "keep") return true;
    }
    return open.length === 0 ? false : open;
  });
  /**
   * A prepare job runs once per build: when its service gets a new container, or when its own exited
   * container is not the successful run of the current steps.
   */
  const prepareJobNeed = Effect.fnUntraced(function* (service: ServicePlan, consumer: ServicePlan) {
    const change = yield* changeOf(consumer);
    const own = yield* inspect(service);
    const outcome = startObservation(own.body);
    if (
      change.action === "create" ||
      change.action === "replace" ||
      !own.exists ||
      (yield* reads.recreateReasons(service, own)).length > 0 ||
      outcome.status !== "exited" ||
      outcome.exitCode !== 0
    )
      return true;
    const open = [...(change.action === "undecided" ? change.open : []), ...reads.openFacts(service)];
    return open.length === 0 ? false : open;
  });
  const jobNeed = Effect.fnUntraced(function* (
    service: ServicePlan,
  ): Effect.fn.Return<JobNeed | undefined, E> {
    const environmentJob = service.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY];
    if (Schema.is(DependencyEnvironmentJob)(environmentJob)) return yield* environmentJobNeed(environmentJob);
    const prepareJob = service.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY];
    if (!Schema.is(BuildPrepareJob)(prepareJob)) return undefined;
    const consumer = plan.services[ServiceName.make(prepareJob.consumer)];
    return consumer === undefined ? false : yield* prepareJobNeed(service, consumer);
  });

  const decided = new Map<ServiceName, DecidedServiceChange>();
  for (const service of Object.values(plan.services)) {
    const need = yield* jobNeed(service);
    const inspected = yield* inspect(service);
    if (need === undefined || need === true) {
      decided.set(service.name, { change: yield* changeOf(service), inspected });
      continue;
    }
    const alone = yield* decideServiceChange(reads, service, inspected, "ignore");
    const left = alone.action === "create" || alone.action === "replace";
    const open = need === false ? [] : need;
    const idleUnless = left ? nonEmpty(open) : undefined;
    decided.set(service.name, {
      change: left ? alone : undecided("keep", open),
      idle: true,
      ...(idleUnless === undefined ? {} : { idleUnless }),
      inspected,
    });
  }
  return decided;
});
