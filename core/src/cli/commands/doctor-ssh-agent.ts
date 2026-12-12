import { homedir } from "node:os";
import { loadUserLandofile } from "@lando/engine/landofile/app-resolution";
import { providerCapabilities } from "@lando/engine/planner/capability-source";
import { hostProviderId } from "@lando/engine/providers/host-provider";
import { resolveSshAgentIntent } from "@lando/engine/subsystems/ssh/intent";
import { probeSshAgent } from "@lando/engine/subsystems/ssh-agent/agent-probe";
import {
  type HostAgentDiscoveryOptions,
  discoverHostSshAgent,
  hostSshAgentSourceLabel,
} from "@lando/engine/subsystems/ssh-agent/host-agent-discovery";
import {
  awaitRuntimeSshAgent,
  runtimeSshAgentReady,
  sidecarSocketCheck,
} from "@lando/engine/subsystems/ssh-agent/session";
import { SshAgentUnavailableError, causeMessage } from "@lando/sdk/errors";
import { AppId, type GlobalConfig, type ProviderCapabilities } from "@lando/sdk/schema";
import {
  ConfigService,
  GlobalAppService,
  LandofileService,
  type PathsService,
  type ProcessRunner,
  RuntimeProviderRegistry,
  type SshService,
} from "@lando/sdk/services";
import { type Context, Effect, Option, Result } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import type { DoctorFinding, SshAgentPostureDetails } from "./doctor-contract";
import { gpgAgentPostureDetail } from "./doctor-gpg-agent";
import { SSH_SPEC } from "./doctor-subsystem-checks";
import { resolveSecretsRedactor } from "./secrets-redactor";

type Details = typeof SshAgentPostureDetails.Type;

export interface SshAgentDoctorOptions {
  readonly globalConfig?: Pick<GlobalConfig, "sshAgent" | "gpgAgent"> | undefined;
  readonly gpgRunner?: Pick<Context.Service.Shape<typeof ProcessRunner>, "run">;
  readonly platform?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly discovery?: Partial<Pick<HostAgentDiscoveryOptions, "home" | "exists" | "runGpgconf">>;
  readonly capabilities?: Pick<ProviderCapabilities, "agentSocket">;
  readonly probe?: typeof probeSshAgent;
}

export const sshAgentPostureCheck = Effect.fnUntraced(function* (
  input: SshAgentDoctorOptions & {
    readonly sshService: Context.Service.Shape<typeof SshService>;
    readonly fix?: boolean;
    readonly idleProvider?: string;
  },
): Effect.fn.Return<DoctorFinding, never, PathsService> {
  const config = yield* Effect.serviceOption(ConfigService);
  const sshAgent =
    input.globalConfig === undefined && Option.isSome(config)
      ? yield* config.value.get("sshAgent").pipe(Effect.catch(() => Effect.succeed(undefined)))
      : input.globalConfig?.sshAgent;
  const landofiles = yield* Effect.serviceOption(LandofileService);
  const landofile = Option.isSome(landofiles)
    ? yield* loadUserLandofile(landofiles.value).pipe(Effect.catch(() => Effect.succeed(undefined)))
    : undefined;
  const intent = resolveSshAgentIntent({
    landofile: landofile?.document ?? {},
    globalConfig: sshAgent === undefined ? undefined : { sshAgent },
  });
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  const capabilities =
    input.capabilities ??
    (Option.isSome(registry)
      ? yield* Effect.flatMap(
          Effect.map(hostProviderId, (host) => landofile?.document.provider ?? host),
          (provider) => providerCapabilities("available", provider),
        ).pipe(
          Effect.provideService(RuntimeProviderRegistry, registry.value),
          Effect.catch(() => Effect.succeed(undefined)),
        )
      : undefined);
  let delivery: Details["delivery"] = capabilities?.agentSocket?.delivery ?? "none";
  let runtimeVolume: string | undefined;
  let waitAfterSetup = false;
  let readinessDetail: string | undefined;
  let sidecarReadyAfterRepair = true;
  const probeAgent = (upstream: Parameters<typeof probeSshAgent>[0]) =>
    Effect.tryPromise({
      try: () => (input.probe ?? probeSshAgent)(upstream, { timeoutMs: 1_000 }),
      catch: (cause: unknown) => cause,
    });
  const inspect: Effect.Effect<Details["upstream"], never, PathsService> = Effect.gen(function* () {
    switch (intent.mode) {
      case "sidecar": {
        if (input.idleProvider !== undefined) return { source: "sidecar" as const, reachable: false };
        const socket = yield* input.sshService.getAgentSocket(AppId.make("global"));
        const provider =
          socket.runtimeVolume !== undefined && Option.isSome(registry)
            ? yield* registry.value.select(landofile?.document.provider)
            : undefined;
        const globalApp = yield* Effect.serviceOption(GlobalAppService);
        const globalProvider = Option.isSome(globalApp) ? yield* globalApp.value.providerId : undefined;
        if (
          globalProvider !== undefined &&
          provider?.id === globalProvider &&
          socket.runtimeVolume !== undefined
        ) {
          delivery = "runtime-volume";
          runtimeVolume = socket.runtimeVolume;
          const readiness = waitAfterSetup ? yield* awaitRuntimeSshAgent() : undefined;
          readinessDetail = readiness?.detail;
          return {
            source: "sidecar" as const,
            reachable: readiness === undefined ? yield* runtimeSshAgentReady : readiness.state === "ready",
          };
        }
        const upstream = { _tag: "unix" as const, path: socket.socketPath };
        if (waitAfterSetup && input.sshService.id === "sidecar") {
          const readiness = yield* awaitRuntimeSshAgent(sidecarSocketCheck(upstream, input.probe));
          sidecarReadyAfterRepair = readiness.state === "ready";
          readinessDetail = readiness.detail;
        }
        const probed = yield* Effect.result(probeAgent(upstream));
        if (waitAfterSetup && probed._tag === "Failure") readinessDetail = causeMessage(probed.failure);
        return {
          source: "sidecar" as const,
          reachable: probed._tag === "Success",
          ...(probed._tag === "Success" ? { identities: probed.success.identities } : {}),
        } satisfies Details["upstream"];
      }
      case "host": {
        const discovered = yield* discoverHostSshAgent({
          platform: input.platform ?? process.platform,
          env: input.env ?? (yield* CliInvocation).env,
          home: input.discovery?.home ?? homedir(),
          ...(intent.socket === undefined ? {} : { explicitSocket: intent.socket }),
          ...(input.discovery?.exists === undefined ? {} : { exists: input.discovery.exists }),
          ...(input.discovery?.runGpgconf === undefined ? {} : { runGpgconf: input.discovery.runGpgconf }),
          gpgTimeoutMs: 1_000,
          probeTimeoutMs: 1_000,
          probe: probeAgent,
        });
        return {
          source: discovered.upstream.source,
          reachable: true,
          identities: discovered.identities,
          ...(discovered.danglingEnvSocket === undefined
            ? {}
            : { danglingEnvSocket: discovered.danglingEnvSocket }),
        } satisfies Details["upstream"];
      }
      default:
        return intent.mode satisfies never;
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        source: intent.mode === "sidecar" ? "sidecar" : "none",
        reachable: false,
        ...(error instanceof SshAgentUnavailableError
          ? {
              reason: error.reason,
              ...(error.socketPath === undefined ? {} : { socketPath: error.socketPath }),
            }
          : {}),
      } satisfies Details["upstream"]),
    ),
  );
  let upstream = yield* inspect;
  const fixContext: Record<string, string> = {};
  const sidecarSkipped = intent.mode === "sidecar" && input.idleProvider !== undefined;
  if (input.fix && !sidecarSkipped && (!upstream.reachable || delivery === "none")) {
    switch (intent.mode) {
      case "host":
        fixContext.fixOutcome = "skipped-manual";
        break;
      case "sidecar": {
        const setup = yield* Effect.result(input.sshService.setup({ force: false }));
        if (Result.isSuccess(setup)) {
          waitAfterSetup = true;
          upstream = yield* inspect;
        }
        const recovered =
          Result.isSuccess(setup) && sidecarReadyAfterRepair && upstream.reachable && delivery !== "none";
        fixContext.fixOutcome = recovered ? "recovered" : "failed";
        fixContext.fixCommand = "ssh.setup";
        fixContext.fixExitCode = recovered ? "0" : "1";
        if (!recovered) {
          const { redact } = yield* resolveSecretsRedactor({
            sourceEnv: input.env ?? (yield* CliInvocation).env,
          });
          fixContext.fixError = redact(
            Result.isFailure(setup)
              ? setup.failure.message
              : `SSH agent forwarding remains degraded after setup.${readinessDetail === undefined ? "" : ` Last probe failure: ${readinessDetail}`}`,
          );
        }
        break;
      }
      default:
        intent.mode satisfies never;
    }
  }
  const ready = sidecarReadyAfterRepair && upstream.reachable && delivery !== "none";
  const recovery = intent.mode === "sidecar" ? "automatic" : "manual";
  const danglingEnvNote =
    upstream.danglingEnvSocket === undefined || upstream.source === "sidecar" || upstream.source === "none"
      ? {}
      : {
          danglingEnvSocket: upstream.danglingEnvSocket,
          note: `SSH_AUTH_SOCK points at a socket that no longer exists; using the ${hostSshAgentSourceLabel(upstream.source)} agent instead.`,
        };
  const hostSolution =
    upstream.reason === "env-socket-dangling"
      ? "The shell's agent socket points at one that no longer exists (common after VS Code or SSH reconnects). Open a new terminal, then restart the app. Select a provider with agentSocket delivery; host forwarding fails closed when unavailable."
      : "Start your SSH agent and set sshAgent.socket or SSH_AUTH_SOCK to its socket path. Select a provider with agentSocket delivery; host forwarding fails closed when unavailable.";
  const securityPosture: "sidecar-managed-keys" | "host-signatures" | "host-win32-loopback" =
    intent.mode === "sidecar"
      ? "sidecar-managed-keys"
      : (input.platform ?? process.platform) === "win32" && delivery === "guest-bridge"
        ? "host-win32-loopback"
        : "host-signatures";
  const security = ((): string => {
    switch (securityPosture) {
      case "sidecar-managed-keys":
        return "The sidecar loads unencrypted keys from ~/.ssh into a Lando-managed agent that opted-in services can use.";
      case "host-signatures":
        return "Services that opt in can request signatures from your host agent and private keys stay on the host.";
      case "host-win32-loopback":
        return "Services that opt in can request signatures from your host agent and private keys stay on the host. The host relay listens on a loopback TCP port without a token, so any local account on that Windows host can use it while the app runs.";
      default:
        return securityPosture satisfies never;
    }
  })();
  const configuredGpg =
    input.globalConfig === undefined && Option.isSome(config)
      ? yield* config.value.get("gpgAgent").pipe(Effect.catch(() => Effect.succeed(undefined)))
      : input.globalConfig?.gpgAgent;
  const gpg = yield* gpgAgentPostureDetail({
    landofile: landofile?.document ?? {},
    ...(configuredGpg === undefined ? {} : { globalGpg: configuredGpg }),
    ...(input.gpgRunner === undefined ? {} : { runner: input.gpgRunner }),
    ...(input.discovery?.exists === undefined ? {} : { exists: input.discovery.exists }),
  });
  return {
    name: "ssh",
    status: ready ? "pass" : "warn",
    severity: ready ? "info" : "warn",
    recovery,
    context: {
      subsystem: "ssh",
      ...(sidecarSkipped ? { sidecarSkipped: "true", runtimeStatus: "idle" } : {}),
      subsystemId: intent.mode === "sidecar" ? input.sshService.id : "host",
      ready: String(ready),
      state: ready ? "ready" : "degraded",
      mode: intent.mode,
      upstreamSource: upstream.source,
      upstreamReachable: String(upstream.reachable),
      ...(upstream.identities === undefined ? {} : { identities: String(upstream.identities) }),
      ...(upstream.reason === undefined ? {} : { reason: upstream.reason }),
      ...(upstream.socketPath === undefined ? {} : { socketPath: upstream.socketPath }),
      ...danglingEnvNote,
      delivery,
      ...(runtimeVolume === undefined ? {} : { runtimeVolume }),
      securityPosture,
      security,
      ...fixContext,
    },
    details: {
      mode: intent.mode,
      upstream,
      delivery,
      security,
      ...(runtimeVolume === undefined ? {} : { runtimeVolume }),
      ...(gpg === undefined ? {} : { gpg }),
    },
    solutions: ready
      ? []
      : [
          {
            kind: input.fix ? "manual" : recovery,
            description:
              intent.mode === "host"
                ? hostSolution
                : `${input.fix ? SSH_SPEC.manualRemediation : SSH_SPEC.automaticRemediation} Select a provider with agentSocket delivery if delivery is none. Sidecar forwarding is best-effort.`,
            ...(intent.mode === "sidecar"
              ? { command: input.fix ? "lando setup" : "lando doctor --fix" }
              : {}),
          },
        ],
  };
});
