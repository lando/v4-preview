import { homedir } from "node:os";
import { mapFailures } from "@lando/sdk/command-result";
import { type SshAgentTransportError, SshAgentUnavailableError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  type AppId,
  type AppPlan,
  type AppPlanBase,
  type AppRef,
  type HostPlatform,
  type ProviderCapabilities,
  type ProviderId,
  SSH_AGENT_SOCKET_NAME,
} from "@lando/sdk/schema";
import { EventService, GlobalAppService, PathsService, SshService } from "@lando/sdk/services";
import { makeTaskTree, runWithTaskTree } from "@lando/sdk/task-progress";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Option, type Scope } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import type { SshAgentIntent } from "../subsystems/ssh/intent.ts";
import { cleanupAgentRelayState } from "../subsystems/ssh-agent/cleanup.ts";
import { startDetachedAgentRelayWorker } from "../subsystems/ssh-agent/detached-worker.ts";
import {
  type HostAgentDiscoveryOptions,
  discoverHostSshAgent,
  hostSshAgentSourceLabel,
} from "../subsystems/ssh-agent/host-agent-discovery.ts";
import { hostKnownHostsFile } from "../subsystems/ssh-agent/host-known-hosts.ts";
import {
  sshAgentEligibleServices,
  stripSshAgentOverlay,
  withSshAgentOverlay,
} from "../subsystems/ssh-agent/overlay.ts";
import type { AgentRelayUpstream } from "../subsystems/ssh-agent/relay.ts";
import {
  type AgentRelaySession,
  runtimeSshAgentReady,
  runtimeSshAgentRunning,
} from "../subsystems/ssh-agent/session.ts";
import type { AgentRelayCleanupIntent } from "../subsystems/ssh-agent/worker-state.ts";
import { type PublishSession, withRetainedSession } from "./retained-session.ts";
import { startSshAgentTreeId } from "./start-progress.ts";
import { sidecarSocketReachable, startSshSidecar } from "./start-ssh-sidecar.ts";

type Capabilities = Pick<ProviderCapabilities, "agentSocket">;
type AgentError = SshAgentUnavailableError | SshAgentTransportError;
type DiscoveryOptions = Partial<
  Pick<
    HostAgentDiscoveryOptions,
    | "env"
    | "home"
    | "exists"
    | "runGpgconf"
    | "inspect"
    | "probe"
    | "gpgSocket"
    | "probeTimeoutMs"
    | "gpgTimeoutMs"
  >
>;
type SessionOptions = DiscoveryOptions & {
  readonly platform?: HostPlatform;
  readonly managed?: { readonly scope: Scope.Scope };
};

export const validateAgentSocketCapability = (capabilities: Capabilities, intent: SshAgentIntent) =>
  capabilities.agentSocket === undefined
    ? Effect.fail(
        new SshAgentUnavailableError({
          message: "The provider cannot forward an SSH agent.",
          mode: intent.mode,
          reason: "capability-missing",
          remediation:
            "Select a provider that advertises agentSocket delivery, or use best-effort managed mode.",
        }),
      )
    : Effect.succeed(capabilities.agentSocket.delivery);

export const resolveSshAgentUpstream = Effect.fnUntraced(function* (
  input: SessionOptions & {
    readonly appId: AppId;
    readonly appName?: string;
    readonly provider?: ProviderId;
    readonly intent: SshAgentIntent;
  },
) {
  const unavailable = () =>
    new SshAgentUnavailableError({
      message: "No SSH agent sidecar service is installed.",
      mode: "managed",
      reason: "sidecar-not-running",
      remediation: "Install and select the bundled SSH agent plugin, then restart this app.",
    });
  switch (input.intent.mode) {
    case "managed": {
      const ssh = yield* Effect.serviceOption(SshService);
      if (Option.isNone(ssh)) return yield* Effect.fail(unavailable());
      const globalApp = yield* Effect.serviceOption(GlobalAppService);
      const globalProvider = Option.isSome(globalApp)
        ? yield* globalApp.value.providerId.pipe(
            mapFailures(
              (cause) =>
                new SshAgentUnavailableError({
                  message: `Unable to resolve the global app provider for the SSH agent sidecar: ${cause.message}`,
                  mode: "managed",
                  reason: "sidecar-not-running",
                  remediation:
                    cause.remediation ??
                    "Run `lando doctor` to inspect global app placement, then restart this app.",
                }),
            ),
          )
        : undefined;
      if (input.provider === globalProvider && globalProvider !== undefined) {
        const service = ssh.value;
        const delivery = service.getAgentSocket(input.appId).pipe(
          mapFailures(unavailable),
          Effect.map(({ runtimeVolume, socketPath }) =>
            runtimeVolume === undefined
              ? { _tag: "unix" as const, path: socketPath }
              : { _tag: "volume" as const, volume: runtimeVolume },
          ),
        );
        if (yield* runtimeSshAgentReady) {
          const upstream = yield* delivery;
          if (upstream._tag === "volume" || (yield* sidecarSocketReachable(upstream))) return upstream;
        }
        return yield* startSshSidecar(input, service, delivery);
      }
      const socket = yield* ssh.value.getAgentSocket(input.appId).pipe(mapFailures(unavailable));
      const upstream: AgentRelayUpstream = { _tag: "unix", path: socket.socketPath };
      const ready = yield* sidecarSocketReachable(upstream);
      return ready ? upstream : yield* startSshSidecar(input, ssh.value, upstream);
    }
    case "host": {
      const discovered = yield* discoverHostSshAgent({
        platform: input.platform ?? process.platform,
        env: input.env ?? process.env,
        home: input.home ?? homedir(),
        ...(input.intent.socket === undefined ? {} : { explicitSocket: input.intent.socket }),
        ...(input.exists === undefined ? {} : { exists: input.exists }),
        ...(input.runGpgconf === undefined ? {} : { runGpgconf: input.runGpgconf }),
        ...(input.inspect === undefined ? {} : { inspect: input.inspect }),
        ...(input.probe === undefined ? {} : { probe: input.probe }),
        ...(input.gpgSocket === undefined ? {} : { gpgSocket: input.gpgSocket }),
        ...(input.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: input.probeTimeoutMs }),
        gpgTimeoutMs: input.gpgTimeoutMs ?? 5_000,
      });
      if (discovered.danglingEnvSocket !== undefined) {
        const events = yield* EventService;
        yield* events
          .publish(
            MessageInfoEvent.make({
              body: `SSH_AUTH_SOCK points at a socket that no longer exists; using the ${hostSshAgentSourceLabel(discovered.upstream.source)} agent instead.`,
              timestamp: DateTime.nowUnsafe(),
            }),
          )
          .pipe(Effect.catch(() => Effect.void));
      }
      return discovered.upstream;
    }
    default:
      return input.intent.mode satisfies never;
  }
});

const sshAgentWorkerNeeded = (plan: AppPlanBase): boolean => sshAgentEligibleServices(plan).length > 0;

export const startSshAgentSession = Effect.fnUntraced(function* (
  plan: AppPlan,
  app: AppRef,
  capabilities: Capabilities,
  intent: SshAgentIntent,
  options: SessionOptions = {},
) {
  if (app.kind === "global" || plan.id === "global" || !sshAgentWorkerNeeded(plan)) return undefined;
  const delivery = yield* validateAgentSocketCapability(capabilities, intent);
  const paths = yield* PathsService;
  const upstream = yield* resolveSshAgentUpstream({
    ...options,
    appId: plan.id,
    appName: plan.name,
    provider: plan.provider,
    intent,
    platform: paths.platform,
  });
  if (upstream._tag === "volume") {
    return {
      appId: plan.id,
      sessionId: `runtime:${upstream.volume}`,
      kind: "ssh",
      mount: upstream,
      socketName: SSH_AGENT_SOCKET_NAME,
      close: () => Promise.resolve(),
      closed: Promise.resolve(),
    } satisfies AgentRelaySession;
  }
  const privateFileAccess = yield* PrivateFileAccessService;
  const events = yield* EventService;
  return yield* runWithTaskTree(
    makeTaskTree(events, {
      parentId: startSshAgentTreeId(String(plan.id)),
      label: `SSH agent ${plan.name}`,
      children: [{ id: "session", label: "Start SSH agent session" }],
      prefixChildIds: true,
    }),
    (tree) =>
      Effect.gen(function* () {
        yield* tree.startTask("session");
        return yield* withRetainedSession(
          (publish: PublishSession<AgentRelaySession>) =>
            startDetachedAgentRelayWorker({
              publish,
              app,
              plan,
              upstream,
              delivery,
              kind: "ssh",
              socketName: SSH_AGENT_SOCKET_NAME,
              paths: { ...paths.roots, platform: paths.platform },
              privateFileAccess,
            }),
          (session) => tree.completeTask("session").pipe(Effect.as(session)),
          {
            close: (session) => Effect.promise(() => session.close()),
            ...(options.managed === undefined ? {} : { scope: options.managed.scope }),
          },
        );
      }),
    {
      success: () => "SSH agent ready",
      failure: "SSH agent unavailable",
      interrupt: "SSH agent interrupted",
    },
  );
});

export const withStartedSshAgent = Effect.fnUntraced(function* <A, E, R>(
  plan: AppPlan,
  app: AppRef,
  capabilities: Capabilities,
  intent: SshAgentIntent,
  options: SessionOptions & {
    readonly use: (plan: AppPlan) => Effect.Effect<A, E, R>;
    readonly startSession?: () => Effect.Effect<AgentRelaySession | undefined, AgentError>;
  },
): Effect.fn.Return<A, E | AgentError, R | PathsService | PrivateFileAccessService | EventService> {
  if (app.kind === "global" || plan.id === "global" || !sshAgentWorkerNeeded(plan))
    return yield* options.use(plan);
  const { startSession } = options;
  const acquire = (
    startSession === undefined
      ? startSshAgentSession(plan, app, capabilities, intent, options)
      : withRetainedSession(
          (publish: PublishSession<AgentRelaySession | undefined>) =>
            startSession().pipe(Effect.tap(publish)),
          Effect.succeed,
          {
            close: (session) => (session === undefined ? Effect.void : Effect.promise(() => session.close())),
            ...(options.managed === undefined ? {} : { scope: options.managed.scope }),
          },
        )
  ).pipe(
    Effect.catch((error) => {
      switch (intent.mode) {
        case "host":
          return Effect.fail(error);
        case "managed":
          return Effect.gen(function* () {
            const reason = error._tag === "SshAgentUnavailableError" ? error.reason : error.stage;
            yield* publishCommandWarnings([
              {
                code: "LANDO_SSH_AGENT_UNAVAILABLE",
                message: `SSH agent forwarding is unavailable (${error._tag}: ${reason}); starting without it. ${error.message}${/[.!?]$/.test(error.message) ? "" : "."}`,
                remediation: error.remediation,
                context: { phase: "start", error: error._tag, reason },
              },
            ]);
            return undefined;
          });
        default:
          return intent.mode satisfies never;
      }
    }),
  );
  const session = yield* acquire;
  if (session === undefined) return yield* options.use(stripSshAgentOverlay(plan));
  const knownHostsFile = yield* hostKnownHostsFile(options.home ?? homedir());
  return yield* options.use(
    yield* withSshAgentOverlay(
      plan,
      session,
      knownHostsFile === undefined
        ? {}
        : {
            knownHostsFile: knownHostsFile.path,
            knownHostsSourceIdentity: knownHostsFile.sourceIdentity,
          },
    ),
  );
});

/**
 * The volume every session mounts while the app's own runtime runs the sidecar and its agent answers.
 * The sidecar's readiness command would run inside it, so only the socket it publishes on the host is
 * asked: `undefined` means a start may still find no agent.
 */
export const answeringSidecarVolume = Effect.fnUntraced(
  function* (plan: AppPlanBase, intent: SshAgentIntent) {
    const ssh = yield* Effect.serviceOption(SshService);
    const globalApp = yield* Effect.serviceOption(GlobalAppService);
    if (intent.mode !== "managed" || Option.isNone(ssh) || Option.isNone(globalApp)) return undefined;
    if ((yield* globalApp.value.providerId) !== plan.provider) return undefined;
    const { runtimeVolume, socketPath } = yield* ssh.value.getAgentSocket(plan.id);
    return runtimeVolume !== undefined &&
      (yield* runtimeSshAgentRunning) &&
      (yield* sidecarSocketReachable({ _tag: "unix", path: socketPath }))
      ? runtimeVolume
      : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/**
 * The plan as a start with a working agent gives it. Unless `settled`, a session can still find no
 * agent, and only it has the socket mount. `volume` is what `answeringSidecarVolume` found.
 */
export const projectSshAgentOverlay = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  app: AppRef,
  capabilities: Capabilities,
  volume: string | undefined,
) {
  if (app.kind === "global" || plan.id === "global" || !sshAgentWorkerNeeded(plan))
    return { plan, settled: true };
  if (capabilities.agentSocket === undefined) return { plan: stripSshAgentOverlay(plan), settled: true };
  const knownHosts = yield* hostKnownHostsFile(homedir());
  const overlaid = yield* withSshAgentOverlay(
    plan,
    {
      kind: "ssh",
      socketName: SSH_AGENT_SOCKET_NAME,
      mount: { _tag: "volume", volume: volume ?? "unsettled" },
    },
    knownHosts === undefined
      ? {}
      : { knownHostsFile: knownHosts.path, knownHostsSourceIdentity: knownHosts.sourceIdentity },
  );
  return { plan: overlaid, settled: volume !== undefined };
});

/** Retires the recorded SSH agent relay when the whole desired plan no longer needs one. */
export const retireUnusedSshAgentWorker = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  app: AppRef,
  intent: AgentRelayCleanupIntent,
) {
  if (app.kind === "global" || plan.id === "global" || sshAgentWorkerNeeded(plan)) return;
  const paths = yield* PathsService;
  yield* cleanupAgentRelayState(app, { ...paths.roots, platform: paths.platform }, "ssh", intent);
});
