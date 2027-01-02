import { randomUUID } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import {
  type AgentRelayOptions,
  createAgentRelay,
  makeAgentRelayToken,
} from "@lando/engine/subsystems/ssh-agent/relay";
import {
  AGENT_RELAY_DIRECTORY_MODE,
  AGENT_RELAY_SOCKET_MODE,
  ensureAgentRelayRunRoot,
  sshAgentSessionPaths,
} from "@lando/engine/subsystems/ssh-agent/session";
import {
  AGENT_RELAY_WORKER_PROTOCOL_VERSION,
  type AgentRelayWorkerIdentity,
  AgentRelayWorkerInput,
  AgentRelayWorkerReady,
  createAgentRelayWorkerControl,
} from "@lando/engine/subsystems/ssh-agent/worker-protocol";
import type { RootOverrides } from "@lando/paths";
import { RedactionService, makeRedactionOwner } from "@lando/redaction/service";
import { detachStdioWrites, isStdioRendererIO } from "@lando/renderer/io";
import { mapFailures } from "@lando/sdk/command-result";
import { SshAgentTransportError } from "@lando/sdk/errors";
import { AbsolutePath, AgentSocketUpstream, type AppPlanBase } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { DateTime, Effect, Layer, Match, Option, Schema } from "effect";
import {
  CliInvocation,
  type CliInvocationContext,
  processInvocationContext,
} from "../../runtime/invocation-context";

export interface AgentRelayWorkerOptions {
  readonly platform?: string;
  readonly createRelay?: typeof createAgentRelay;
}

const workerError = (stage: "worker" | "broker" | "bridge") => (cause: unknown) =>
  new SshAgentTransportError({
    message: `Unable to start the agent relay ${stage}.`,
    stage,
    remediation: "Check the agent socket and provider bridge, then restart the app.",
    ...(cause === undefined ? {} : { cause }),
  });

export const scopedAgentRelayWorker = Effect.fn("AgentRelay.scopedWorker")(function* (
  input: AgentRelayWorkerInput,
  options: AgentRelayWorkerOptions = {},
) {
  const roots: RootOverrides = {
    ...(input.paths.userConfRoot === undefined ? {} : { userConfRoot: input.paths.userConfRoot }),
    ...(input.paths.userCacheRoot === undefined ? {} : { userCacheRoot: input.paths.userCacheRoot }),
    ...(input.paths.userDataRoot === undefined ? {} : { userDataRoot: input.paths.userDataRoot }),
    ...(input.paths.systemPluginRoot === undefined ? {} : { systemPluginRoot: input.paths.systemPluginRoot }),
    ...(input.paths.platform === undefined ? {} : { platform: input.paths.platform }),
  };
  const paths = sshAgentSessionPaths(input.app, roots, input.kind);
  const redaction = yield* RedactionService;
  const token = input.delivery === "volume-relay" ? (input.token ?? makeAgentRelayToken()) : undefined;
  yield* redaction.registerValues(token === undefined ? [] : [token]);
  if (input.upstream._tag === "loopback-tcp" && input.upstream.token !== undefined)
    yield* redaction.registerValues([input.upstream.token]);
  const listen: AgentRelayOptions["listen"] = Match.value(input.delivery).pipe(
    Match.when("volume-relay", () => ({
      _tag: "loopback-tcp" as const,
      ...(token === undefined ? {} : { token }),
    })),
    Match.when("guest-bridge", () =>
      (options.platform ?? process.platform) === "win32"
        ? { _tag: "loopback-tcp" as const }
        : {
            _tag: "unix" as const,
            path: join(paths.socketDir, input.socketName),
            mode: AGENT_RELAY_SOCKET_MODE,
          },
    ),
    Match.when("bind-directory", () => ({
      _tag: "unix" as const,
      path: join(paths.socketDir, input.socketName),
      mode: AGENT_RELAY_SOCKET_MODE,
    })),
    Match.exhaustive,
  );
  if (listen._tag === "unix") {
    yield* Effect.tryPromise({
      try: async () => {
        await ensureAgentRelayRunRoot(paths.stateDir);
        await mkdir(paths.socketDir, { recursive: true, mode: AGENT_RELAY_DIRECTORY_MODE });
        await chmod(paths.stateDir, AGENT_RELAY_DIRECTORY_MODE);
        await chmod(paths.socketDir, AGENT_RELAY_DIRECTORY_MODE);
      },
      catch: workerError("broker"),
    });
  }
  const relay = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => (options.createRelay ?? createAgentRelay)({ upstream: input.upstream, listen }),
      catch: workerError("broker"),
    }),
    (handle) => Effect.promise(() => handle.close()),
  );
  const identity: AgentRelayWorkerIdentity = {
    appId: input.app.id,
    appRoot: input.app.root,
    sessionId: randomUUID(),
    kind: input.kind,
    configDigest: input.configDigest,
    protocolVersion: AGENT_RELAY_WORKER_PROTOCOL_VERSION,
    pid: process.pid,
  };
  const mount = yield* Match.value(input.delivery).pipe(
    Match.when("bind-directory", () =>
      Effect.gen(function* () {
        if (relay.address._tag !== "unix" || relay.address.path !== join(paths.socketDir, input.socketName)) {
          return yield* Effect.fail(workerError("broker")(undefined));
        }
        return { _tag: "bind-directory" as const, directory: AbsolutePath.make(paths.socketDir) };
      }),
    ),
    Match.whenOr("guest-bridge", "volume-relay", () =>
      Effect.gen(function* () {
        const registryOption = yield* Effect.serviceOption(RuntimeProviderRegistry);
        if (Option.isNone(registryOption)) {
          return yield* Effect.fail(
            workerError("bridge")(new Error("No runtime provider registry is available.")),
          );
        }
        const registry = registryOption.value;
        const plan: AppPlanBase = {
          ...input.plan,
          name: input.app.id,
          slug: input.app.id,
          root: input.app.root,
          services: {},
          routes: [],
          stores: [],
          fileSync: [],
          extensions: {},
          metadata: { resolvedAt: yield* DateTime.now, source: input.app.root, runtime: 4 },
        };
        const provider = yield* registry.select(plan).pipe(mapFailures(workerError("bridge")));
        const approvedStorage = input.approvedStorage;
        if (approvedStorage !== undefined) {
          const current = yield* provider.readEngineIdentity ?? Effect.succeed(undefined);
          if (provider.id !== plan.provider || current?.fingerprint !== approvedStorage.fingerprint)
            return yield* Effect.fail(
              workerError("bridge")(
                new Error("The selected provider could not prove the approved storage marker."),
              ),
            );
        }
        if (provider.openAgentSocketBridge === undefined)
          return yield* Effect.fail(workerError("bridge")(undefined));
        const upstream = yield* Schema.decodeUnknownEffect(AgentSocketUpstream)({
          ...relay.address,
          ...(token === undefined ? {} : { token }),
        }).pipe(mapFailures(workerError("broker")));
        return yield* withTeardownStorage(
          approvedStorage === undefined
            ? undefined
            : { providerId: plan.provider, identity: approvedStorage },
          provider.openAgentSocketBridge({
            appId: input.plan.id,
            appRoot: input.app.root,
            sessionId: identity.sessionId,
            kind: input.kind,
            upstream,
            socketName: input.socketName,
          }),
        ).pipe(mapFailures(workerError("bridge")));
      }),
    ),
    Match.exhaustive,
  );
  const controlToken = makeAgentRelayToken();
  yield* redaction.registerValues([controlToken]);
  const control = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => createAgentRelayWorkerControl(identity, controlToken),
      catch: workerError("worker"),
    }),
    (handle) => Effect.promise(() => handle.close()),
  );
  return AgentRelayWorkerReady.make({
    _tag: "ready",
    ...identity,
    controlToken,
    controlPort: control.controlPort,
    socketName: input.socketName,
    mount,
  });
});

export const defaultAgentRelayRuntime = async (input: AgentRelayWorkerInput) => {
  await import("../../runtime/bundled-plugins");
  const { makeLandoRuntime } = await import("../../runtime/layer");
  return makeLandoRuntime(
    cliRuntimeOptions({
      bootstrap: "provider",
      cwd: input.app.root,
      plugins: { policy: "discovery" },
      logLevel: "none",
      telemetry: false,
      installSignalHandlers: false,
      config: {
        ...(input.paths.userConfRoot === undefined
          ? {}
          : { userConfRoot: AbsolutePath.make(input.paths.userConfRoot) }),
        ...(input.paths.userDataRoot === undefined
          ? {}
          : { userDataRoot: AbsolutePath.make(input.paths.userDataRoot) }),
        ...(input.paths.userCacheRoot === undefined
          ? {}
          : { userCacheRoot: AbsolutePath.make(input.paths.userCacheRoot) }),
        ...(input.paths.systemPluginRoot === undefined
          ? {}
          : { systemPluginRoot: AbsolutePath.make(input.paths.systemPluginRoot) }),
      },
    }),
  );
};

export const runAgentRelayWorkerProcess = async (
  options: AgentRelayWorkerOptions & {
    readonly context?: CliInvocationContext;
    readonly runtime?: Layer.Layer<RuntimeProviderRegistry, unknown>;
    readonly readInput?: () => Promise<string>;
    readonly loadRuntime?: (
      input: AgentRelayWorkerInput,
    ) =>
      | Layer.Layer<RuntimeProviderRegistry, unknown>
      | Promise<Layer.Layer<RuntimeProviderRegistry, unknown>>;
    readonly until?: Promise<void>;
  } = {},
): Promise<void> => {
  const shutdown = Promise.withResolvers<void>();
  if (options.until !== undefined) void options.until.then(() => shutdown.resolve());
  const onSignal = () => shutdown.resolve();
  const signals: NodeJS.EventEmitter = process;
  signals.once("SIGTERM", onSignal);
  signals.once("SIGINT", onSignal);
  const owner = makeRedactionOwner();
  const context = options.context ?? processInvocationContext();
  const hostEnv = context.env;
  const redactionLayer = Layer.succeed(RedactionService, owner.service);
  try {
    const readInput = options.readInput ?? (() => new Response(context.io.stdin).text());
    const input = await Effect.runPromise(
      Schema.decodeUnknownEffect(Schema.fromJsonString(AgentRelayWorkerInput))(await readInput()).pipe(
        mapFailures(workerError("worker")),
      ),
    );
    await Effect.runPromise(owner.service.registerValues(input.token === undefined ? [] : [input.token]));
    const runtime =
      options.runtime ??
      (input.delivery === "bind-directory"
        ? undefined
        : await (options.loadRuntime ?? defaultAgentRelayRuntime)(input));
    const run = Effect.scoped(
      Effect.gen(function* () {
        const ready = yield* scopedAgentRelayWorker(input, options);
        yield* Effect.sync(() => {
          context.io.writeStdout(`${JSON.stringify(Schema.encodeSync(AgentRelayWorkerReady)(ready))}\n`);
          if (isStdioRendererIO(context.io)) detachStdioWrites();
        });
        yield* Effect.promise(() => shutdown.promise);
      }),
    );
    const withRuntime =
      runtime === undefined ? run : Effect.provide(run, Layer.provide(runtime, redactionLayer));
    await Effect.runPromise(
      withRuntime.pipe(
        Effect.provide(redactionLayer),
        Effect.provideService(CliInvocation, context),
        Effect.raceFirst(Effect.promise(() => shutdown.promise)),
      ),
    );
  } catch (cause) {
    const redactor = await Effect.runPromise(owner.service.forProfile("secrets", { hostEnv }));
    throw new Error(redactor.redactString(String(cause)));
  } finally {
    owner.dispose();
    signals.removeListener("SIGTERM", onSignal);
    signals.removeListener("SIGINT", onSignal);
  }
};
