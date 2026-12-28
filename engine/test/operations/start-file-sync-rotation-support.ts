import { FileSyncStartError, FileSyncStopError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type AppPlanBase,
  type AppliedAppPlan,
  type FileSyncSessionInfo,
  FileSyncSessionRef,
  type FileSyncSessionSpec,
  ServiceName,
  appliedPlanRecord,
  plannedFileSyncSessions,
} from "@lando/sdk/schema";
import {
  type DataMover,
  type FileSyncEngineShape,
  type LandoEvent,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { TestFileSyncEngine, makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Layer } from "effect";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import { acceleratedPlan, app } from "./accelerated-start-recovery-support.ts";
import { disposalPhaseTracker } from "./file-sync-disposal-support.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

export const syncPlan = (plan: AppPlan): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    fileSync: (plannedFileSyncSessions(plan) ?? []).map((entry) => ({
      engineId: "mutagen",
      session: {
        app,
        service: ServiceName.make(entry.service),
        mountKey: entry.mountKey,
        source: AbsolutePath.make(entry.source),
        target: { _tag: "volume", name: entry.volumeName, path: entry.targetPath },
        mode: "two-way-safe",
        excludes: entry.excludes,
      },
    })),
    primaryService: plan.primaryService,
  });

const web = acceleratedPlan.services[ServiceName.make("web")];
if (web === undefined) throw new TypeError("Missing fixture service");
export const oldPlan = syncPlan({
  ...acceleratedPlan,
  services: {
    [ServiceName.make("web")]: { ...web, user: "1000:1000" },
    [ServiceName.make("worker")]: {
      ...web,
      name: ServiceName.make("worker"),
      user: "1001:1001",
    },
  },
});
export const changedPlan = syncPlan({
  ...oldPlan,
  services: Object.fromEntries(
    Object.entries(oldPlan.services).map(([name, service]) => [
      name,
      {
        ...service,
        user: "2000:2000",
        mounts: service.mounts.map((mount) =>
          mount.type === "bind" ? { ...mount, excludes: ["vendor"] } : mount,
        ),
      },
    ]),
  ),
});
export const targetFor = (plan: AppPlan) => ({ app, root: plan.root, plan });

export type FailurePoint =
  | "quiesce"
  | "drain"
  | "conflict"
  | "dispose"
  | "targets"
  | "complete"
  | "retire"
  | "retire-after"
  | "ready"
  | "prepare"
  | "flush";

export const withEngineId = (plan: AppPlan, engineId: string): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    fileSync: plan.fileSync.map((entry) => ({ ...entry, engineId })),
    primaryService: plan.primaryService,
  });

export const ordinaryPlan: AppPlan = makeAppPlanFixture({
  ...oldPlan,
  services: Object.fromEntries(
    Object.entries(oldPlan.services).map(([name, service]) => [
      name,
      {
        ...service,
        mounts: service.mounts.map((mount) => {
          if (mount.type !== "bind" || mount.realization !== "accelerated") return mount;
          const { mountKey: _mountKey, realization: _realization, ...bind } = mount;
          return { ...bind, realization: "passthrough" as const };
        }),
      },
    ]),
  ),
  fileSync: [],
  primaryService: oldPlan.primaryService,
});

export const rotationHarness = Effect.fnUntraced(function* (
  options: {
    readonly desired?: AppPlan;
    readonly previous?: AppPlan;
    readonly inspect?: RuntimeProviderShape["inspect"];
    readonly exec?: RuntimeProviderShape["exec"];
    readonly observeBoundVolume?: RuntimeProviderShape["observeBoundVolume"];
    readonly dataMoverLayer?: Layer.Layer<DataMover>;
    readonly providerOverrides?: Partial<RuntimeProviderShape>;
    readonly locateVolume?: RuntimeProviderShape["locateVolume"];
    readonly failAt?: FailurePoint;
    readonly extraSession?: boolean;
    readonly missingSession?: boolean;
    readonly fresh?: boolean;
    readonly unknownApplied?: boolean;
    /** The provider removes the old app but leaves one of its containers in place. */
    readonly leavesContainer?: boolean;
    /** When set, the injected FileSyncEngine id (defaults to mutagen / applied). */
    readonly injectedEngineId?: string;
    /** Optional second engine used only when desired.engineId differs from applied. */
    readonly alternateEngines?: ReadonlyArray<FileSyncEngineShape>;
    readonly onEvent?: (event: LandoEvent) => void;
  } = {},
) {
  const desired = options.desired ?? changedPlan;
  const previous = options.previous ?? oldPlan;
  // The record a provider keeps for the previous plan: same topology, no invocation-time steps.
  const previousRecord = appliedPlanRecord(previous);
  const calls: string[] = [];
  const cleanedPlans: AppPlanBase[] = [];
  let applied: AppliedAppPlan | undefined = options.fresh ? undefined : previousRecord;
  const disposal = disposalPhaseTracker("active");
  let failure = options.failAt;
  const trip = (point: FailurePoint) =>
    Effect.suspend(() => {
      if (failure !== point) return Effect.void;
      failure = undefined;
      return Effect.interrupt;
    });
  const info = (spec: FileSyncSessionSpec, ref: string): FileSyncSessionInfo => ({
    ...spec,
    spec,
    ref: FileSyncSessionRef.make(ref),
    status: "running",
    lastUpdatedAt: DateTime.makeUnsafe("2026-01-01"),
  });
  const sessions = options.fresh
    ? []
    : previous.fileSync.map(({ session }) => info(session, `old-${session.service}`));
  if (options.extraSession && sessions[0] !== undefined)
    sessions.push(info({ ...sessions[0].spec, mountKey: "foreign" }, "foreign"));
  if (options.missingSession) sessions.pop();
  const primaryEngineId = options.injectedEngineId ?? "mutagen";
  const engine: FileSyncEngineShape = {
    ...TestFileSyncEngine,
    id: primaryEngineId,
    sessionsPersistAcrossProcesses: true,
    isAvailable: Effect.succeed(true),
    listSessions: (filter) =>
      Effect.sync(() =>
        sessions.filter(
          ({ spec }) =>
            (filter.service === undefined || filter.service === spec.service) &&
            (filter.mountKey === undefined || filter.mountKey === spec.mountKey),
        ),
      ),
    appLifecycle: {
      disposalPhase: () => Effect.sync(disposal.phase),
      invalidateDrain: () =>
        Effect.suspend(() => {
          calls.push("invalidate");
          return disposal.apply("invalidateDrain");
        }),
      drain: () =>
        Effect.gen(function* () {
          calls.push("drain");
          yield* trip("drain");
          if (failure === "conflict") {
            failure = undefined;
            return yield* Effect.fail(
              new FileSyncStopError({
                engineId: "mutagen",
                sessionRef: "old-web",
                message: "Conflicting writes",
                remediation: "Preserve both versions and resolve the conflict.",
              }),
            );
          }
          yield* disposal.apply("drain");
        }),
      dispose: () =>
        Effect.gen(function* () {
          calls.push("dispose");
          yield* disposal.apply("dispose");
          sessions.pop();
          yield* trip("dispose");
          sessions.splice(0);
        }),
      completeDisposal: () =>
        Effect.gen(function* () {
          calls.push("complete");
          yield* trip("complete");
          yield* disposal.apply("completeDisposal");
        }),
      forgetDisposal: () => disposal.apply("forgetDisposal"),
    },
    createSession: (spec) =>
      Effect.gen(function* () {
        calls.push(`create:${spec.service}`);
        yield* disposal.apply("createSession");
        const ref = `new-${spec.service}`;
        sessions.push(info(spec, ref));
        return FileSyncSessionRef.make(ref);
      }),
    flushSession: () => trip("flush"),
  };
  const harness = makeHarness({
    plannedApp: desired,
    ...(options.previous === undefined ? {} : { resolveAppliedPlan: () => Effect.sync(() => applied) }),
    ...(options.inspect === undefined ? {} : { inspect: options.inspect }),
    ...(options.exec === undefined ? {} : { exec: options.exec }),
    providerOverrides: {
      ...options.providerOverrides,
      ...(options.observeBoundVolume === undefined ? {} : { observeBoundVolume: options.observeBoundVolume }),
    },
    ...(options.dataMoverLayer === undefined ? {} : { dataMoverLayer: options.dataMoverLayer }),
    ...(options.locateVolume === undefined ? {} : { locateVolume: options.locateVolume }),
    fileSync: engine,
    onPublish: (event) =>
      Effect.sync(() => {
        if (event._tag === "pre-init") calls.push("init");
        options.onEvent?.(event);
      }),
  });
  const base = yield* harness.runtimeProviderRegistry.select();
  const provider = {
    ...base,
    inspectAppliedFileSync: () =>
      Effect.sync(() =>
        options.unknownApplied
          ? { status: "unknown" as const }
          : applied === undefined
            ? { status: "missing" as const }
            : applied.fileSync.length === 0
              ? { status: "ordinary" as const }
              : {
                  status: "accelerated" as const,
                  engineId: applied.fileSync[0]?.engineId ?? primaryEngineId,
                  sessions: applied.fileSync.map(({ session }) => session),
                },
      ),
    quiesceForFileSync: ({ plan }: { readonly plan?: AppPlanBase }) =>
      Effect.gen(function* () {
        calls.push("quiesce");
        if (plan !== previousRecord) return yield* Effect.die("quiesced desired plan");
        yield* trip("quiesce");
        return {};
      }),
    disposeFileSyncTargets: (plan: AppPlanBase) =>
      Effect.gen(function* () {
        calls.push("targets");
        cleanedPlans.push(plan);
        yield* trip("targets");
      }),
    bringDown: (selector: Parameters<typeof base.bringDown>[0], opts: Parameters<typeof base.bringDown>[1]) =>
      Effect.gen(function* () {
        calls.push("retire");
        if (selector.plan !== previousRecord || opts.volumes || opts.purgeCaches || opts.removeState !== true)
          return yield* Effect.die("unsafe retirement");
        yield* trip("retire");
        applied = undefined;
        yield* trip("retire-after");
        return {
          kind: "removed" as const,
          containers: [],
          volumesRemoved: { data: 0, cache: 0 },
          ...(options.leavesContainer === true
            ? {
                skipped: [
                  { appId: previous.id, kind: "container" as const, resource: "web", reason: "not owned" },
                ],
              }
            : {}),
        };
      }),
    prepareFileSyncTargets: (plan: AppPlanBase) =>
      Effect.gen(function* () {
        // Before the final flush the old targets are made ready; later calls prepare the new ones.
        const step = calls.includes("quiesce") && !calls.includes("drain") ? "ready" : "prepare";
        calls.push(step);
        yield* trip(step);
        if (base.prepareFileSyncTargets === undefined) return yield* Effect.die("no prepare hook");
        return yield* base.prepareFileSyncTargets(plan);
      }),
    apply: (plan: AppPlan, opts: Parameters<typeof base.apply>[1]) =>
      base.apply(plan, opts).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            calls.push("apply");
            applied = appliedPlanRecord(plan);
          }),
        ),
      ),
  };
  const enginesById = new Map<string, FileSyncEngineShape>([
    [engine.id, engine],
    ...(options.alternateEngines ?? []).map((entry) => [entry.id, entry] as const),
  ]);
  const resolver = FileSyncResolver.of({
    candidates: [...enginesById.values()].map((entry) => ({
      id: entry.id,
      pluginName: "test",
      source: "test",
      capabilities: entry.capabilities,
      supports: { platform: ["linux", "darwin", "win32"] },
    })),
    select: () => Effect.succeed(undefined),
    acquire: (id: string) =>
      Effect.suspend(() => {
        const found = enginesById.get(id);
        if (found !== undefined) return Effect.succeed(found);
        return Effect.fail(
          new FileSyncStartError({
            engineId: id,
            message: `No file-sync engine is available for "${id}".`,
            remediation: "Select or restore the planned file-sync engine before retrying.",
          }),
        );
      }),
  });
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        base: harness.runtimeProviderRegistry,
        select: () => Effect.succeed(provider),
        resolveAppliedPlan: (_root, _app, lookup) =>
          lookup === "exact"
            ? Effect.sync(() => applied)
            : Effect.die("file-sync rotation must ask for the exact app"),
      }),
    ),
    Layer.succeed(FileSyncResolver, resolver),
  );
  return {
    ...harness,
    layer,
    calls,
    sessions,
    cleanedPlans,
    desired,
    applied: () => applied,
    phase: disposal.phase,
  };
});
