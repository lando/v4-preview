import { resolveInvocationDirectory } from "@lando/paths/host-directory";
import { enginePlacementMismatch } from "@lando/sdk/engine-placement";
import { FileIoError, PlanReplanRequiredError, SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, PortablePath, ServiceName, isIdleRunStatus } from "@lando/sdk/schema";
import {
  AppPlanner,
  DataMover,
  EnvironmentValueResolver,
  EventService,
  HostEnvironment,
  InteractionService,
  PathsService,
  RuntimeCwd,
  RuntimeProvider,
  RuntimeProviderRegistry,
  ServiceReadiness,
  StateStore,
  UserAppResolver,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { Effect, Option } from "effect";

import { requireAppliedSqliteTargets } from "./applied-sqlite.ts";
import { validateExportCompression } from "./command-input.ts";
import { providerSqlExec } from "./dispatch.ts";
import { type DbCommandInput, executeDbCommand } from "./execute.ts";
import { confirmWithInteraction } from "./progress.ts";
import { type SqlRuntimeObservation, recoveryUnavailable } from "./runtime-observation.ts";
import { resolveSqlTarget } from "./target.ts";
import { toSqlLandofile, toSqlPlan } from "./views.ts";
import { failedSeedResetTarget } from "./volume-target.ts";

export const runDbCommand = Effect.fn("Sql.runDbCommand")(function* (input: DbCommandInput) {
  yield* validateExportCompression(input);
  const cwd = yield* RuntimeCwd;
  const hostEnvironment = (yield* HostEnvironment) ?? {};
  const invocationDirectory = Effect.tryPromise({
    try: () => resolveInvocationDirectory(cwd),
    catch: () =>
      new FileIoError({
        message: `Cannot resolve invocation directory ${cwd}.`,
        path: cwd,
        remediation: "Use an existing, accessible working directory and retry.",
      }),
  }).pipe(Effect.map(AbsolutePath.make));
  const userApps = yield* UserAppResolver;
  const environmentResolver = yield* EnvironmentValueResolver;
  const registry = yield* RuntimeProviderRegistry;
  const mover = yield* DataMover;
  const readiness = yield* ServiceReadiness;
  const interaction = yield* InteractionService;
  const events = yield* EventService;
  const stateStore = yield* StateStore;
  const paths = yield* PathsService;
  const privateFileAccess = yield* PrivateFileAccessService;
  const landofile = yield* userApps.current;
  const authored = toSqlLandofile(landofile.document);
  const discovered = yield* registry.resolveAppliedPlan(landofile.context.appRoot, undefined, "exact");
  const planned = discovered === undefined ? undefined : yield* registry.readAppliedPlanStrict(discovered);
  if (
    planned === undefined ||
    discovered === undefined ||
    (planned.identity?.appRoot ?? planned.root) !== (discovered.identity?.appRoot ?? discovered.root)
  )
    return yield* Effect.fail(
      new PlanReplanRequiredError({
        app: landofile.document.name ?? landofile.context.appRoot,
        providerId: "unobserved",
        operation: "database connection",
        message: "No applied database plan is available for this app.",
        remediation: "Run `lando start` to apply the database plan, then retry.",
      }),
    );
  const plan = toSqlPlan(planned);
  yield* requireAppliedSqliteTargets(
    { landofile: authored, plan, providerId: planned.provider },
    input.service,
  );
  const earlyTarget = resolveSqlTarget(plan, input.service);
  if (earlyTarget._tag === "Failure") return yield* Effect.fail(earlyTarget.failure);
  const provider = yield* registry.select(planned);
  // The applied plan names the engine that holds the database. A different engine answers
  // "no such container", which must never pass for an absent one.
  const mismatch = enginePlacementMismatch({ provider, kind: "user", records: [planned] });
  if (mismatch !== undefined) return yield* Effect.fail(mismatch);
  const planner = yield* Effect.serviceOption(AppPlanner);
  const desiredPlan = Option.isNone(planner)
    ? undefined
    : () =>
        planner.value
          .plan(landofile, { purpose: "existing" })
          .pipe(Effect.provideService(RuntimeProviderRegistry, registry));
  return yield* executeDbCommand(
    {
      landofile: authored,
      plan,
      invocationDirectory,
      hostEnvironment,
      environmentResolver,
      transfer: (spec) => Effect.scoped(mover.transfer(spec)),
      prepareServiceTransfer: (input) => mover.prepareServiceTransfer(input),
      read: (from) => mover.read(from),
      snapshot: (store, opts) => Effect.scoped(mover.snapshot(store, opts)),
      restore: (handle, store, opts) => Effect.scoped(mover.restore(handle, store, opts)),
      listSnapshots: (filter) => mover.listSnapshots(filter),
      resolveSnapshot: (reference, scope) => mover.resolveSnapshot(reference, scope),
      pruneSnapshots: (policy) => mover.pruneSnapshots(policy),
      providerId: planned.provider,
      ...(desiredPlan === undefined
        ? {}
        : {
            desiredDataVersion: (service: string) =>
              desiredPlan().pipe(
                Effect.map((desired) => desired.services[ServiceName.make(service)]?.dataVersion),
                Effect.catch(() => Effect.succeed(undefined)),
              ),
            failedSeedResetTarget: (service: string, store: string) =>
              desiredPlan().pipe(
                Effect.flatMap((desired) =>
                  failedSeedResetTarget({ applied: planned, appliedSql: plan, desired, service, store }),
                ),
                Effect.catch(() => Effect.succeed(undefined)),
              ),
          }),
      waitForReady: (service) =>
        readiness.wait({ provider, plan: planned, services: [ServiceName.make(service)] }),
      findAppliedSource: (selector) =>
        "id" in selector
          ? registry.readAppliedPlanStrict({ id: AppId.make(selector.id), provider: planned.provider })
          : registry
              .appliedPlansFor(selector.root, { providerId: planned.provider })
              .pipe(Effect.map(([source]) => source)),
      inspectSource: (target) => provider.inspect(target),
      canonicalizeSourcePath: (path) =>
        Effect.tryPromise({
          try: () => resolveInvocationDirectory(path),
          catch: () =>
            new SqlRecoveryUnavailableError({
              message: `Cannot resolve source path ${path}.`,
              service: earlyTarget.success.name,
              reason: "The selected source path does not exist or is not accessible.",
              remediation: "Pass an existing app root with --from-path.",
            }),
        }).pipe(Effect.map(AbsolutePath.make)),
      stagingDir: paths.transferStagingDir,
      privateFileAccess,
      exec: providerSqlExec(provider, planned),
      resume: (service, identity) => {
        const resume = provider.resume;
        return resume === undefined
          ? Effect.fail(
              new SqlRecoveryUnavailableError({
                message: `Cannot safely resume ${service} for recovery observation.`,
                service,
                reason: "The selected runtime provider cannot resume an exact inspected container identity.",
                remediation:
                  "Start the unchanged database service manually, create a logical export, then retry.",
              }),
            )
          : resume({ app: AppId.make(plan.id), service: ServiceName.make(service), plan: planned }, identity);
      },
      suspend: (service, identity) => {
        const suspend = provider.suspend;
        return suspend === undefined
          ? Effect.fail(
              new SqlRecoveryUnavailableError({
                message: `Cannot safely return ${service} to its prior stopped state.`,
                service,
                reason: "The selected runtime provider cannot stop an exact inspected container identity.",
                remediation: "Leave the database stopped and create a logical export before recovery.",
              }),
            )
          : suspend(
              { app: AppId.make(plan.id), service: ServiceName.make(service), plan: planned },
              identity,
            );
      },
      inspect: (service) =>
        provider
          .inspect({ app: AppId.make(plan.id), service: ServiceName.make(service), plan: planned })
          .pipe(
            Effect.flatMap((info) =>
              info.status !== "running" && !isIdleRunStatus(info.status)
                ? Effect.fail(
                    recoveryUnavailable(
                      service,
                      "The database provider could not prove a running or stopped container.",
                      "Wait for any in-progress lifecycle operation, inspect the service, and retry.",
                    ),
                  )
                : Effect.succeed<SqlRuntimeObservation>({
                    status:
                      info.containerId === undefined
                        ? "missing"
                        : info.status === "running"
                          ? "running"
                          : "stopped",
                    running: info.status === "running",
                    ...(info.containerId === undefined ? {} : { containerId: info.containerId }),
                    ...(info.imageIdentity === undefined ? {} : { imageIdentity: info.imageIdentity }),
                  }),
            ),
          ),
      inspectVolume: (service, store, destination) => {
        const mount = planned.services[ServiceName.make(service)]?.mounts.find(
          (entry) =>
            entry.type === "volume" &&
            entry.store === store &&
            (destination === undefined || entry.target === destination),
        );
        return mount === undefined || provider.observeVolume === undefined
          ? Effect.succeed(undefined)
          : provider.observeVolume(
              { app: planned.id, service: ServiceName.make(service), plan: planned },
              PortablePath.make(destination ?? mount.target),
            );
      },
      locateVolume: (volume) => provider.locateVolume(volume),
      adoptVolume: (service, store, destination) => {
        const mount = planned.services[ServiceName.make(service)]?.mounts.find(
          (entry) =>
            entry.type === "volume" &&
            entry.store === store &&
            (destination === undefined || entry.target === destination),
        );
        return mount === undefined || provider.adoptVolume === undefined
          ? Effect.succeed(undefined)
          : provider.adoptVolume(
              { app: planned.id, service: ServiceName.make(service), plan: planned },
              PortablePath.make(destination ?? mount.target),
            );
      },
      removeSnapshot: (handle) => mover.removeSnapshot(handle),
      sqlite: {
        applied: planned,
        inspect: (service) =>
          provider.inspect({ app: planned.id, service: ServiceName.make(service), plan: planned }).pipe(
            Effect.map((info) => ({
              status:
                info.containerId === undefined
                  ? ("missing" as const)
                  : info.status === "running"
                    ? ("running" as const)
                    : ("stopped" as const),
              running: info.status === "running",
              ...(info.containerId === undefined ? {} : { containerId: info.containerId }),
              ...(info.imageIdentity === undefined ? {} : { imageIdentity: info.imageIdentity }),
            })),
          ),
        privateFileAccess,
        run: (spec) => Effect.scoped(provider.run(spec)),
        pullArtifact: (spec) => provider.pullArtifact(spec),
        paths: {
          snapshotsDir: paths.snapshotsDir,
          ownerSnapshotsDir: paths.ownerSnapshotsDir,
        },
        stateStore,
      },
      withVolumeLock: (request, body) =>
        withPhysicalVolumeLock(stateStore, { ...request, mode: "exclusive" }, body),
      initialization: (identity) =>
        mover.volumeInitialization === undefined
          ? Effect.fail(
              new SqlRecoveryUnavailableError({
                message: "Shared volume initialization state is unavailable.",
                service: earlyTarget.success.name,
                reason: "The data mover does not provide initialization state.",
                remediation: "Use a data mover that supports generation-bound initialization.",
              }),
            )
          : mover.volumeInitialization(identity),
      confirm: confirmWithInteraction(interaction),
      publish: (event) => events.publish(event),
    },
    input,
  ).pipe(Effect.provideService(RuntimeProvider, provider));
}, Effect.scoped);
