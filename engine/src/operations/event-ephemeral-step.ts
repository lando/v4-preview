import { isAbsolute, join, relative } from "node:path";
import { withAppStorageMutation } from "@lando/container-runtime/provider-assembly";
import { RedactionService } from "@lando/redaction/service";
import { ToolingCompileError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type LandofileEventName,
  type MountPlan,
  ServiceName,
  type ServicePlan,
  clonedServiceParent,
  isDownRunStatus,
} from "@lando/sdk/schema";
import {
  type BuildOrchestrator,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ShellRunner,
  StateStore,
  type ToolingEngineResult,
  type ToolingInvocation,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { requireUnmanagedService } from "../execution/admission.ts";
import { userAppRef } from "../landofile/app-resolution.ts";
import { HostMountPoints, prepareHostMountPoints } from "../lifecycle/host-mount-points.ts";
import { resolveCertsDir } from "../lifecycle/service-certificate-paths.ts";
import { withPlanVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { volumeCreationRecorder } from "../lifecycle/volume-initialization.ts";
import { ephemeralStepsUnsupported } from "../planner/resource-capabilities.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import { planAppKind, requireOwningEngine } from "../providers/app-placement.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import { OperationImagesRef, noteEventSteps } from "../services/operation-images.ts";
import { runEphemeralToolingInvocation } from "../services/tooling-engine.ts";
import { gpgAgentEligibleServices } from "../subsystems/gpg-agent/overlay.ts";
import { prepareCheckpointSeedImages } from "./checkpoint-seed-image.ts";
import { cleanupAppWorkers } from "./destroy-provider.ts";
import { GPG_HOME_SEED_SCRIPT } from "./start-gpg-agent.ts";
import { markStepVolume } from "./start-incomplete-notice.ts";
import { prepareStartOverlays, projectDebuggerOverlay, withStartOverlays } from "./start-overlays.ts";
import { StepRelayHandoffRef } from "./step-relay-handoff.ts";
import { requireWorktreeOneOff } from "./worktree-seed-guard.ts";

const within = (directory: string, path: string): boolean => {
  const child = relative(directory, path);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
};

/**
 * The mounts a one-off copy of the service sees. A file-synced app mount is empty until the first
 * sync, so the copy binds the host path; generated leaf certificates exist only once apply issues
 * them, so their binds are left out.
 */
const oneOffMounts = (mounts: ReadonlyArray<MountPlan>, certificates: string): ReadonlyArray<MountPlan> =>
  mounts.flatMap((mount): ReadonlyArray<MountPlan> => {
    if (mount.type !== "bind") return [mount];
    if (within(certificates, mount.source)) return [];
    return mount.realization === "accelerated" ? [{ ...mount, realization: "passthrough" }] : [mount];
  });

/**
 * The plan a one-off of `service` is created from: that service built (a cache hit after a start)
 * and its mounts made ready for a container that runs before or after the service. The build uses
 * the enclosing operation's refresh, which the operation's own build then does not repeat.
 */
const ephemeralServicePlan = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  service: ServicePlan,
  builds: Option.Option<BuildOrchestrator["Service"]>,
  provider: Parameters<typeof withBuildProvider>[1],
) {
  if (Option.isNone(builds))
    return yield* Effect.fail(
      new ToolingCompileError({
        message: "Build orchestrator is unavailable for an ephemeral event step.",
        tool: String(service.name),
      }),
    );
  const parent = clonedServiceParent(service);
  const parentPlan = parent === undefined ? undefined : plan.services[ServiceName.make(parent)];
  const narrowed: P = {
    ...plan,
    services: {
      ...(parentPlan === undefined ? {} : { [parentPlan.name]: parentPlan }),
      [service.name]: service,
    },
  };
  // An earlier step of the same event can have changed the image.
  yield* noteEventSteps;
  const operation = yield* OperationImagesRef;
  const built = yield* withBuildProvider(
    builds.value.build(narrowed, { refresh: operation?.refresh ?? false }),
    provider,
  );
  const builtService = built.plan.services[service.name] ?? service;
  const oneOff: ServicePlan = {
    ...builtService,
    mounts: [...oneOffMounts(builtService.mounts, join(yield* resolveCertsDir(), "services"))],
  };
  const hostMountPoints = yield* Effect.serviceOption(HostMountPoints);
  const services = { [oneOff.name]: oneOff };
  if (Option.isSome(hostMountPoints)) yield* hostMountPoints.value.prepare({ ...plan, services });
  else yield* prepareHostMountPoints({ services });
  return { ...plan, services: { ...plan.services, ...services } };
});

/** Whether any service of the app is up; inspection that cannot tell counts as up, keeping its relays. */
const appHasLiveService = (plan: AppPlanBase, provider: RuntimeProviderShape) =>
  Effect.forEach(Object.values(plan.services), (service) =>
    provider.inspect({ app: plan.id, service: service.name, plan }).pipe(
      Effect.map((observed) => !isDownRunStatus(observed.status)),
      Effect.orElseSucceed(() => true),
    ),
  ).pipe(Effect.map((up) => up.includes(true)));

/** A one-off has no service container to seed after apply, so its command seeds GNUPGHOME first. */
const withGpgHomeSeed = (invocation: ToolingInvocation): ToolingInvocation => ({
  ...invocation,
  commands: invocation.commands.map((command) => [
    "sh",
    "-c",
    `${GPG_HOME_SEED_SCRIPT}; exec "$@"`,
    "lando-gpg-home",
    ...command,
  ]),
});

/**
 * Runs the one-off with the start overlays a started service gets (GPG agent, SSH agent,
 * host-proxy, debugger), validated as start validates them, from the app's own relay workers.
 * Unretained relays for a stopped app are stopped again afterwards, except after a
 * successful `pre-start`, whose launch adopts them (and stops them if it fails before that). A
 * host without the app runtime services (an embedding host or a test) runs it without overlays.
 */
const withStepOverlays = Effect.fnUntraced(function* <E, R>(
  input: { readonly plan: AppPlan; readonly event: LandofileEventName },
  plan: AppPlan,
  serviceName: string | undefined,
  provider: RuntimeProviderShape,
  invocation: ToolingInvocation,
  run: (plan: AppPlan, invocation: ToolingInvocation) => Effect.Effect<ToolingEngineResult, E, R>,
) {
  const services = Option.all({
    paths: yield* Effect.serviceOption(PathsService),
    privateFileAccess: yield* Effect.serviceOption(PrivateFileAccessService),
    events: yield* Effect.serviceOption(EventService),
    shell: yield* Effect.serviceOption(ShellRunner),
    redaction: yield* Effect.serviceOption(RedactionService),
  });
  if (Option.isNone(services) || planAppKind(plan) !== "user") return yield* run(plan, invocation);
  const app = userAppRef(plan);
  const target = { plan, root: app.root, app };
  const live = yield* appHasLiveService(input.plan, provider);
  const handoff = yield* StepRelayHandoffRef;
  const overlaid = Effect.gen(function* () {
    const prepared = yield* prepareStartOverlays(target, provider);
    return yield* withStartOverlays(target, prepared, {
      provider,
      workerPlan: input.plan,
      reusePolicy: "exact",
      use: (overlay) => {
        const runtime = projectDebuggerOverlay(overlay, prepared);
        const seedsGpg = gpgAgentEligibleServices(runtime).some((service) => service.name === serviceName);
        return run(runtime, seedsGpg ? withGpgHomeSeed(invocation) : invocation);
      },
    });
  });
  const stop = cleanupAppWorkers(app, "stop-unretained");
  const handedOff = (result: ToolingEngineResult) =>
    input.event === "pre-start" && result.exitCode === 0 && handoff !== undefined;
  // A failed step keeps its own failure; a cleanup failure after the step is the step's.
  return yield* overlaid.pipe(
    Effect.onError(() => (live ? Effect.void : stop.pipe(Effect.ignore))),
    Effect.tap((result) => {
      if (live) return Effect.void;
      if (!handedOff(result)) return stop;
      return Effect.sync(() => {
        if (handoff !== undefined) handoff.started = true;
      });
    }),
    Effect.provideService(PathsService, services.value.paths),
    Effect.provideService(PrivateFileAccessService, services.value.privateFileAccess),
    Effect.provideService(EventService, services.value.events),
    Effect.provideService(ShellRunner, services.value.shell),
    Effect.provideService(RedactionService, services.value.redaction),
  );
});

/**
 * Runs the one-off under the physical-volume coordination apply uses, over only the stores the
 * service mounts, so another process's prune, destroy, or apply cannot race its volume creation
 * or copy-up. Stop and destroy lock the whole event plan's volumes up front when it has an ephemeral
 * step, so under them the nested coordination takes none. A host without a state store (a test)
 * runs it uncoordinated.
 */
const withServiceVolumeCoordination = Effect.fnUntraced(function* <A, E, R>(
  plan: AppPlanBase,
  service: ServicePlan | undefined,
  provider: RuntimeProviderShape,
  body: (plan: AppPlanBase) => Effect.Effect<A, E, R>,
) {
  const stateStore = yield* Effect.serviceOption(StateStore);
  if (service === undefined || Option.isNone(stateStore)) return yield* body(plan);
  const mounted = plan.services[service.name] ?? service;
  const stores = new Set(mounted.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : [])));
  const narrowed = {
    ...plan,
    services: { [mounted.name]: mounted },
    stores: plan.stores.filter((store) => stores.has(store.name)),
  };
  return yield* withPlanVolumeCoordination({
    plan: narrowed,
    provider,
    stateStore: stateStore.value,
    cachePolicy: "apply",
    body: ({ verify }) => verify.pipe(Effect.andThen(body(narrowed))),
  });
});

type EphemeralEventStep = {
  readonly plan: AppPlan;
  readonly tool: string;
  readonly invocations: ReadonlyArray<ToolingInvocation>;
  readonly builds: Option.Option<BuildOrchestrator["Service"]>;
  readonly event: LandofileEventName;
};

const executeInvocations = Effect.fnUntraced(function* (
  input: EphemeralEventStep,
  provider: RuntimeProviderShape,
  run: NonNullable<RuntimeProviderShape["runEphemeralService"]>,
) {
  const session = yield* (yield* EnvironmentValueResolver).openSession();
  let combined: ToolingEngineResult = { tool: input.tool, service: "", exitCode: 0, stdout: "", stderr: "" };
  for (const typed of input.invocations) {
    const invocation =
      typed.env === undefined ? typed : { ...typed, env: yield* session.resolveEnvironment(typed.env) };
    const name = invocation.service ?? input.plan.primaryService;
    const service = Object.values(input.plan.services).find((candidate) => candidate.name === name);
    // An unknown service is reported by the run itself, with the tooling engine's wording.
    const plan =
      service === undefined
        ? input.plan
        : yield* ephemeralServicePlan(input.plan, service, input.builds, provider);
    if (service?.secretFiles?.some(({ source }) => source.kind === "file") === true)
      yield* recheckProjectExposure(plan);
    const result = yield* withStepOverlays(
      input,
      plan,
      service?.name,
      provider,
      invocation,
      (overlaid, overlaidInvocation) =>
        withServiceVolumeCoordination(
          overlaid,
          service,
          provider,
          Effect.fnUntraced(function* (narrowed) {
            const recorder = yield* volumeCreationRecorder(provider, overlaid);
            const stateStore = yield* Effect.serviceOption(StateStore);
            if (Option.isSome(stateStore))
              yield* requireWorktreeOneOff(narrowed).pipe(
                Effect.provideService(StateStore, stateStore.value),
              );
            const guarded = Option.isSome(stateStore)
              ? (yield* prepareCheckpointSeedImages(narrowed, provider, stateStore.value)).plan
              : narrowed;
            const execution =
              guarded === narrowed
                ? overlaid
                : { ...overlaid, services: { ...overlaid.services, ...guarded.services } };
            return yield* runEphemeralToolingInvocation(
              overlaidInvocation,
              execution,
              provider,
              run,
              (fact) => markStepVolume(overlaid, fact).pipe(Effect.andThen(recorder(fact))),
            );
          }),
        ),
    );
    combined = {
      ...result,
      stdout: combined.stdout + result.stdout,
      stderr: combined.stderr + result.stderr,
    };
    if (result.exitCode !== 0) break;
  }
  return combined;
}, Effect.scoped);

/**
 * Runs compiled event invocations each in a one-off container of its service, in order, stopping
 * at the first non-zero exit like exec does. Nothing starts the service or its peers.
 */
export const runEphemeralEventInvocations = Effect.fnUntraced(function* (input: EphemeralEventStep) {
  yield* requireUnmanagedService;
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  if (Option.isNone(registry))
    return yield* Effect.fail(
      new ToolingCompileError({
        message: "Runtime provider registry is unavailable for event execution.",
        tool: input.tool,
      }),
    );
  const provider = yield* registry.value.select(input.plan);
  const run = provider.runEphemeralService;
  if (provider.capabilities.ephemeralServiceRun !== true || run === undefined)
    return yield* Effect.fail(ephemeralStepsUnsupported(provider.id));

  const body = executeInvocations(input, provider, run);
  const bound = withAppStorageMutation(provider, input.plan, body);
  if (bound !== undefined) return yield* bound;
  const recorded = yield* registry.value.readAppliedPlanStrict(input.plan);
  yield* requireOwningEngine(provider, planAppKind(input.plan), [recorded]);
  return yield* body;
});
