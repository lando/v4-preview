import { type NetConnectOpts, createConnection, isIP } from "node:net";
import type { ConnectionOptions } from "node:tls";
import {
  dockerApiEndpointKey,
  dockerHttpBaseUrl,
  explicitDockerApiPrefixFromHost,
  normalizeNamedPipePath,
} from "@lando/sdk/engine-placement";
import {
  ProviderCapabilityError,
  type ProviderInternalError,
  type ProviderUnavailableError,
} from "@lando/sdk/errors";
import { Effect, Redacted } from "effect";
import type {
  DockerFeatureApiVersion,
  EngineApiClient,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "../engine-api.ts";
import { engineByteStream } from "../engine-byte-stream.ts";
import { apiResponseFailure, engineApiFailure } from "../engine-errors.ts";
import { tryParseJson } from "../engine-json.ts";
import { ENGINE_PING_REQUEST, makeEngineLiveness, whileEngineAnswers } from "../engine-liveness.ts";
import { redactString, redactorFor } from "../redact.ts";
import {
  type SocketHttpClient,
  type SocketHttpConnection,
  connectSocket,
  makeSocketHttpClient,
  socketHttpConnection,
} from "../transport.ts";
import {
  type ResolvedDockerApiPrefix,
  isDockerApiPrefixFailure,
  isDockerWaitRequest,
  learnDockerApiPrefix,
  peekDockerApiPrefix,
  peekDockerDaemonApiVersion,
  resolveInitialDockerApiPrefix,
  resolvedPrefix,
  runDockerApiPrefixFlight,
} from "./api-prefix.ts";
import {
  DOCKER_API_PREFIX,
  type DockerApiNegotiationFail,
  dockerApiVersionFromPrefix,
  dockerApiVersionUnavailable,
  dockerRequestPrefix,
} from "./api-version.ts";
import { type DockerTlsMaterial, dockerTlsFailure, openTlsConnection } from "./tls.ts";

export { resetDockerApiPrefixCache } from "./api-prefix.ts";
export { DOCKER_API_PREFIX, isDockerApiVersionError } from "./api-version.ts";

export interface DockerApiClient extends EngineApiClient {
  /**
   * The API version a request needing these feature floors would use now, from this endpoint's
   * negotiation and advertised version. Undefined until the endpoint has answered, or when the
   * version in use is unversioned. Capability declarations and requests share this selection.
   */
  readonly requestApiVersion?: (wanted: ReadonlyArray<DockerFeatureApiVersion>) => string | undefined;
}
export type DockerHttpRequest = EngineHttpRequest;
export type DockerHttpResponse = EngineHttpResponse;

/**
 * How a client reaches a Docker engine. The endpoint resolver decides it and the client never
 * re-derives it from the host's scheme: a Unix socket or named pipe, unencrypted TCP, TLS verified
 * against the system CA roots, or TLS verified against the endpoint's CA with a client certificate.
 */
export type DockerTransport =
  | { readonly kind: "socket" }
  | { readonly kind: "plain" }
  | { readonly kind: "system-ca" }
  | { readonly kind: "tls-material"; readonly material: DockerTlsMaterial };

export type DockerTcpTransport = Exclude<DockerTransport, { readonly kind: "socket" }>;

/** A resolved engine endpoint: `host` addresses the engine and `transport` decides how to connect. */
export interface DockerClientEndpoint {
  readonly host: string;
  readonly transport: DockerTransport;
}

export interface DockerApiClientOptions {
  /** Invocation environment for API-version negotiation; the transport is resolved before construction. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const tlsMaterialOf = (transport: DockerTcpTransport): DockerTlsMaterial | undefined =>
  transport.kind === "tls-material" ? transport.material : undefined;

interface DockerPrefixSession {
  readonly endpointKey: string;
  readonly explicitPrefix?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const parseInfoJson = (response: DockerHttpResponse, ctx: ProviderErrorContext) =>
  response.body.length === 0
    ? Effect.succeed({})
    : tryParseJson(
        response.body,
        (cause) =>
          new ProviderCapabilityError({
            providerId: ctx.providerId,
            operation: "capabilities",
            message: "Docker API returned malformed info JSON.",
            capability: "docker-info",
            requiredValue: "valid JSON Docker info response",
            actualValue: redactString(response.body, redactorFor(ctx)),
            cause,
            remediation:
              "Choose a provider that supports `docker-info`, or remove that requirement from the app.",
          }),
      );

const fetchDockerInfo = Effect.fnUntraced(function* (
  request: NonNullable<DockerApiClient["request"]>,
  ctx: ProviderErrorContext,
) {
  const response = yield* request({ method: "GET", path: "/info" });
  if (response.status < 200 || response.status >= 300) {
    return yield* Effect.fail(
      apiResponseFailure(ctx, "capabilities", response, `Docker info failed with HTTP ${response.status}.`),
    );
  }
  return yield* parseInfoJson(response, ctx);
});

const combinedAbortSignal = (explicit: AbortSignal | undefined, effect: AbortSignal): AbortSignal =>
  explicit === undefined ? effect : AbortSignal.any([explicit, effect]);

const dockerApiFailure =
  (ctx: ProviderErrorContext) =>
  (request: DockerHttpRequest, cause: unknown): ProviderUnavailableError | ProviderInternalError =>
    engineApiFailure(ctx, "docker-api", request, cause);

const throwIfNegotiationFailed = (
  ctx: ProviderErrorContext,
  resolved: ResolvedDockerApiPrefix | DockerApiNegotiationFail,
): ResolvedDockerApiPrefix => {
  if (isDockerApiPrefixFailure(resolved)) throw dockerApiVersionUnavailable(ctx, resolved);
  return resolved;
};

const initialPrefix = (session: DockerPrefixSession, ctx: ProviderErrorContext): ResolvedDockerApiPrefix =>
  throwIfNegotiationFailed(
    ctx,
    resolveInitialDockerApiPrefix({
      endpointKey: session.endpointKey,
      preferredPrefix: DOCKER_API_PREFIX,
      ...(session.explicitPrefix === undefined ? {} : { explicitPrefix: session.explicitPrefix }),
      ...(session.env === undefined ? {} : { env: session.env }),
    }),
  );

const requestPrefix = (
  session: DockerPrefixSession,
  input: Pick<DockerHttpRequest, "minimumApiVersions">,
  prefix: string,
): string => {
  const source = peekDockerApiPrefix(session.endpointKey)?.source;
  return dockerRequestPrefix({
    prefix,
    pinned: source === "explicit" || source === "env",
    advertised: peekDockerDaemonApiVersion(session.endpointKey),
    wanted: input.minimumApiVersions ?? [],
  });
};

const requestApiVersionFor =
  (session: DockerPrefixSession) =>
  (wanted: ReadonlyArray<DockerFeatureApiVersion>): string | undefined => {
    const current = peekDockerApiPrefix(session.endpointKey);
    return current === undefined
      ? undefined
      : dockerApiVersionFromPrefix(requestPrefix(session, { minimumApiVersions: wanted }, current.prefix));
  };

const learnFromResponse = (
  session: DockerPrefixSession,
  used: ResolvedDockerApiPrefix,
  response: Pick<DockerHttpResponse, "status" | "body" | "headers">,
  ctx: ProviderErrorContext,
) => {
  const learned = learnDockerApiPrefix({
    endpointKey: session.endpointKey,
    usedPrefix: used.prefix,
    usedSource: used.source,
    status: response.status,
    body: response.body,
    ...(response.headers === undefined ? {} : { headers: response.headers }),
  });
  if (learned.failure !== undefined) throw dockerApiVersionUnavailable(ctx, learned.failure);
  return learned;
};

const prefixSessionForHost = (
  dockerHost: string,
  options?: DockerApiClientOptions,
  explicitPrefix = explicitDockerApiPrefixFromHost(dockerHost),
): DockerPrefixSession => ({
  endpointKey: dockerApiEndpointKey(dockerHost),
  ...(explicitPrefix === undefined ? {} : { explicitPrefix }),
  ...(options?.env === undefined ? {} : { env: options.env }),
});

const openSocket = async (
  target: NetConnectOpts,
  signal: AbortSignal | undefined,
): Promise<SocketHttpConnection> => {
  const socket = createConnection(target);
  await connectSocket(socket, signal);
  return socketHttpConnection(socket);
};

/** Transport for a Docker engine on a Unix socket or a Windows named pipe. */
export const makeSocketTransportClient = (
  path: string,
  connect?: (path: string) => Promise<SocketHttpConnection>,
  apiPrefix: string = DOCKER_API_PREFIX,
) =>
  makeSocketHttpClient({
    apiPrefix,
    operation: "docker-api",
    connect: (signal) => (connect === undefined ? openSocket({ path }, signal) : connect(path)),
  });

/**
 * TCP transport for a Docker engine. The transport alone decides whether TLS is used, and TLS is
 * always verified: against the endpoint's CA for `tls-material`, else the system CA roots. No
 * environment variable can turn verification off; endpoint policy (which material, or refusal) is
 * resolved before this client is constructed.
 */
export const makeTcpTransportClient = (
  baseUrl: string,
  transport: DockerTcpTransport,
  connect?: (target: ConnectionOptions) => Promise<SocketHttpConnection>,
  apiPrefix?: string,
) => {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Docker TCP transport cannot connect to a ${parsed.protocol}// endpoint.`);
  }
  const tls = tlsMaterialOf(transport);
  const fromPath = parsed.pathname.replace(/\/+$/u, "");
  return makeSocketHttpClient({
    apiPrefix: apiPrefix ?? (fromPath === "" ? DOCKER_API_PREFIX : fromPath),
    operation: "docker-api",
    hostHeader: parsed.host,
    connect: async (signal) => {
      // URL reports a scheme's default port as empty, so `http://host:80` keeps 80 over TLS.
      const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
      // URL keeps the brackets of an IPv6 literal, which a socket address must not have.
      const hostname = parsed.hostname.replace(/^\[(.*)\]$/u, "$1");
      const address = { host: hostname, port };
      if (transport.kind === "plain") {
        if (connect !== undefined) return connect(address);
        return openSocket(address, signal);
      }
      const target: ConnectionOptions = {
        ...address,
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        rejectUnauthorized: true,
        ...(tls === undefined ? {} : { ca: tls.ca, cert: tls.cert, key: Redacted.value(tls.key) }),
      };
      if (connect !== undefined) return connect(target);
      return openTlsConnection(target, signal);
    },
  });
};

const sendAndLearn = async (
  session: DockerPrefixSession,
  used: ResolvedDockerApiPrefix,
  ctx: ProviderErrorContext,
  send: (prefix: string) => Promise<DockerHttpResponse>,
  retry = true,
): Promise<DockerHttpResponse> => {
  const response = await send(used.prefix);
  const learned = learnFromResponse(session, used, response, ctx);
  if (!retry || !learned.retry) return response;
  const retriedUsed = resolvedPrefix(learned.prefix, "negotiated");
  const retried = await send(learned.prefix);
  learnFromResponse(session, retriedUsed, retried, ctx);
  return retried;
};

/** Short GET used only to settle an unresolved preferred prefix before arming a long request. */
const PREFIX_SETTLE_REQUEST: DockerHttpRequest = { method: "GET", path: "/info" };

const settlePreferredPrefix = async (
  session: DockerPrefixSession,
  ctx: ProviderErrorContext,
  signal: AbortSignal,
  send: (prefix: string, request: DockerHttpRequest) => Promise<DockerHttpResponse>,
): Promise<ResolvedDockerApiPrefix> => {
  const used = initialPrefix(session, ctx);
  if (used.source !== "preferred") return used;
  return runDockerApiPrefixFlight(
    session.endpointKey,
    async () => {
      const current = initialPrefix(session, ctx);
      if (current.source !== "preferred") return current;
      await sendAndLearn(session, current, ctx, (prefix) =>
        send(prefix, { ...PREFIX_SETTLE_REQUEST, signal }),
      );
      return initialPrefix(session, ctx);
    },
    async () => initialPrefix(session, ctx),
    signal,
  );
};

/**
 * Negotiate the API prefix for a request. Long-lived wait POSTs settle first with a short probe so
 * they never hold the single-flight for their whole body; ordinary requests keep the existing flight.
 */
const requestWithNegotiatedPrefix = async (
  session: DockerPrefixSession,
  ctx: ProviderErrorContext,
  input: DockerHttpRequest & { readonly signal: AbortSignal },
  send: (prefix: string, request: DockerHttpRequest) => Promise<DockerHttpResponse>,
): Promise<DockerHttpResponse> => {
  const dispatch = (used: ResolvedDockerApiPrefix) =>
    sendAndLearn(session, used, ctx, (prefix) => send(prefix, input), input.retryApiVersion !== false);
  // A checked write must not wait for another request's prefix flight before dispatch.
  if (input.retryApiVersion === false) return dispatch(initialPrefix(session, ctx));
  if (isDockerWaitRequest(input)) {
    const settled = await settlePreferredPrefix(session, ctx, input.signal, send);
    return dispatch(settled);
  }
  const used = initialPrefix(session, ctx);
  if (used.source !== "preferred") return dispatch(used);
  return runDockerApiPrefixFlight(
    session.endpointKey,
    () => dispatch(used),
    () => dispatch(initialPrefix(session, ctx)),
    input.signal,
  );
};

/**
 * Assembles every Docker client, whatever its transport: `request` and `stream` here are the only way
 * to a Docker engine, so a rule for all Docker calls belongs here.
 */
const makeNegotiatedDockerApiClient = (
  session: DockerPrefixSession,
  ctx: ProviderErrorContext,
  clientFor: (prefix: string) => SocketHttpClient,
  failure: (
    request: DockerHttpRequest,
    cause: unknown,
  ) => ProviderUnavailableError | ProviderInternalError = dockerApiFailure(ctx),
): DockerApiClient => {
  // Unversioned, so it never waits behind another request's prefix negotiation.
  const liveness = makeEngineLiveness({
    engine: "Docker",
    endpoint: session.endpointKey,
    ping: (signal) => clientFor("").request({ ...ENGINE_PING_REQUEST, signal }),
  });
  const request = Effect.fn("DockerApiClient.request")((input: DockerHttpRequest) =>
    whileEngineAnswers(
      Effect.tryPromise({
        try: (signal) =>
          requestWithNegotiatedPrefix(
            session,
            ctx,
            { ...input, signal: combinedAbortSignal(input.signal, signal) },
            (prefix, sent) => clientFor(requestPrefix(session, sent, prefix)).request(sent),
          ),
        catch: (cause) => failure(input, cause),
      }),
      liveness,
      ctx,
      input,
    ),
  );
  return {
    stream: (input) =>
      engineByteStream(
        input,
        async function* (input) {
          const used = initialPrefix(session, ctx);
          yield* clientFor(used.prefix).stream(input);
        },
        (cause) => failure(input, cause),
        (head) => whileEngineAnswers(head, liveness, ctx, input),
      ),
    request,
    requestApiVersion: requestApiVersionFor(session),
    info: fetchDockerInfo(request, ctx),
  };
};

/** Client for a Unix socket path, a `unix://` URL, or a Windows named pipe in any spelling. */
export const makeSocketDockerApiClient = (
  dockerHost: string,
  ctx: ProviderErrorContext,
  options?: DockerApiClientOptions,
  connect?: (path: string) => Promise<SocketHttpConnection>,
): DockerApiClient => {
  const path = dockerHost.startsWith("unix://")
    ? dockerHost.slice("unix://".length)
    : normalizeNamedPipePath(dockerHost);
  return makeNegotiatedDockerApiClient(prefixSessionForHost(dockerHost, options), ctx, (prefix) =>
    makeSocketTransportClient(path, connect, prefix),
  );
};

export const makeHttpDockerApiClient = (
  baseUrl: string,
  transport: DockerTcpTransport,
  ctx: ProviderErrorContext,
  options?: DockerApiClientOptions,
): DockerApiClient =>
  makeNegotiatedDockerApiClient(
    prefixSessionForHost(baseUrl, options),
    ctx,
    (prefix) => makeTcpTransportClient(baseUrl, transport, undefined, prefix),
    (request, cause) =>
      dockerTlsFailure(ctx, tlsMaterialOf(transport), request, cause) ??
      dockerApiFailure(ctx)(request, cause),
  );

/**
 * The HTTP base URL a TCP Docker host is reached at. A `tcp://` host without a port gets the
 * Docker CLI's default, 2376 over TLS and 2375 without; `http://` and `https://` keep their own.
 */
export const dockerApiBaseUrl = (dockerHost: string, transport: DockerTcpTransport): string => {
  const base = dockerHttpBaseUrl(dockerHost);
  // `tcp://` is not a special scheme, so its URL keeps an explicit `:80` that `http://` would drop.
  if (!dockerHost.startsWith("tcp://") || URL.parse(dockerHost)?.port !== "") return base;
  const scheme = "http://".length;
  const authority = base.slice(scheme).search(/[/?#]/u);
  const end = authority === -1 ? base.length : scheme + authority;
  return `${base.slice(0, end).replace(/:$/u, "")}:${transport.kind === "plain" ? 2375 : 2376}${base.slice(end)}`;
};

export const makeDockerApiClient = (
  { host, transport }: DockerClientEndpoint,
  ctx: ProviderErrorContext,
  options?: DockerApiClientOptions,
): DockerApiClient => {
  switch (transport.kind) {
    case "socket":
      return makeSocketDockerApiClient(host, ctx, options);
    case "plain":
    case "system-ca":
    case "tls-material":
      return makeHttpDockerApiClient(dockerApiBaseUrl(host, transport), transport, ctx, options);
  }
};
