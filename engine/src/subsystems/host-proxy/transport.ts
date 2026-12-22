import { createServer } from "node:http";
import { RedactionService } from "@lando/redaction/service";

import { type HostProxySocketStaleError, HostProxyTransportUnavailableError } from "@lando/sdk/errors";
import { Effect, type Scope } from "effect";
import { writeHostProxyCredentials } from "./credentials-file.ts";
import { type HostProxyInFlightRequest, makeHostProxyRunLandoHandler } from "./transport-handler.ts";
import { closeHostProxyServer, removeSessionState } from "./transport-lifecycle.ts";
import { listenHostProxyServer } from "./transport-listener.ts";
import {
  DEFAULT_BODY_READ_TIMEOUT_MS,
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_DEPTH,
  type HostProxyRunLandoSession,
  type HostProxyRunLandoSessionOptions,
  checkHostProxySocketPath,
  makeHostProxyToken,
  resolveHostProxyShimArtifact,
  sessionPaths,
} from "./transport-session.ts";
import { installHostProxyShim } from "./transport-shim.ts";
import { HOST_PROXY_WORKER_PROTOCOL_VERSION } from "./worker-records.ts";

export {
  HOST_PROXY_CONTAINER_LANDO,
  HOST_PROXY_CONTAINER_SOCKET,
  HOST_PROXY_TRANSPORT_EXTENSION_KEY,
  hostProxyRunLandoFeature,
  isHostProxyRunLandoEnvName,
  stripHostProxyRunLando,
} from "./transport-feature.ts";
export { cleanupHostProxyRunLandoState } from "./transport-lifecycle.ts";
export { connectHostProxyRunLando, sendHostProxyRunLando } from "./transport-protocol.ts";
export type {
  HostProxyRunLandoSession,
  HostProxyRunLandoSessionOptions,
  HostProxyTransportKind,
} from "./transport-session.ts";
export { hostProxyRunLandoStateDir } from "./transport-session.ts";

export const createHostProxyRunLandoSession = (
  options: HostProxyRunLandoSessionOptions,
): Effect.Effect<
  HostProxyRunLandoSession,
  HostProxySocketStaleError | HostProxyTransportUnavailableError,
  RedactionService
> => {
  const paths = sessionPaths(options);
  let socketOwned = false;
  let stateOwned = false;
  let closePromise: Promise<void> | undefined;
  return Effect.gen(function* () {
    yield* checkHostProxySocketPath(paths);
    const runtimeContext = yield* Effect.context<RedactionService>();
    const sessionId = makeHostProxyToken();
    const token = makeHostProxyToken();
    const controlToken = options.controlToken ?? makeHostProxyToken();
    yield* (yield* RedactionService).registerValues([sessionId, token, controlToken]);
    const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    const bodyReadTimeoutMs = options.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS;
    const shimArtifact = resolveHostProxyShimArtifact(options);
    if (shimArtifact === undefined) {
      return yield* Effect.fail(
        new HostProxyTransportUnavailableError({
          message: "Host-proxy session creation requires a resolved container helper.",
          socketPath: "container-helper",
          remediation: "Resolve the host-proxy eligible container target before starting the session.",
        }),
      );
    }
    const slots = { count: 0 };
    const inFlight = new Set<HostProxyInFlightRequest>();
    const shutdownRef: { current?: () => Promise<void> } = {};

    const session = { appId: options.app.id, sessionId, token, controlToken };
    yield* writeHostProxyCredentials(paths.stateDir, { app: session.appId, session: sessionId, token });
    stateOwned = true;
    yield* installHostProxyShim(shimArtifact, paths.shimPath);
    // Bun enforces `headersTimeout` only when its connection check runs, every 30 s by default.
    const server = createServer(
      {
        headersTimeout: bodyReadTimeoutMs,
        connectionsCheckingInterval: Math.ceil(bodyReadTimeoutMs / 4),
      },
      makeHostProxyRunLandoHandler({
        ...options,
        get mountInfo() {
          return options.mountInfo;
        },
        session,
        control: {
          token: controlToken,
          transport: paths.transport,
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          configDigest: options.configDigest ?? "",
          ...(options.providerId === undefined ? {} : { providerId: options.providerId }),
          ...(options.configure === undefined ? {} : { configure: options.configure }),
          pid: process.pid,
          bridgeState: options.bridgeState ?? (() => "none" as const),
          shutdown: () => shutdownRef.current?.() ?? Promise.resolve(),
        },
        concurrency,
        maxDepth,
        bodyReadTimeoutMs,
        slots,
        inFlight,
        runtimeContext,
      }),
    );

    const listenResult = yield* listenHostProxyServer(server, paths, options);
    socketOwned = listenResult.socketOwned;

    let resolveClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolveClosedPromise) => {
      resolveClosed = resolveClosedPromise;
    });
    const close = async () => {
      closePromise ??= closeHostProxyServer(server, paths, inFlight).finally(resolveClosed);
      await closePromise;
    };
    shutdownRef.current = close;

    return {
      ...session,
      ...(paths.socketPath === undefined ? {} : { socketPath: paths.socketPath }),
      ...(listenResult.url === undefined ? {} : { url: listenResult.url }),
      ...(listenResult.containerUrl === undefined ? {} : { containerUrl: listenResult.containerUrl }),
      shimPath: paths.shimPath,
      transport: paths.transport,
      close,
      closed,
    };
  }).pipe(
    Effect.catch((failure) =>
      (stateOwned ? removeSessionState(paths, socketOwned) : Effect.void).pipe(
        Effect.catch(() => Effect.void),
        Effect.andThen(Effect.fail(failure)),
      ),
    ),
  );
};

export const scopedHostProxyRunLandoSession = (
  options: HostProxyRunLandoSessionOptions,
): Effect.Effect<
  HostProxyRunLandoSession,
  HostProxySocketStaleError | HostProxyTransportUnavailableError,
  RedactionService | Scope.Scope
> =>
  Effect.acquireRelease(createHostProxyRunLandoSession(options), (session) =>
    Effect.promise(() => session.close()),
  );
