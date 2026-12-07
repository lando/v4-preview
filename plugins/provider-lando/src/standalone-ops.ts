import { libpodPullDialect, libpodWaitDialect } from "@lando/container-runtime/dialect";
import type { PodmanApiClient, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { type PullImageOptions, pullImage as runtimePullImage } from "@lando/container-runtime/image-pull";
import { makePodmanApiClient as makeRuntimePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import {
  type BringDownOptions,
  bringDown as runtimeBringDown,
} from "@lando/container-runtime/podman/bring-down";
import { type BringUpOptions, bringUp as runtimeBringUp } from "@lando/container-runtime/podman/bring-up";
import {
  type ContainerDiedEventsOptions,
  getContainerDiedEvents as runtimeGetContainerDiedEvents,
} from "@lando/container-runtime/podman/container-events";
import {
  type ExecOptions,
  exec as runtimeExec,
  execStream as runtimeExecStream,
} from "@lando/container-runtime/podman/exec";
import { type InspectOptions, inspect as runtimeInspect } from "@lando/container-runtime/podman/inspect";
import { type LogsOptions, logs as runtimeLogs } from "@lando/container-runtime/podman/logs";
import {
  type VolumePruneOptions,
  pruneVolumes as runtimePruneVolumes,
} from "@lando/container-runtime/podman/volume-prune";
import {
  type ServiceLifecycleOptions,
  postServiceLifecycle as runtimePostServiceLifecycle,
} from "@lando/container-runtime/service-lifecycle";
import {
  type WaitForExitOptions,
  waitForExit as runtimeWaitForExit,
} from "@lando/container-runtime/wait-for-exit";
import type { AppPlan } from "@lando/sdk/schema";
import { Effect, Stream } from "effect";
import { withContainerHelper } from "./convenience-helper.ts";
import { providerContextForEnv } from "./provider-context.ts";
import { landoStartFailureRemediation } from "./start-remediation.ts";

export const makePodmanApiClient = (socketPath: string): PodmanApiClient =>
  makeRuntimePodmanApiClient(socketPath, providerContextForEnv({ ...process.env }));

export const bringUp = (plan: AppPlan, options: Omit<BringUpOptions, "ctx" | "startFailureRemediation">) =>
  Effect.flatMap(withContainerHelper(options), (resolved) =>
    runtimeBringUp(plan, {
      ...resolved,
      ctx: providerContextForEnv({ ...process.env }),
      startFailureRemediation: landoStartFailureRemediation,
    }),
  );

export const bringDown = (
  plan: AppPlan,
  options: Omit<BringDownOptions, "ctx">,
): ReturnType<typeof runtimeBringDown> =>
  runtimeBringDown(plan, { ...options, ctx: providerContextForEnv({ ...process.env }) });

export const exec = (
  plan: AppPlan,
  target: Parameters<typeof runtimeExec>[1],
  command: Parameters<typeof runtimeExec>[2],
  options: Omit<ExecOptions, "ctx">,
) =>
  Effect.flatMap(
    command.tty === true || command.raw === true || options.raw === true
      ? Effect.succeed(options)
      : withContainerHelper(options),
    (resolved) =>
      runtimeExec(plan, target, command, { ...resolved, ctx: providerContextForEnv({ ...process.env }) }),
  );

export const execStream = (
  plan: AppPlan,
  target: Parameters<typeof runtimeExecStream>[1],
  command: Parameters<typeof runtimeExecStream>[2],
  options: Omit<ExecOptions, "ctx">,
) =>
  Stream.unwrap(
    Effect.map(
      command.tty === true || command.raw === true || options.raw === true
        ? Effect.succeed(options)
        : withContainerHelper(options),
      (resolved) =>
        runtimeExecStream(plan, target, command, {
          ...resolved,
          ctx: providerContextForEnv({ ...process.env }),
        }),
    ),
  );

export const inspect = (
  plan: AppPlan,
  target: Parameters<typeof runtimeInspect>[1],
  options: Omit<InspectOptions, "ctx">,
) => runtimeInspect(plan, target, { ...options, ctx: providerContextForEnv({ ...process.env }) });

export const logs = (
  plan: AppPlan,
  target: Parameters<typeof runtimeLogs>[1],
  options: Parameters<typeof runtimeLogs>[2],
  runtime: Omit<LogsOptions, "ctx">,
) => runtimeLogs(plan, target, options, { ...runtime, ctx: providerContextForEnv({ ...process.env }) });

export const waitForExit = (
  plan: AppPlan,
  target: Parameters<typeof runtimeWaitForExit>[1],
  options: Omit<WaitForExitOptions, "ctx" | "dialect">,
) =>
  runtimeWaitForExit(plan, target, {
    ...options,
    ctx: providerContextForEnv({ ...process.env }),
    dialect: libpodWaitDialect,
  });

export const postServiceLifecycle = (
  plan: AppPlan,
  target: Parameters<typeof runtimePostServiceLifecycle>[1],
  action: Parameters<typeof runtimePostServiceLifecycle>[2],
  options: Omit<ServiceLifecycleOptions, "ctx">,
) =>
  runtimePostServiceLifecycle(plan, target, action, {
    ...options,
    ctx: providerContextForEnv({ ...process.env }),
  });

export const pullImage = <E = never>(
  api: PodmanApiClient,
  reference: string,
  options: Omit<PullImageOptions<E>, "ctx" | "dialect"> = {},
) =>
  runtimePullImage(api, reference, {
    ...options,
    ctx: providerContextForEnv({ ...process.env }),
    dialect: libpodPullDialect,
  });

export const getContainerDiedEvents = (
  api: PodmanApiClient,
  options: Omit<ContainerDiedEventsOptions, "ctx"> & { readonly ctx?: ProviderErrorContext } = {},
) =>
  runtimeGetContainerDiedEvents(api, {
    ...options,
    ctx: options.ctx ?? providerContextForEnv({ ...process.env }),
  });

export const pruneVolumes = (api: PodmanApiClient, options: Omit<VolumePruneOptions, "ctx">) =>
  runtimePruneVolumes(api, { ...options, ctx: providerContextForEnv({ ...process.env }) });
