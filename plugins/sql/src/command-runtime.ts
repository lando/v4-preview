import { imageLookup, sourceImagePull } from "@lando/container-runtime/image-ensure";
import { finishInterruptedPublication } from "@lando/container-runtime/interrupted-publication";
import { resolveInvocationDirectory } from "@lando/paths/host-directory";
import { observeEnginePlacement } from "@lando/sdk/engine-placement";
import {
  CommandConfirmationError,
  FileIoError,
  PlanReplanRequiredError,
  SqlRecoveryUnavailableError,
} from "@lando/sdk/errors";
import type { SnapshotParticipantTarget } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  PortablePath,
  type ServiceDataVersion,
  ServiceName,
  type ServicePlan,
  type SnapshotHandle,
  isIdleRunStatus,
  planAppIdentity,
  stampDataVersionImage,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  CommandConfirmation,
  DataMover,
  EnvironmentValueResolver,
  EventService,
  HostEnvironment,
  PathsService,
  RuntimeCwd,
  RuntimeProvider,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ServiceReadiness,
  StateStore,
  UserAppResolver,
} from "@lando/sdk/services";
import { recordDatabaseMigration } from "@lando/state-store/database-migration";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { Effect, Option } from "effect";

import { requireAppliedSqliteTargets } from "./applied-sqlite.ts";
import { validateExportCompression } from "./command-input.ts";
import type { UnreadImage } from "./command-types.ts";
import { providerSqlExec } from "./dispatch.ts";
import { type DbCommandInput, executeDbCommand } from "./execute.ts";
import { makeDatabaseVolumeDeps, makeOfflineSeriesReader } from "./retained-target.ts";
import { type SqlRuntimeObservation, recoveryUnavailable } from "./runtime-observation.ts";
import { type SqlServerTarget, resolveSqlTarget, sqlCandidates } from "./target.ts";
import { toSqlAddressPlan, toSqlLandofile, toSqlPlan } from "./views.ts";
import { databaseMount, failedSeedResetTarget } from "./volume-target.ts";

const ADDRESS_ONLY_ACTIONS = new Set<DbCommandInput["action"]>(["restore", "snapshots", "prune"]);

/** The version contract with the version of the image the service selects, or of a build's last image. */
const imageDataVersion = (
  provider: RuntimeProviderShape,
  service: ServicePlan,
  applied: AppliedAppPlan | undefined,
  policy: "missing" | "never",
): Effect.Effect<ServiceDataVersion | undefined, UnreadImage> => {
  const { artifact, dataVersion } = service;
  if (dataVersion?.series === undefined || artifact === undefined) return Effect.succeed(dataVersion);
  const { series } = dataVersion;
  const built = artifact.kind === "build";
  const lastRan = applied?.services[service.name];
  const known = built ? lastRan?.dataVersion?.series?.image : undefined;
  if (known !== undefined) return Effect.succeed({ ...dataVersion, series: { ...series, image: known } });
  const image = built ? lastRan?.artifact : artifact;
  if (series.imageVersion === undefined || image?.kind !== "ref") return Effect.succeed(dataVersion);
  const { ref } = image;
  if (policy === "never") {
    // Catalog output can use an already reachable local image, but must not wake the runtime.
    return observeEnginePlacement({ provider, kind: "user", records: [applied] }).pipe(
      Effect.flatMap((mismatch) =>
        mismatch === undefined ? provider.findArtifact(imageLookup(service, ref)) : Effect.succeed(undefined),
      ),
      Effect.map((read) => (read === undefined ? dataVersion : stampDataVersionImage(dataVersion, read))),
      Effect.catch(() => Effect.succeed(dataVersion)),
    );
  }
  // Only a build makes its image, so there is nothing to download.
  const pull = built || service.pullPolicy === "never" ? "never" : "missing";
  return provider.pullArtifact(sourceImagePull(service, ref, pull)).pipe(
    Effect.map((read) => stampDataVersionImage(dataVersion, read)),
    Effect.catch((cause) =>
      built || series.image !== undefined
        ? Effect.succeed(dataVersion)
        : Effect.fail({ contract: dataVersion, ref, cause }),
    ),
  );
};

type ParticipantCommand = SnapshotParticipantTarget & {
  readonly target: SqlServerTarget;
  readonly provider: RuntimeProviderShape;
  readonly onCapture?: (handle: SnapshotHandle) => void;
};

const runCommand = Effect.fn("Sql.runDbCommand")(function* (
  input: DbCommandInput,
  participant?: ParticipantCommand,
  confirm?: CommandConfirmation["Service"]["require"],
) {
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
  const events = yield* EventService;
  const stateStore = yield* StateStore;
  const paths = yield* PathsService;
  const privateFileAccess = yield* PrivateFileAccessService;
  const planner = yield* Effect.serviceOption(AppPlanner);
  const landofile = yield* userApps.current;
  const authored = toSqlLandofile(landofile.document);
  const noAppliedPlan = () =>
    new PlanReplanRequiredError({
      app: landofile.document.name,
      providerId: "unobserved",
      operation: "database connection",
      message: "No applied database plan is available for this app.",
      remediation: "Run `lando start` to apply the database plan, then retry.",
    });

  const discovered = yield* registry.resolveAppliedPlan(landofile.context.appRoot, undefined, "exact");
  const planned = discovered === undefined ? undefined : yield* registry.readAppliedPlanStrict(discovered);
  const applied =
    planned !== undefined &&
    discovered !== undefined &&
    (planned.identity?.appRoot ?? planned.root) === (discovered.identity?.appRoot ?? discovered.root)
      ? planned
      : undefined;
  if (
    participant !== undefined &&
    (applied === undefined ||
      applied.provider !== participant.plan.provider ||
      planAppIdentity(applied).appRoot !== planAppIdentity(participant.plan).appRoot ||
      applied.services[participant.service]?.mounts.some(
        (mount) => mount.type === "volume" && mount.store === participant.store,
      ) !== true)
  )
    return yield* recoveryUnavailable(
      participant.service,
      "The applied database is not the checkpoint target.",
      "Apply the intended database configuration and retry.",
    );

  const resolvedPlan =
    applied !== undefined
      ? { activePlan: applied, planSource: "applied" as const, plan: toSqlPlan(applied) }
      : !ADDRESS_ONLY_ACTIONS.has(input.action) || Option.isNone(planner)
        ? yield* Effect.fail(noAppliedPlan())
        : yield* planner.value.plan(landofile, { purpose: "existing" }).pipe(
            Effect.provideService(RuntimeProviderRegistry, registry),
            Effect.map((desired) => ({
              activePlan: desired,
              planSource: "desired" as const,
              plan: toSqlAddressPlan(desired),
            })),
          );
  const { activePlan, planSource, plan } = resolvedPlan;

  if (participant !== undefined) {
    const service = plan.services[participant.service];
    if (
      service === undefined ||
      databaseMount(service)?.store !== participant.store ||
      !sqlCandidates(plan).some(
        (target) =>
          target.kind === "server" &&
          target.name === participant.service &&
          target.family === participant.target.family,
      )
    )
      return yield* recoveryUnavailable(
        participant.service,
        "The applied database family or data mount differs from the checkpoint target.",
        "Apply the intended database configuration and retry.",
      );
  }

  if (applied !== undefined) {
    yield* requireAppliedSqliteTargets(
      { landofile: authored, plan, providerId: applied.provider },
      input.service,
    );
  }

  const earlyTarget = participant === undefined ? resolveSqlTarget(plan, input.service) : undefined;
  if (earlyTarget?._tag === "Failure") return yield* Effect.fail(earlyTarget.failure);
  const target = participant?.target ?? earlyTarget?.success;
  if (target === undefined) return yield* Effect.die("SQL target did not resolve.");
  if (planSource === "desired" && target.kind === "file") {
    return yield* Effect.fail(noAppliedPlan());
  }

  const provider = participant?.provider ?? (yield* registry.select(activePlan));
  // Retention is catalog-scoped. DataMover verifies each native snapshot's own engine on removal.
  if (applied !== undefined && input.action !== "snapshots" && input.action !== "prune") {
    // The applied plan names the engine that holds the database. A different engine answers
    // "no such container", which must never pass for an absent one.
    const prepareIdle =
      input.action === "restore" ||
      input.action === "snapshot" ||
      (target.kind === "file" &&
        (input.action === "import" || input.action === "reset" || input.action === "export"));
    const mismatch = yield* observeEnginePlacement({
      provider,
      kind: "user",
      records: [applied],
      prepareIdle: prepareIdle ? provider.ensureReady : undefined,
    });
    if (mismatch !== undefined) return yield* Effect.fail(mismatch);
  }
  const desiredPlan =
    planSource === "desired"
      ? Effect.succeed(activePlan)
      : Option.isNone(planner)
        ? undefined
        : yield* Effect.cached(
            planner.value
              .plan(landofile, { purpose: "existing" })
              .pipe(Effect.provideService(RuntimeProviderRegistry, registry)),
          );

  return yield* executeDbCommand(
    {
      landofile: authored,
      plan,
      planSource,
      invocationDirectory,
      hostEnvironment,
      environmentResolver,
      prepareServiceTransfer: (input) => mover.prepareServiceTransfer(input),
      read: (from) => mover.read(from),
      snapshot: (store, opts, onCommit) => Effect.scoped(mover.snapshot(store, opts, onCommit)),
      restore: (handle, store, opts) => Effect.scoped(mover.restore(handle, store, opts)),
      listSnapshots: (filter) => mover.listSnapshots(filter),
      resolveSnapshot: (reference, scope) => mover.resolveSnapshot(reference, scope),
      pruneSnapshots: (policy) => mover.pruneSnapshots(policy),
      providerId: activePlan.provider,
      ...(desiredPlan === undefined
        ? {}
        : {
            desiredDataVersion: (service: string, policy: "missing" | "never") =>
              desiredPlan.pipe(
                Effect.catch(() => Effect.succeed(undefined)),
                Effect.flatMap((desired) => {
                  const name = ServiceName.make(service);
                  const selected = desired?.services[name];
                  return selected === undefined
                    ? Effect.succeed(undefined)
                    : imageDataVersion(provider, selected, applied, policy);
                }),
              ),
            desiredImageRef: (service: string) =>
              desiredPlan.pipe(
                Effect.map((desired) => {
                  const artifact = desired.services[ServiceName.make(service)]?.artifact;
                  return artifact?.kind === "ref" ? artifact.ref : undefined;
                }),
                Effect.catch(() => Effect.succeed(undefined)),
              ),
            ...(applied === undefined
              ? {}
              : {
                  failedSeedResetTarget: (service: string, store: string) =>
                    desiredPlan.pipe(
                      Effect.flatMap((desired) =>
                        failedSeedResetTarget({ applied, appliedSql: plan, desired, service, store }),
                      ),
                      Effect.catch(() => Effect.succeed(undefined)),
                    ),
                }),
          }),
      waitForReady: (...services) =>
        readiness.wait({
          provider,
          plan: activePlan,
          services: services.map((service) => ServiceName.make(service)),
        }),
      findAppliedSource: (selector) =>
        "id" in selector
          ? registry.readAppliedPlanStrict({ id: AppId.make(selector.id), provider: activePlan.provider })
          : registry.appliedPlansFor(selector.root, { providerId: activePlan.provider }).pipe(
              Effect.map((sources) => {
                if (participant === undefined) return sources[0];
                const exact = sources.filter((source) => planAppIdentity(source).appRoot === selector.root);
                return exact.length === 1 ? exact[0] : undefined;
              }),
            ),
      inspectSource: Effect.fnUntraced(function* (target) {
        const mismatch = yield* observeEnginePlacement({ provider, kind: "user", records: [target.plan] });
        if (mismatch !== undefined) return yield* Effect.fail(mismatch);
        return yield* provider.inspect(target);
      }),
      execSource: (source) => providerSqlExec(provider, source),
      canonicalizeSourcePath: (path) =>
        Effect.tryPromise({
          try: () => resolveInvocationDirectory(path),
          catch: () =>
            new SqlRecoveryUnavailableError({
              message: `Cannot resolve source path ${path}.`,
              service: target.name,
              reason: "The selected source path does not exist or is not accessible.",
              remediation: "Pass an existing app root with --from-path.",
            }),
        }).pipe(Effect.map(AbsolutePath.make)),
      stagingDir: paths.transferStagingDir,
      privateFileAccess,
      exec: providerSqlExec(provider, activePlan),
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
          : resume(
              { app: AppId.make(plan.id), service: ServiceName.make(service), plan: activePlan },
              identity,
            );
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
              { app: AppId.make(plan.id), service: ServiceName.make(service), plan: activePlan },
              identity,
            );
      },
      inspect: (service) =>
        provider
          .inspect({ app: AppId.make(plan.id), service: ServiceName.make(service), plan: activePlan })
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
        const mount = activePlan.services[ServiceName.make(service)]?.mounts.find(
          (entry) =>
            entry.type === "volume" &&
            entry.store === store &&
            (destination === undefined || entry.target === destination),
        );
        return mount === undefined || provider.observeVolume === undefined
          ? Effect.succeed(undefined)
          : provider.observeVolume(
              { app: activePlan.id, service: ServiceName.make(service), plan: activePlan },
              PortablePath.make(destination ?? mount.target),
            );
      },
      locateVolume: (volume) => provider.locateVolume(volume),
      ...makeDatabaseVolumeDeps({ provider, plan: activePlan, registry }),
      finishInterrupted: (volume) =>
        finishInterruptedPublication({ stateStore, provider, plan: activePlan, ...volume }),
      recordRestoredData: (volume) => recordDatabaseMigration(stateStore, volume),
      readOfflineSeries: makeOfflineSeriesReader({ provider, plan: activePlan }),
      adoptVolume: (service, store, destination) => {
        const mount = activePlan.services[ServiceName.make(service)]?.mounts.find(
          (entry) =>
            entry.type === "volume" &&
            entry.store === store &&
            (destination === undefined || entry.target === destination),
        );
        return mount === undefined || provider.adoptVolume === undefined
          ? Effect.succeed(undefined)
          : provider.adoptVolume(
              { app: activePlan.id, service: ServiceName.make(service), plan: activePlan },
              PortablePath.make(destination ?? mount.target),
            );
      },
      removeSnapshot: (handle) => mover.removeSnapshot(handle),
      ...(applied === undefined
        ? {}
        : {
            sqlite: {
              applied,
              inspect: (service) =>
                provider.inspect({ app: applied.id, service: ServiceName.make(service), plan: applied }).pipe(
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
          }),
      withVolumeLock: (request, body) =>
        withPhysicalVolumeLock(stateStore, { ...request, mode: "exclusive" }, body),
      initialization: (identity) =>
        mover.volumeInitialization === undefined
          ? Effect.fail(
              new SqlRecoveryUnavailableError({
                message: "Shared volume initialization state is unavailable.",
                service: target.name,
                reason: "The data mover does not provide initialization state.",
                remediation: "Use a data mover that supports generation-bound initialization.",
              }),
            )
          : mover.volumeInitialization(identity),
      confirm:
        confirm ??
        ((request) =>
          Effect.fail(
            new CommandConfirmationError({
              message: request.message,
              reason: "non-interactive",
              commandId: `db:${input.action}`,
              flag: "yes",
              remediation: "Run the database command explicitly if confirmation is required.",
            }),
          )),
      publish: (event) => events.publish(event),
    },
    input,
    { target, ...(participant?.onCapture === undefined ? {} : { onCapture: participant.onCapture }) },
  ).pipe(Effect.provideService(RuntimeProvider, provider));
}, Effect.scoped);

export const runParticipantCommand = runCommand;

export const runDbCommand = Effect.fn("Sql.runDbCommand")(function* (input: DbCommandInput) {
  const confirmation = yield* CommandConfirmation;
  return yield* runCommand(input, undefined, confirmation.require);
});
