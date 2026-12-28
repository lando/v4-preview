import type { GpgAgentTransportError } from "@lando/sdk/errors";
import type { AppPlan, AppPlanBase, AppRef, ServiceChangeFact, ServicePlan } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import type { DesiredAppTarget } from "../landofile/app-resolution.ts";
import type { GpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import { validateGpgAgentOverlay } from "../subsystems/gpg-agent/overlay.ts";
import type { SshAgentIntent } from "../subsystems/ssh/intent.ts";
import { validateSshAgentOverlay } from "../subsystems/ssh-agent/overlay.ts";
import {
  type PreparedDebuggerOverlay,
  prepareDebuggerOverlay,
  projectDebuggerOverlay,
  startOverlayRegistry,
} from "../subsystems/start-overlay-registry.ts";
import type { StartManagedScope } from "./start-file-sync.ts";
import {
  projectGpgAgentOverlay,
  validateGpgAgentSocketCapability,
  withStartedGpgAgent,
} from "./start-gpg-agent.ts";
import { resolveStartGpgAgentIntent } from "./start-gpg-agent-intent.ts";
import {
  projectHostProxyOverlay,
  validateHostProxyOverlay,
  withStartedHostProxy,
} from "./start-host-proxy.ts";
import {
  projectSshAgentOverlay,
  validateAgentSocketCapability,
  withStartedSshAgent,
} from "./start-ssh-agent.ts";
import { resolveStartSshAgentIntent } from "./start-ssh-agent-intent.ts";
import { adoptStepRelays } from "./step-relay-handoff.ts";

export { projectDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";

export interface PreparedStartOverlays extends PreparedDebuggerOverlay {
  readonly sshIntent: SshAgentIntent;
  readonly gpgIntent: GpgAgentIntent;
}

export const prepareStartOverlays = Effect.fn("StartOverlays.prepare")(function* (
  target: DesiredAppTarget,
  provider: Pick<RuntimeProviderShape, "capabilities" | "platform">,
) {
  const debuggerOverlay = yield* prepareDebuggerOverlay(target.plan);
  const sshIntent = yield* resolveStartSshAgentIntent(target);
  const gpgIntent = yield* resolveStartGpgAgentIntent(target);
  if (target.app.kind !== "global" && target.plan.id !== "global") {
    if (startOverlayRegistry.ssh.eligible(target.plan).length > 0) {
      if (sshIntent.mode === "host") yield* validateAgentSocketCapability(provider.capabilities, sshIntent);
      if (provider.capabilities.agentSocket !== undefined) yield* validateSshAgentOverlay(target.plan);
    }
    if (gpgIntent.forward && startOverlayRegistry.gpg.eligible(target.plan).length > 0) {
      yield* validateGpgAgentSocketCapability(provider.capabilities);
      yield* validateGpgAgentOverlay(target.plan);
    }
    yield* validateHostProxyOverlay(target.plan, provider.capabilities, provider.platform);
  }
  return { ...debuggerOverlay, sshIntent, gpgIntent } satisfies PreparedStartOverlays;
});

/**
 * The overlays a launch would add, without starting a worker or touching a session, and the facts per
 * service that only a session settles. `agents` is what a preview established about the agents; a real
 * operation passes nothing and leaves each one open, because its own session can still fail.
 */
export const projectStartOverlays = Effect.fn("StartOverlays.project")(function* <P extends AppPlanBase>(
  plan: P,
  app: AppRef,
  prepared: PreparedStartOverlays,
  { capabilities }: Pick<RuntimeProviderShape, "capabilities">,
  agents?: { readonly sshVolume: string | undefined },
) {
  const forwarded = yield* projectGpgAgentOverlay(plan, app, prepared.gpgIntent).pipe(
    Effect.flatMap((gpgPlan) => projectSshAgentOverlay(gpgPlan, app, capabilities, agents?.sshVolume)),
    Effect.orElseSucceed(() => ({ plan, settled: false })),
  );
  const proxied = yield* projectHostProxyOverlay(forwarded.plan, app, capabilities);
  const open: Record<string, ServiceChangeFact[]> = {};
  const add = (services: ReadonlyArray<ServicePlan>, fact: ServiceChangeFact) => {
    for (const { name } of services) open[name] = [...(open[name] ?? []), fact];
  };
  const agentServices = new Set([
    ...(agents !== undefined && !prepared.gpgIntent.forward ? [] : startOverlayRegistry.gpg.eligible(plan)),
    ...(agents !== undefined && forwarded.settled ? [] : startOverlayRegistry.ssh.eligible(plan)),
  ]);
  if (capabilities.agentSocket !== undefined) add([...agentServices], "agent-forwarding");
  if (proxied === undefined) add(startOverlayRegistry.hostProxy.eligible(plan), "host-proxy");
  return { plan: projectDebuggerOverlay(proxied ?? forwarded.plan, prepared), open };
});

interface StartOverlayOptions<A, E, R> {
  readonly provider: RuntimeProviderShape;
  readonly managed?: StartManagedScope;
  readonly workerPlan: AppPlanBase;
  readonly reusePolicy: "exact" | "adopt";
  readonly use: (
    plan: AppPlan,
    afterApply: (applied: AppPlanBase) => Effect.Effect<void, GpgAgentTransportError>,
  ) => Effect.Effect<A, E, R>;
}

/** A launch's start overlays; it adopts relays an ephemeral `pre-start` step started for it. */
export const withAcquiredStartOverlays = <A, E, R>(
  target: DesiredAppTarget,
  prepared: PreparedStartOverlays,
  options: StartOverlayOptions<A, E, R>,
) => adoptStepRelays.pipe(Effect.andThen(withStartOverlays(target, prepared, options)));

/** GPG agent, SSH agent, and host-proxy overlays from the app's own relay workers. */
export const withStartOverlays = <A, E, R>(
  target: DesiredAppTarget,
  prepared: PreparedStartOverlays,
  options: StartOverlayOptions<A, E, R>,
) => {
  const { provider, managed } = options;
  return withStartedGpgAgent(target.plan, target.app, provider.capabilities, prepared.gpgIntent, {
    exec: provider.exec,
    ...(managed === undefined ? {} : { managed }),
    use: (gpgPlan, afterApply) =>
      withStartedSshAgent(gpgPlan, target.app, provider.capabilities, prepared.sshIntent, {
        ...(managed === undefined ? {} : { managed }),
        use: (sshPlan) =>
          withStartedHostProxy(sshPlan, target.app, provider.capabilities, {
            platform: provider.platform,
            workerPlan: options.workerPlan,
            reusePolicy: options.reusePolicy,
            ...(managed === undefined ? {} : { managed }),
            use: (plan) => options.use(plan, afterApply),
          }),
      }),
  });
};
