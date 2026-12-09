import { isAbsolute, join, relative } from "node:path";
import { ToolingCompileError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type MountPlan,
  ServiceName,
  type ServicePlan,
  clonedServiceParent,
} from "@lando/sdk/schema";
import {
  type BuildOrchestrator,
  EnvironmentValueResolver,
  RuntimeProviderRegistry,
  type ToolingEngineResult,
  type ToolingInvocation,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { HostMountPoints, prepareHostMountPoints } from "../lifecycle/host-mount-points.ts";
import { resolveCertsDir } from "../lifecycle/service-certificate-paths.ts";
import { volumeCreationRecorder } from "../lifecycle/volume-initialization.ts";
import { ephemeralStepsUnsupported } from "../planner/resource-capabilities.ts";
import { OperationBuildsRef, withBuildProvider } from "../services/build-orchestrator.ts";
import { runEphemeralToolingInvocation } from "../services/tooling-engine.ts";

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
const ephemeralServicePlan = Effect.fnUntraced(function* (
  plan: AppPlan,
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
  const narrowed: AppPlan = {
    ...plan,
    services: {
      ...(parentPlan === undefined ? {} : { [parentPlan.name]: parentPlan }),
      [service.name]: service,
    },
  };
  const operation = yield* OperationBuildsRef;
  const built = yield* withBuildProvider(
    builds.value.build(narrowed, { refresh: operation?.refresh ?? false }),
    provider,
  );
  const builtService = built.services[service.name] ?? service;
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

/**
 * Runs compiled event invocations each in a one-off container of its service, in order, stopping
 * at the first non-zero exit like exec does. Nothing starts the service or its peers.
 */
export const runEphemeralEventInvocations = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlan;
  readonly tool: string;
  readonly invocations: ReadonlyArray<ToolingInvocation>;
  readonly builds: Option.Option<BuildOrchestrator["Service"]>;
}) {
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
    const result = yield* runEphemeralToolingInvocation(
      invocation,
      plan,
      provider,
      run,
      yield* volumeCreationRecorder(provider, plan),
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
