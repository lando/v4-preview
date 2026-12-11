import type { GpgAgentTransportError } from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import type { AppPlan } from "@lando/sdk/schema";
import type { DesiredAppTarget } from "../landofile/app-resolution.ts";
import type { GpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import { validateGpgAgentOverlay } from "../subsystems/gpg-agent/overlay.ts";
import type { SshAgentIntent } from "../subsystems/ssh/intent.ts";
import { validateSshAgentOverlay } from "../subsystems/ssh-agent/overlay.ts";
import {
  type PreparedDebuggerOverlay,
  prepareDebuggerOverlay,
  startOverlayRegistry,
} from "../subsystems/start-overlay-registry.ts";
import type { StartManagedScope } from "./start-file-sync.ts";
import { validateGpgAgentSocketCapability, withStartedGpgAgent } from "./start-gpg-agent.ts";
import { resolveStartGpgAgentIntent } from "./start-gpg-agent-intent.ts";
import { validateHostProxyOverlay, withStartedHostProxy } from "./start-host-proxy.ts";
import { validateAgentSocketCapability, withStartedSshAgent } from "./start-ssh-agent.ts";
import { resolveStartSshAgentIntent } from "./start-ssh-agent-intent.ts";
import { adoptStepRelays } from "./step-relay-handoff.ts";

export { projectDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";

export interface PreparedStartOverlays extends PreparedDebuggerOverlay {
  readonly sshIntent: SshAgentIntent;
  readonly gpgIntent: GpgAgentIntent;
}

export const prepareStartOverlays = Effect.fn("StartOverlays.prepare")(function* (
  target: DesiredAppTarget,
  provider: RuntimeProviderShape,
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

interface StartOverlayOptions<A, E, R> {
  readonly provider: RuntimeProviderShape;
  readonly managed?: StartManagedScope;
  readonly workerPlan: AppPlanBase;
  readonly reusePolicy: "exact" | "adopt";
  readonly use: (
    plan: AppPlan,
    afterApply: Effect.Effect<void, GpgAgentTransportError>,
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
