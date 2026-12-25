// allow: SIZE_OK — Keep the three Docker transports together for this behavior-preserving extraction; curl retirement is a separate change.
import { createConnection, isIP } from "node:net";
import type { ConnectionOptions } from "node:tls";
import {
  dockerApiEndpointKey,
  dockerHttpBaseUrl,
  explicitDockerApiPrefixFromHost,
  normalizeNamedPipePath,
} from "@lando/sdk/engine-placement";
import { ProviderCapabilityError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect, Redacted } from "effect";
import type {
  DockerFeatureApiVersion,
  EngineApiClient,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "../engine-api.ts";
import { engineByteStream } from "../engine-byte-stream.ts";
import { engineApiFailure } from "../engine-errors.ts";
import { tryParseJson } from "../engine-json.ts";
import { httpResponseDetails, redactDetails, redactString, redactorFor, withApiReason } from "../redact.ts";
import {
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
  readonly spawn?: typeof Bun.spawn;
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

const unavailable =
  (ctx: ProviderErrorContext) =>
  (
    operation: string,
    message: string,
    details?: unknown,
    remediation = "Install or start the selected runtime provider, then re-run the failed command.",
  ) =>
    new ProviderUnavailableError({
      providerId: ctx.providerId,
      operation,
      message: redactString(withApiReason(message, details, redactorFor(ctx)), redactorFor(ctx)),
      ...(details === undefined ? {} : { details: redactDetails(details, redactorFor(ctx)) }),
      remediation,
    });

// curl exits 7 when it cannot connect to the socket at all.
const CURL_COULD_NOT_CONNECT = 7;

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
  request: DockerApiClient["request"],
  ctx: ProviderErrorContext,
) {
  const response = yield* request?.({ method: "GET", path: "/info" }) ??
    Effect.fail(unavailable(ctx)("capabilities", "Docker API request client is missing."));
  if (response.status < 200 || response.status >= 300) {
    yield* Effect.fail(
      unavailable(ctx)(
        "capabilities",
        `Docker info failed with HTTP ${response.status}.`,
        httpResponseDetails(response),
      ),
    );
  }
  return yield* parseInfoJson(response, ctx);
});

const collectRequestStdin = async (
  stdin: AsyncIterable<Uint8Array> | undefined,
): Promise<Uint8Array | undefined> => {
  if (stdin === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const payload = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    payload.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return payload;
};

interface WritableStdinSink {
  write(payload: Uint8Array): unknown;
  end(): unknown;
}

const writeStdinPayload = (
  stdin: WritableStdinSink | null | undefined,
  payload: Uint8Array | undefined,
): void => {
  if (stdin === undefined || stdin === null || payload === undefined) return;
  stdin.write(payload);
  stdin.end();
};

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

export const makeNamedPipeTransportClient = (
  pipePath: string,
  connect?: (path: string) => Promise<SocketHttpConnection>,
  apiPrefix: string = DOCKER_API_PREFIX,
) =>
  makeSocketHttpClient({
    apiPrefix,
    operation: "docker-api",
    connect: async (signal) => {
      if (connect !== undefined) return connect(pipePath);
      const socket = createConnection({ path: pipePath });
      await connectSocket(socket, signal);
      return socketHttpConnection(socket);
    },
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
        const socket = createConnection(address);
        await connectSocket(socket, signal);
        return socketHttpConnection(socket);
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

const parseCurlHttp = (
  stdout: string,
): {
  readonly status: number;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
} => {
  const marker = stdout.lastIndexOf("\n");
  const statusText = marker === -1 ? stdout : stdout.slice(marker + 1);
  const status = Number.parseInt(statusText, 10);
  const raw = marker === -1 ? "" : stdout.slice(0, marker);
  if (!raw.startsWith("HTTP/")) return { status, body: raw };

  const separator = raw.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
  const split = raw.lastIndexOf(separator);
  const head = split === -1 ? raw : raw.slice(0, split);
  const body = split === -1 ? "" : raw.slice(split + separator.length);
  const headers: Record<string, string> = {};
  for (const line of head.split(/\r?\n/u)) {
    const index = line.indexOf(":");
    if (index === -1) continue;
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return Object.keys(headers).length === 0 ? { status, body } : { status, body, headers };
};

const curlRequestArgs = (socketPath: string, prefix: string, input: DockerHttpRequest): string[] => {
  const args = [
    "--silent",
    "--show-error",
    "--include",
    "--unix-socket",
    socketPath,
    // `--request HEAD` would leave curl waiting for the body length that a HEAD answer only states.
    ...(input.method === "HEAD" ? ["--head"] : ["--request", input.method]),
    "--write-out",
    "\n%{http_code}",
  ];
  if (input.body !== undefined) {
    args.push("--header", "Content-Type: application/json", "--data", JSON.stringify(input.body));
  }
  for (const [key, value] of Object.entries(input.headers ?? {})) {
    args.push("--header", `${key}: ${value}`);
  }
  if (input.stdin !== undefined) {
    args.push("--data-binary", "@-");
  }
  args.push(`http://localhost${prefix}${input.path}`);
  return args;
};

async function* streamUnixSocketRequest(
  socketPath: string,
  request: DockerHttpRequest,
  prefix: string,
): AsyncGenerator<Uint8Array> {
  const client = makeSocketHttpClient({
    apiPrefix: prefix,
    operation: "docker-api",
    connect: async (signal) => {
      const socket = createConnection({ path: socketPath });
      await connectSocket(socket, signal);
      return socketHttpConnection(socket);
    },
  });
  yield* client.stream(request);
}

const sendAndLearn = async (
  session: DockerPrefixSession,
  used: ResolvedDockerApiPrefix,
  ctx: ProviderErrorContext,
  send: (prefix: string) => Promise<DockerHttpResponse>,
): Promise<DockerHttpResponse> => {
  const response = await send(used.prefix);
  const learned = learnFromResponse(session, used, response, ctx);
  if (!learned.retry) return response;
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
  send: (prefix: string, request: DockerHttpRequest) => Promise<DockerHttpResponse>,
): Promise<ResolvedDockerApiPrefix> => {
  const used = initialPrefix(session, ctx);
  if (used.source !== "preferred") return used;
  return runDockerApiPrefixFlight(
    session.endpointKey,
    async () => {
      const current = initialPrefix(session, ctx);
      if (current.source !== "preferred") return current;
      await sendAndLearn(session, current, ctx, (prefix) => send(prefix, PREFIX_SETTLE_REQUEST));
      return initialPrefix(session, ctx);
    },
    async () => initialPrefix(session, ctx),
  );
};

/**
 * Negotiate the API prefix for a request. Long-lived wait POSTs settle first with a short probe so
 * they never hold the single-flight for their whole body; ordinary requests keep the existing flight.
 */
const requestWithNegotiatedPrefix = async (
  session: DockerPrefixSession,
  ctx: ProviderErrorContext,
  input: DockerHttpRequest,
  send: (prefix: string, request: DockerHttpRequest) => Promise<DockerHttpResponse>,
): Promise<DockerHttpResponse> => {
  if (isDockerWaitRequest(input)) {
    const settled = await settlePreferredPrefix(session, ctx, send);
    return sendAndLearn(session, settled, ctx, (prefix) => send(prefix, input));
  }
  const used = initialPrefix(session, ctx);
  if (used.source !== "preferred") return sendAndLearn(session, used, ctx, (prefix) => send(prefix, input));
  return runDockerApiPrefixFlight(
    session.endpointKey,
    () => sendAndLearn(session, used, ctx, (prefix) => send(prefix, input)),
    () => sendAndLearn(session, initialPrefix(session, ctx), ctx, (prefix) => send(prefix, input)),
  );
};

export const makeUnixDockerApiClient = (
  socketPath: string,
  ctx: ProviderErrorContext,
  options?: DockerApiClientOptions,
): DockerApiClient => {
  const session = prefixSessionForHost(
    socketPath.startsWith("/") ? socketPath : `unix://${socketPath}`,
    options,
  );
  const spawnCurl = async (prefix: string, input: DockerHttpRequest, signal: AbortSignal) => {
    const payload = await collectRequestStdin(input.stdin);
    if (signal.aborted) throw new DOMException("Docker API request aborted.", "AbortError");
    const proc = (options?.spawn ?? Bun.spawn)(["curl", ...curlRequestArgs(socketPath, prefix, input)], {
      stderr: "pipe",
      stdin: payload === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      signal,
    });
    writeStdinPayload(proc.stdin, payload);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  };

  return {
    stream: (input) =>
      engineByteStream(
        input,
        async function* (input) {
          const used = initialPrefix(session, ctx);
          yield* streamUnixSocketRequest(socketPath, input, used.prefix);
        },
        (cause) => dockerApiFailure(ctx)(input, cause),
      ),
    request: Effect.fn("DockerApiClient.request")(function* (input) {
      return yield* Effect.tryPromise({
        try: (signal) =>
          requestWithNegotiatedPrefix(session, ctx, input, async (prefix, request) => {
            const spawned = await spawnCurl(
              requestPrefix(session, request, prefix),
              request,
              combinedAbortSignal(request.signal, signal),
            );
            if (spawned.exitCode !== 0) {
              const unreachable = spawned.exitCode === CURL_COULD_NOT_CONNECT;
              throw unavailable(ctx)(
                "docker-api",
                `Docker API request failed with exit code ${spawned.exitCode}${unreachable ? ": could not connect to the engine" : ""}.`,
                {
                  method: request.method,
                  path: request.path,
                  stderr: spawned.stderr,
                },
                unreachable ? ctx.unreachableRemediation : undefined,
              );
            }
            const parsed = parseCurlHttp(spawned.stdout);
            if (!Number.isInteger(parsed.status)) {
              throw new ProviderInternalError({
                providerId: ctx.providerId,
                operation: "docker-api",
                message: "Docker API response did not include an HTTP status code.",
                details: redactString(spawned.stdout, redactorFor(ctx)),
                remediation:
                  "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
              });
            }
            return parsed;
          }),
        catch: (cause) => dockerApiFailure(ctx)(input, cause),
      });
    }),
    requestApiVersion: requestApiVersionFor(session),
    info: Effect.suspend(() =>
      fetchDockerInfo(makeUnixDockerApiClient(socketPath, ctx, options).request, ctx),
    ),
  };
};

export const makeNamedPipeDockerApiClient = (
  pipePath: string,
  ctx: ProviderErrorContext,
  options?: DockerApiClientOptions,
  connect?: (path: string) => Promise<SocketHttpConnection>,
): DockerApiClient => {
  const session = prefixSessionForHost(`npipe:${pipePath}`, options);
  const clientFor = (prefix: string) => makeNamedPipeTransportClient(pipePath, connect, prefix);
  return {
    stream: (input) =>
      engineByteStream(
        input,
        async function* (input) {
          const used = initialPrefix(session, ctx);
          yield* clientFor(used.prefix).stream(input);
        },
        (cause) => dockerApiFailure(ctx)(input, cause),
      ),
    request: (input) =>
      Effect.tryPromise({
        try: (signal) =>
          requestWithNegotiatedPrefix(session, ctx, input, (prefix, request) =>
            clientFor(requestPrefix(session, request, prefix)).request({
              ...request,
              signal: combinedAbortSignal(request.signal, signal),
            }),
          ),
        catch: (cause) => dockerApiFailure(ctx)(input, cause),
      }),
    requestApiVersion: requestApiVersionFor(session),
    info: Effect.suspend(() =>
      fetchDockerInfo(makeNamedPipeDockerApiClient(pipePath, ctx, options, connect).request, ctx),
    ),
  };
};

export const makeHttpDockerApiClient = (
  baseUrl: string,
  transport: DockerTcpTransport,
  ctx: ProviderErrorContext,
  options?: DockerApiClientOptions,
): DockerApiClient => {
  const session = prefixSessionForHost(baseUrl, options);
  const clientFor = (prefix: string) => makeTcpTransportClient(baseUrl, transport, undefined, prefix);
  const failure = (request: DockerHttpRequest, cause: unknown) =>
    dockerTlsFailure(ctx, tlsMaterialOf(transport), request, cause) ?? dockerApiFailure(ctx)(request, cause);
  return {
    stream: (input) =>
      engineByteStream(
        input,
        async function* (input) {
          const used = initialPrefix(session, ctx);
          yield* clientFor(used.prefix).stream(input);
        },
        (cause) => failure(input, cause),
      ),
    request: (input) =>
      Effect.tryPromise({
        try: (signal) =>
          requestWithNegotiatedPrefix(session, ctx, input, (prefix, request) =>
            clientFor(requestPrefix(session, request, prefix)).request({
              ...request,
              signal: combinedAbortSignal(request.signal, signal),
            }),
          ),
        catch: (cause) => failure(input, cause),
      }),
    requestApiVersion: requestApiVersionFor(session),
    info: Effect.suspend(() =>
      fetchDockerInfo(makeHttpDockerApiClient(baseUrl, transport, ctx, options).request, ctx),
    ),
  };
};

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
      return host.startsWith("npipe:")
        ? makeNamedPipeDockerApiClient(normalizeNamedPipePath(host), ctx, options)
        : makeUnixDockerApiClient(
            host.startsWith("unix://") ? host.slice("unix://".length) : host,
            ctx,
            options,
          );
    case "plain":
    case "system-ca":
    case "tls-material":
      return makeHttpDockerApiClient(dockerApiBaseUrl(host, transport), transport, ctx, options);
  }
};
