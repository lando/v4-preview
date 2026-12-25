import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import {
  GpgAgentTransportError,
  GpgAgentUnavailableError,
  type SshAgentTransportError,
} from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type AppRef,
  GPG_AGENT_SOCKET_NAME,
  type ProviderCapabilities,
} from "@lando/sdk/schema";
import { PathsService, ProcessRunner, type RuntimeProviderShape } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, type Scope } from "effect";
import { type GpgAgentDiscoveryOptions, discoverHostGpgAgent } from "../subsystems/gpg-agent/discovery.ts";
import type { GpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import { exportPublicKeyring } from "../subsystems/gpg-agent/keyring.ts";
import { gpgAgentEligibleServices, withGpgAgentOverlay } from "../subsystems/gpg-agent/overlay.ts";
import { cleanupAgentRelayState } from "../subsystems/ssh-agent/cleanup.ts";
import {
  type DetachedAgentRelayWorkerOptions,
  startDetachedAgentRelayWorker,
} from "../subsystems/ssh-agent/detached-worker.ts";
import { AGENT_RELAY_KEYRING_DIRECTORY, type AgentRelaySession } from "../subsystems/ssh-agent/session.ts";
import type { AgentRelayCleanupIntent } from "../subsystems/ssh-agent/worker-state.ts";
import { type PublishSession, withRetainedSession } from "./retained-session.ts";

type Capabilities = Pick<ProviderCapabilities, "agentSocket">;
type AgentError = GpgAgentUnavailableError | GpgAgentTransportError;

const gpgTransportError = (cause: SshAgentTransportError) =>
  new GpgAgentTransportError({
    message: cause.message,
    stage: cause.stage,
    remediation: cause.remediation,
    cause,
  });

interface GpgAgentSession {
  readonly session: AgentRelaySession;
  readonly keyringDir: string;
}

export interface GpgAgentSessionOptions {
  readonly managed?: { readonly scope: Scope.Scope };
  readonly spawnWorker?: DetachedAgentRelayWorkerOptions["spawnWorker"];
  readonly discovery?: Pick<GpgAgentDiscoveryOptions, "inspectPath" | "probeRestricted">;
}

const missingGnuPg = () =>
  new GpgAgentUnavailableError({
    message: "GnuPG is not available to forward the agent.",
    reason: "gpg-missing",
    remediation:
      "Install GnuPG, run `gpgconf --launch gpg-agent`, and set gpgAgent.socket to the restricted extra socket if needed.",
  });

export const validateGpgAgentSocketCapability = (capabilities: Capabilities) =>
  capabilities.agentSocket === undefined
    ? Effect.fail(
        new GpgAgentUnavailableError({
          message: "The provider cannot forward a GPG agent.",
          reason: "capability-missing",
          remediation: "Select a provider that advertises agentSocket delivery, or disable gpgAgent.forward.",
        }),
      )
    : Effect.succeed(capabilities.agentSocket.delivery);

const gpgAgentWorkerNeeded = (plan: AppPlanBase, intent: Pick<GpgAgentIntent, "forward">): boolean =>
  intent.forward !== false && gpgAgentEligibleServices(plan).length > 0;

const agentKeyringDir = (paths: typeof PathsService.Service, plan: AppPlanBase) =>
  join(paths.agentRelayRunDir("gpg", plan.id, plan.root), AGENT_RELAY_KEYRING_DIRECTORY);

export const startGpgAgentSession = Effect.fnUntraced(function* (
  plan: AppPlan,
  app: AppRef,
  capabilities: Capabilities,
  intent: GpgAgentIntent,
  options: GpgAgentSessionOptions = {},
) {
  const delivery = yield* validateGpgAgentSocketCapability(capabilities);
  const paths = yield* PathsService;
  const runnerOption = yield* Effect.serviceOption(ProcessRunner);
  if (Option.isNone(runnerOption)) return yield* Effect.fail(missingGnuPg());
  const runner = runnerOption.value;
  const upstream = yield* discoverHostGpgAgent({
    runner,
    ...(intent.socket === undefined ? {} : { explicitSocket: intent.socket }),
    launch: true,
    ...options.discovery,
  });
  const privateFileAccess = yield* PrivateFileAccessService;
  const keyringDir = agentKeyringDir(paths, plan);
  return yield* withRetainedSession(
    (publish: PublishSession<AgentRelaySession>) =>
      startDetachedAgentRelayWorker({
        publish,
        app,
        plan,
        upstream: { _tag: "unix", path: upstream.path },
        delivery,
        kind: "gpg",
        socketName: GPG_AGENT_SOCKET_NAME,
        paths: { ...paths.roots, platform: paths.platform },
        privateFileAccess,
        ...(options.spawnWorker === undefined ? {} : { spawnWorker: options.spawnWorker }),
      }).pipe(mapFailures(gpgTransportError)),
    (session) =>
      exportPublicKeyring({ runner, destDir: keyringDir }).pipe(
        Effect.as({ session, keyringDir } satisfies GpgAgentSession),
      ),
    {
      close: (session) => Effect.promise(() => session.close()),
      ...(options.managed === undefined ? {} : { scope: options.managed.scope }),
    },
  );
});

/** Seeds GNUPGHOME from the forwarded keyring and links the agent socket; needs gpg in the image. */
export const GPG_HOME_SEED_SCRIPT =
  'set -e; command -v gpg >/dev/null 2>&1 || { echo "lando.gpg-agent needs gpg in the service image" >&2; exit 1; }; mkdir -p -m 700 "$GNUPGHOME"; cp "$LANDO_GPG_KEYRING/pubring.gpg" "$GNUPGHOME/pubring.gpg"; gpg --batch --import-ownertrust "$LANDO_GPG_KEYRING/otrust.txt"; ln -sf "$LANDO_GPG_AGENT_SOCKET" "$GNUPGHOME/S.gpg-agent"';

/** Seeds each opted-in service's GNUPGHOME from the mounted public keyring and links the relayed agent socket. */
const prepareGpgHome = (plan: AppPlanBase, exec: RuntimeProviderShape["exec"]) =>
  Effect.forEach(
    gpgAgentEligibleServices(plan),
    (service) => {
      const failure = () =>
        new GpgAgentTransportError({
          message: `Unable to prepare the GPG home for service ${service.name}.`,
          stage: "worker",
          remediation:
            "Install gpg in the service image, ensure the service user can write GNUPGHOME, and retry start.",
        });
      return exec(
        { app: plan.id, service: service.name },
        {
          command: ["sh", "-c", GPG_HOME_SEED_SCRIPT],
          raw: true,
        },
      ).pipe(
        mapFailures(failure),
        Effect.flatMap((result) => (result.exitCode === 0 ? Effect.void : Effect.fail(failure()))),
      );
    },
    { discard: true },
  );

export const withStartedGpgAgent = Effect.fnUntraced(function* <A, E, R>(
  plan: AppPlan,
  app: AppRef,
  capabilities: Capabilities,
  intent: GpgAgentIntent,
  options: {
    readonly exec: RuntimeProviderShape["exec"];
    readonly managed?: { readonly scope: Scope.Scope };
    /**
     * `prepareGpgHome` must run right after the provider applies the overlaid plan.
     * A failed seed leaves the applied app and its agent owned for the next start.
     */
    readonly use: (
      plan: AppPlan,
      prepareGpgHome: (applied: AppPlanBase) => Effect.Effect<void, GpgAgentTransportError>,
    ) => Effect.Effect<A, E, R>;
    readonly startSession?: () => Effect.Effect<GpgAgentSession, AgentError>;
  },
): Effect.fn.Return<A, E | AgentError, R | PathsService | PrivateFileAccessService> {
  if (app.kind === "global" || plan.id === "global" || !gpgAgentWorkerNeeded(plan, intent)) {
    return yield* options.use(plan, () => Effect.void);
  }
  const { startSession } = options;
  const agent = yield* startSession === undefined
    ? startGpgAgentSession(plan, app, capabilities, intent, {
        ...(options.managed === undefined ? {} : { managed: options.managed }),
      })
    : withRetainedSession(
        (publish: PublishSession<GpgAgentSession>) => startSession().pipe(Effect.tap(publish)),
        Effect.succeed,
        {
          close: (agent) => Effect.promise(() => agent.session.close()),
          ...(options.managed === undefined ? {} : { scope: options.managed.scope }),
        },
      );
  return yield* options.use(yield* withGpgAgentOverlay(plan, agent.session, agent.keyringDir), (applied) =>
    prepareGpgHome(applied, options.exec),
  );
});

/** The plan as a start gives it, except the socket mount that only a session has. */
export const projectGpgAgentOverlay = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  app: AppRef,
  intent: GpgAgentIntent,
) {
  if (app.kind === "global" || plan.id === "global" || !gpgAgentWorkerNeeded(plan, intent)) return plan;
  const paths = yield* PathsService;
  return yield* withGpgAgentOverlay(
    plan,
    { kind: "gpg", socketName: GPG_AGENT_SOCKET_NAME, mount: { _tag: "volume", volume: "unsettled" } },
    agentKeyringDir(paths, plan),
  );
});

/** Retires the recorded GPG agent relay when the whole desired plan no longer needs one. */
export const retireUnusedGpgAgentWorker = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  app: AppRef,
  forwarding: Pick<GpgAgentIntent, "forward">,
  intent: AgentRelayCleanupIntent,
) {
  if (app.kind === "global" || plan.id === "global" || gpgAgentWorkerNeeded(plan, forwarding)) return;
  const paths = yield* PathsService;
  yield* cleanupAgentRelayState(app, { ...paths.roots, platform: paths.platform }, "gpg", intent);
});
