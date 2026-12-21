import type { GitHttpClient, GitHttpRequest } from "@lando/git/transport";
import { GitTransportError } from "@lando/git/transport-error";
import { RequestPolicy, layer as httpClientLayer } from "@lando/http-client/live";
import { transportReason } from "@lando/http-client/transport-failure";
import { displaySource } from "@lando/redaction/source-url";
import { mapFailures, mapStreamFailures } from "@lando/sdk/command-result";
import { HttpTrustError } from "@lando/sdk/errors";
import { Context, Effect, Layer, type Scope, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const HEADER_TIMEOUT = "120 seconds";
const IDLE_TIMEOUT = "60 seconds";

const gitTimeout = (url: string, detail: string) =>
  new GitTransportError({
    kind: "fetch-failed",
    source: displaySource(url),
    transient: true,
    message: `Git HTTP timed out: ${detail}.`,
    remediation: "Check your connection to the Git remote and retry.",
  });

const gitTransportFailure = (url: string, error: unknown): GitTransportError => {
  const source = displaySource(url);
  if (error instanceof GitTransportError) return error;
  const cause = error instanceof HttpClientError.HttpClientError ? error.reason.cause : error;
  if (cause instanceof HttpTrustError)
    return new GitTransportError({
      kind: "fetch-failed",
      source,
      message: cause.message,
      remediation: cause.remediation,
    });
  const { reason } = transportReason(cause);
  // Stale fallback needs an earlier fetch of the same URL, so a name that no longer resolves is
  // offline DNS, not a typo; some resolvers report that as not found.
  const transient = [
    "connection-reset",
    "connection-refused",
    "timeout",
    "dns-temporary",
    "host-not-found",
    "network-unreachable",
  ].includes(reason);
  return new GitTransportError({
    kind: "fetch-failed",
    source,
    message: "Could not transfer the Git HTTP response.",
    remediation: "Check the source, network connection, and trust settings, then retry.",
    ...(transient ? { transient: true } : {}),
  });
};

const execute = (
  http: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>,
  context: Context.Context<Scope.Scope>,
  input: GitHttpRequest,
  signal: AbortSignal,
) => {
  const { headers } = input;
  const request = HttpClientRequest.make(input.method)(input.url, { headers });
  const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
  const sensitiveHeaders = ["authorization", "proxy-authorization", "cookie"];
  const policy = Context.get(context, RequestPolicy);
  const redactionTokens = [
    ...(policy.redactionTokens ?? []),
    ...Object.entries(headers)
      .filter(([name]) => sensitiveHeaders.includes(name.toLowerCase()))
      .map(([, value]) => value),
  ];
  return Effect.runPromise(
    http
      .execute(
        input.body === undefined
          ? request
          : HttpClientRequest.bodyUint8Array(request, input.body, contentType),
      )
      .pipe(
        Effect.timeoutOrElse({
          duration: HEADER_TIMEOUT,
          orElse: () => Effect.fail(gitTimeout(input.url, "the server sent no response for 120 seconds")),
        }),
        mapFailures((error) => gitTransportFailure(input.url, error)),
        Effect.map((response) => ({
          url: response.url,
          statusCode: response.status,
          statusMessage: "",
          headers: { ...response.headers },
          body: Stream.toAsyncIterableWith(
            response.stream.pipe(
              mapStreamFailures((error) => gitTransportFailure(input.url, error)),
              Stream.timeoutOrElse({
                duration: IDLE_TIMEOUT,
                orElse: () => Stream.fail(gitTimeout(input.url, "no data arrived for 60 seconds")),
              }),
            ),
            context,
          ),
        })),
        // Own 120s/60s stall deadlines above; plain-client defaults must not preempt them.
        Effect.provideService(RequestPolicy, {
          ...policy,
          redactionTokens,
          headersTimeoutMs: false,
          bodyIdleTimeoutMs: false,
        }),
        Effect.provide(context),
      ),
    { signal },
  );
};

/** Keep discovery and upload-pack responses alive only for the git operation that owns them. */
export const makeSourceGitHttp =
  (client?: HttpClient.HttpClient, requestContext?: Context.Context<never>): GitHttpClient =>
  async (signal, run) => {
    let pending: ReturnType<typeof run> | undefined;
    const operation = Effect.scoped(
      Effect.gen(function* () {
        const http = HttpClient.withScope(yield* HttpClient.HttpClient);
        const context = yield* Effect.context<Scope.Scope>();
        return yield* Effect.tryPromise({
          try: (operationSignal) => {
            pending = run((input) => execute(http, context, input, operationSignal));
            return pending;
          },
          catch: (cause) => cause,
        });
      }),
    ).pipe(
      Effect.provide(client === undefined ? httpClientLayer : Layer.succeed(HttpClient.HttpClient, client)),
    );
    try {
      return await Effect.runPromise(
        requestContext === undefined ? operation : operation.pipe(Effect.provide(requestContext)),
        signal === undefined ? undefined : { signal },
      );
    } finally {
      // Close the HTTP scope first, then let interrupted checkout settle before staging is removed.
      if (signal?.aborted) await pending?.catch(() => undefined);
    }
  };
