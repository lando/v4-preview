import { Clock, DateTime, Effect, Option } from "effect";
import {
  HealthcheckTargetUnsupportedError,
  ProviderUnavailableError,
  ServiceNotFoundError,
  ServiceStartError,
} from "../errors/index.ts";
import {
  type AppPlan,
  type AppliedPlanKey,
  type BringDownOutcome,
  type ContainerBringDownReceipt,
  LANDO_DATA_ROOT_LABEL,
  type LandoAppKind,
  type ObservedBringDown,
  type ServiceName,
  type VolumeCreationFact,
  type VolumeIdentity,
  appliedPlanKey,
  effectiveReadiness,
  isScratchApp,
  landoNativeAppSlug,
  landoServiceContainerName,
  planDataId,
} from "../schema/index.ts";
import {
  type AppSelector,
  type ApplyOptions,
  type ListFilter,
  type RuntimeProviderShape,
  type ServiceRuntimeFields,
  type ServiceSelector,
  VolumeReceipts,
} from "../services/index.ts";
import { TEST_PROVIDER_ID } from "./_shared.ts";
import { orderedServices } from "./provider-service-graph.ts";
import { type TestProviderVolumesOptions, makeTestProviderVolumes } from "./provider-volumes.ts";

const SCRATCH_LABEL = "dev.lando.scratch";

/** The app a selector names: a plan or `kind` says which app of the id, and neither means the user app. */
export const selectorKind = ({ kind, plan }: Pick<AppSelector, "kind" | "plan">): LandoAppKind =>
  isScratchApp({ kind, extensions: plan?.extensions }) ? "scratch" : "user";

export const selectorKey = (target: AppSelector): AppliedPlanKey =>
  appliedPlanKey({ id: target.app, kind: selectorKind(target) });

const observedKind = ({ labels }: Pick<ServiceRuntimeFields, "labels">): LandoAppKind =>
  labels?.[SCRATCH_LABEL] === "TRUE" ? "scratch" : "user";

/** Whether `list` reports a container for `filter`, for a provider double that keeps its own rows. */
export const matchesListFilter = (
  filter: ListFilter,
  row: Pick<ServiceRuntimeFields, "app" | "labels">,
): boolean =>
  filter.app === undefined ||
  (row.app === filter.app && observedKind(row) === (filter.kind === "global" ? "user" : filter.kind));

type ApplyTestProviderContainers = (
  plan: AppPlan,
  options: ApplyOptions,
  environments: ReadonlyMap<string, Readonly<Record<string, string>>>,
) => ReturnType<RuntimeProviderShape["apply"]>;

export const makeTestProviderContainers = (options: TestProviderVolumesOptions = {}) => {
  const volumes = makeTestProviderVolumes(options);
  const containers = new Map<
    string,
    ServiceRuntimeFields & {
      readonly status: "running" | "exited";
      readonly lastStartedAt: Date;
      readonly containerId: string;
    }
  >();
  // Containers created parked, as the real providers' creation label records it.
  const parkedContainers = new Set<string>();
  const containerNames = new Map<string, string>();
  let generation = 0;
  const key = (target: ServiceSelector) => JSON.stringify([selectorKey(target), target.service]);
  const observe = <C extends { readonly status: "running" | "exited"; readonly containerId: string }>(
    container: C,
  ) =>
    container.status === "running" && parkedContainers.has(container.containerId)
      ? { ...container, parked: true as const }
      : container;
  const volumeHolders: RuntimeProviderShape["volumeHolders"] = (ref) =>
    Effect.sync(() =>
      volumes
        .holders(ref)
        .map((holder) =>
          [...containers.values()].some(
            ({ containerId, status }) => containerId === holder.id && status === "exited",
          )
            ? { ...holder, idle: true as const }
            : holder,
        ),
    );
  const inspect = Effect.fn("RuntimeProvider.inspect")((target: ServiceSelector, operation = "inspect") =>
    Effect.suspend(() => {
      const container = containers.get(key(target));
      return container === undefined
        ? Effect.fail(
            new ServiceNotFoundError({
              providerId: TEST_PROVIDER_ID,
              operation,
              service: target.service,
              message: `Service ${target.service} is not present in the app plan.`,
              remediation: `Add service ${target.service} to the Landofile or correct the service name, then re-run the command.`,
            }),
          )
        : Effect.succeed(observe(container));
    }),
  );
  const restart = (target: ServiceSelector) =>
    Effect.gen(function* () {
      const current = yield* inspect(target, "restart");
      const now = yield* Clock.currentTimeMillis;
      containers.set(key(target), {
        ...current,
        status: "running",
        lastStartedAt: DateTime.toDateUtc(DateTime.makeUnsafe(now)),
      });
    });
  const apply: ApplyTestProviderContainers = Effect.fn("TestRuntimeProvider.applyContainers")(
    function* (plan, options, environments) {
      for (const service of Object.values(plan.services)) {
        const probe = effectiveReadiness(service);
        if (
          probe?.kind !== "none" &&
          probe?.executionTarget === "host" &&
          options.executeReadinessAttempt === undefined
        ) {
          return yield* Effect.fail(
            new HealthcheckTargetUnsupportedError({
              service: service.name,
              target: "host",
              probeRole: "readiness",
              message: "Host readiness requires an engine-owned attempt delegate.",
              remediation:
                "Apply this plan through the engine with host readiness runners, or use a service readiness probe.",
            }),
          );
        }
      }
      const completes = new Set(
        Object.values((options.completionPlan ?? plan).services).flatMap((service) =>
          service.dependsOn
            .filter((edge) => edge.condition === "service_completed_successfully")
            .map((edge) => edge.service),
        ),
      );
      let changed = false;
      const services = yield* orderedServices(plan);
      const createdVolumes: VolumeCreationFact[] = [];
      // Bring-up creates one store and awaits its creation recorder before the next, so a failing
      // recorder leaves the later stores uncreated.
      for (const store of plan.stores) {
        const { fact } = volumes.ensurePlanStore(plan, store, environments);
        if (fact === undefined) continue;
        if (options.onVolumeCreated !== undefined) yield* options.onVolumeCreated(fact);
        createdVolumes.push(fact);
      }
      const green = new Map<ServiceName, string>();
      for (const service of services) {
        if (options.signal?.aborted) return yield* Effect.interrupt;
        const target = { app: plan.id, plan, service: service.name };
        const current = containers.get(key(target));
        if (current?.status !== "running") {
          for (const edge of service.dependsOn) {
            if (
              plan.services[edge.service] === undefined &&
              options.activationServices?.includes(edge.service)
            ) {
              const dependency = options.completionPlan?.services[edge.service];
              const earlier = containers.get(key({ app: plan.id, plan, service: edge.service }));
              const parked = earlier !== undefined && parkedContainers.has(earlier.containerId);
              let passed = false;
              if (parked) passed = service.parked === true;
              else if (dependency !== undefined) {
                switch (edge.condition) {
                  case "service_started":
                    passed = true;
                    break;
                  case "service_completed_successfully":
                    if (earlier?.status === "running") yield* Effect.never;
                    passed = earlier?.status === "exited" && "exitCode" in earlier && earlier.exitCode === 0;
                    break;
                  case "service_healthy": {
                    const probe = effectiveReadiness(dependency);
                    if (
                      earlier?.status === "running" &&
                      !green.has(edge.service) &&
                      probe &&
                      probe.kind !== "none" &&
                      options.executeReadinessAttempt
                    ) {
                      const attempt = yield* options.executeReadinessAttempt(edge.service, probe);
                      if (attempt.exitCode === 0) green.set(edge.service, earlier.containerId);
                    }
                    passed = green.has(edge.service);
                    break;
                  }
                }
              }
              if (!passed && edge.required) {
                const evidence = {
                  service: edge.service,
                  gate: `${edge.service}:${edge.condition.replace(/^service_|_successfully$/gu, "")}`,
                };
                return yield* new ServiceStartError({
                  providerId: TEST_PROVIDER_ID,
                  service: service.name,
                  operation: "apply",
                  message: `Dependency ${edge.service} did not satisfy ${edge.condition}.`,
                  remediation: "Check the dependency and retry the start.",
                  ...(earlier === undefined
                    ? { details: { dependencyUnavailable: { ...evidence, reason: "missing" } } }
                    : earlier.status === "exited"
                      ? { details: { dependencyExit: { ...evidence, status: "exited" } } }
                      : {}),
                });
              }
            }
            if (edge.condition !== "service_healthy" || !options.continueHealthyDependency) continue;
            const containerId = green.get(edge.service);
            if (containerId === undefined) continue;
            const failure = yield* options.continueHealthyDependency({
              consumer: service.name,
              dependency: edge.service,
              containerId,
              createdVolumes,
            });
            if (options.signal?.aborted) return yield* Effect.interrupt;
            if (failure !== undefined && edge.required) return yield* failure;
          }
        }
        if (service.artifact?.kind === "ref" && service.artifact.ref.includes(".invalid/"))
          return yield* new ServiceStartError({
            providerId: TEST_PROVIDER_ID,
            service: service.name,
            operation: "apply",
            message: `Image ${service.artifact.ref} could not be pulled.`,
            remediation: "Correct the image and retry the start.",
          });
        const now = yield* Clock.currentTimeMillis;
        const parked = service.parked === true;
        // Switching between parked and normal recreates the container, as bring-up does.
        const reused =
          current !== undefined && parkedContainers.has(current.containerId) === parked ? current : undefined;
        if (current !== undefined && reused === undefined) {
          volumes.forget(current.containerId);
          parkedContainers.delete(current.containerId);
        }
        if (reused === undefined) generation += 1;
        const containerId = reused?.containerId ?? `test-container-${generation}`;
        if (parked) parkedContainers.add(containerId);
        containerNames.set(
          containerId,
          landoServiceContainerName(landoNativeAppSlug(plan), String(service.name)),
        );
        createdVolumes.push(
          ...volumes.attach({ plan, service, containerId, environment: environments.get(service.name) }),
        );
        const completesOnStart = completes.has(service.name);
        changed ||= reused?.status !== "running";
        containers.set(key(target), {
          app: plan.id,
          appRoot: plan.identity?.appRoot ?? plan.root,
          service: service.name,
          providerId: plan.provider,
          containerId,
          status: completesOnStart ? "exited" : "running",
          ...(completesOnStart ? { exitCode: 0 } : {}),
          lastStartedAt:
            reused?.status === "running"
              ? reused.lastStartedAt
              : DateTime.toDateUtc(DateTime.makeUnsafe(now)),
          publications: { status: "unknown" },
          labels: {
            ...(plan.identity?.dataRoot === undefined
              ? {}
              : { [LANDO_DATA_ROOT_LABEL]: plan.identity.dataRoot }),
            "dev.lando.app": plan.id,
            "dev.lando.app-root": plan.identity?.appRoot ?? plan.root,
            "dev.lando.service": service.name,
            ...(isScratchApp(plan) ? { [SCRATCH_LABEL]: "TRUE", "dev.lando.scratch-id": plan.id } : {}),
          },
        });
        const probe = effectiveReadiness(service);
        if (probe !== undefined && probe.kind !== "none" && options.executeReadinessAttempt !== undefined) {
          const result = yield* options.executeReadinessAttempt(service.name, probe);
          if (result.exitCode !== 0) {
            return yield* Effect.fail(
              new ServiceStartError({
                providerId: TEST_PROVIDER_ID,
                service: service.name,
                operation: "readiness",
                message: `Readiness attempt for service ${service.name} failed with exit code ${result.exitCode}.`,
                remediation: "Correct the service readiness check and retry starting the app.",
              }),
            );
          }
          if (!completesOnStart) green.set(service.name, containerId);
        }
      }
      return { changed: changed || createdVolumes.length > 0, createdVolumes };
    },
  );
  const bringDown: RuntimeProviderShape["bringDown"] = (target, options) =>
    Effect.gen(function* () {
      const receipts: ContainerBringDownReceipt[] = [];
      for (const [id, container] of containers) {
        if (container.app !== target.app || observedKind(container) !== selectorKind(target)) continue;
        const receipt = { service: container.service, containerId: container.containerId };
        if (options.containers === "remove") {
          containers.delete(id);
          volumes.forget(container.containerId);
          parkedContainers.delete(container.containerId);
          containerNames.delete(container.containerId);
          receipts.push({ ...receipt, action: "removed" });
        } else if (container.status === "running") {
          containers.set(id, { ...container, status: "exited" });
          receipts.push({ ...receipt, action: "stopped" });
        } else receipts.push({ ...receipt, action: "already-stopped" });
      }
      const removedVolumes: ReadonlyArray<VolumeIdentity> =
        options.containers === "remove" && options.volumes === true
          ? volumes.purge(target.plan === undefined ? target.app : planDataId(target.plan))
          : [];
      const data = removedVolumes.length;
      const port = yield* Effect.serviceOption(VolumeReceipts);
      if (Option.isSome(port))
        yield* Effect.forEach(removedVolumes, (identity) => port.value.settleGone(identity), {
          discard: true,
        });
      if (receipts.length === 0 && target.plan === undefined && data === 0)
        return { kind: "no-op", reason: "no-applied-plan" } satisfies BringDownOutcome;
      return options.containers === "remove"
        ? ({
            kind: "removed",
            containers: receipts,
            volumesRemoved: { data, cache: 0 },
          } satisfies BringDownOutcome)
        : ({ kind: "stopped", containers: receipts } satisfies BringDownOutcome);
    });
  // The observation only addresses a container: ownership is proven by what the double stored.
  const bringDownObserved: RuntimeProviderShape["bringDownObserved"] = (observed, disposition) =>
    Effect.suspend((): Effect.Effect<ObservedBringDown, ProviderUnavailableError> => {
      const id = key({ app: observed.app, service: observed.service, kind: observedKind(observed) });
      const current = containers.get(id);
      const service = observed.service;
      if (observed.containerId === undefined || current?.containerId !== observed.containerId)
        return Effect.succeed({ service, action: "absent" });
      const containerId = current.containerId;
      if (
        observed.providerId !== current.providerId ||
        current.labels?.["dev.lando.app"] !== String(observed.app) ||
        current.labels?.["dev.lando.app-root"] !== String(observed.appRoot) ||
        current.labels?.["dev.lando.service"] !== String(observed.service)
      )
        return Effect.fail(
          new ProviderUnavailableError({
            providerId: TEST_PROVIDER_ID,
            operation: "bringDownObserved",
            message: `Container ${containerId} does not prove Lando service ownership.`,
            remediation: `Inspect container ${containerId} with your container runtime and remove it there.`,
          }),
        );
      if (disposition === "remove") {
        containers.delete(id);
        volumes.forget(containerId);
        parkedContainers.delete(containerId);
        containerNames.delete(containerId);
        return Effect.succeed({ service, containerId, action: "removed" });
      }
      if (current.status !== "running")
        return Effect.succeed({ service, containerId, action: "already-stopped" });
      containers.set(id, { ...current, status: "exited" });
      return Effect.succeed({ service, containerId, action: "stopped" });
    });
  const listDataRootResources: NonNullable<RuntimeProviderShape["listDataRootResources"]> = Effect.sync(() =>
    [...containers.values()].flatMap((container) => {
      const dataRoot = container.labels?.[LANDO_DATA_ROOT_LABEL];
      if (dataRoot === undefined || dataRoot.length === 0) return [];
      return [
        {
          kind: "container" as const,
          id: container.containerId,
          name:
            containerNames.get(container.containerId) ??
            `${String(container.app)}--${String(container.service)}`,
          dataRoot,
          app: String(container.app),
          service: String(container.service),
          running: container.status === "running",
        },
      ];
    }),
  );
  const removeDataRootResource: NonNullable<RuntimeProviderShape["removeDataRootResource"]> = (
    resource,
    stillOrphaned,
  ) =>
    Effect.gen(function* () {
      if (resource.kind !== "container") return "absent" as const;
      const entry = [...containers.entries()].find(([, container]) => container.containerId === resource.id);
      if (entry === undefined) return "absent" as const;
      const [key, container] = entry;
      const name =
        containerNames.get(container.containerId) ?? `${String(container.app)}--${String(container.service)}`;
      if (resource.name !== name || container.labels?.[LANDO_DATA_ROOT_LABEL] !== resource.dataRoot)
        return "changed" as const;
      if (!(yield* stillOrphaned)) return "changed" as const;
      containers.delete(key);
      volumes.forget(container.containerId);
      parkedContainers.delete(container.containerId);
      containerNames.delete(container.containerId);
      return "removed" as const;
    });
  return {
    volumes,
    volumeHolders,
    apply,
    inspect,
    restart,
    bringDown,
    bringDownObserved,
    listDataRootResources,
    removeDataRootResource,
    list: (filter: Parameters<RuntimeProviderShape["list"]>[0]) =>
      Effect.sync(() =>
        [...containers.values()].filter((container) => matchesListFilter(filter, container)).map(observe),
      ),
  };
};
