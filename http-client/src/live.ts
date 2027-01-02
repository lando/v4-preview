import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { PostHttpCallEvent, PreHttpCallEvent } from "@lando/sdk/events";
import { REDACTED } from "@lando/sdk/secrets";
import { EventService, HttpRequestTimeout } from "@lando/sdk/services";
import { Clock, Context, DateTime, Duration, Effect, Exit, Layer, Option, Scope } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { acceptedAdditionalCaPems } from "./additional-ca.ts";
import { strictDecodingFetch } from "./content-decoding.ts";
import { type DirectHttpTransport, directHttpRequest } from "./direct-http.ts";
import { LocalCaTrustSource } from "./local-ca-trust.ts";
import { requestWithNetworkTrust } from "./network-request.ts";
import {
  NetworkTrust,
  type SystemCaProvider,
  defaultStoreOmitsHostRoots,
  defaultSystemCaPems,
  resolveTrust,
  withHostTrust,
} from "./network-trust.ts";
import {
  RequestPolicy,
  type RequestPolicyShape,
  httpTimeoutError,
  resolveRequestTimeouts,
} from "./policy.ts";
import { requestBody } from "./request-body.ts";
import { failureDetail, observeResponse } from "./response-events.ts";
import { trustFailure } from "./trust-failure.ts";

export {
  RequestPolicy,
  type RequestPolicyShape,
  httpTimeoutError,
  resolveRequestTimeouts,
} from "./policy.ts";

// An arbitrary Effect client can ignore RequestPolicy and follow redirects internally.
// Only the final client returned by this layer owns the manual redirect loop.
const policyClients = new WeakSet<HttpClient.HttpClient>();
export const supportsRedirectPolicy = (client: HttpClient.HttpClient) => policyClients.has(client);

export interface ClientOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Trusted fetch/direct overrides must return each redirect untouched to opt into strict refusal. */
  readonly singleHop?: true;
  readonly fetch?: typeof fetch;
  readonly direct?: DirectHttpTransport;
  readonly lookup?: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly systemCaPems?: SystemCaProvider;
}

/** Strip credentials and all query values before a URL reaches telemetry. */
const redactedUrl = (url: URL, policy: RequestPolicyShape): string => {
  const safe = new URL(url);
  safe.username = "";
  safe.password = "";
  for (const key of new Set(safe.searchParams.keys())) safe.searchParams.set(key, REDACTED);
  safe.hash = "";
  return createStandaloneRedactor("secrets", { authoritativeTokens: policy.redactionTokens }).redactString(
    safe.href,
  );
};

const transportError = (request: HttpClientRequest.HttpClientRequest, cause: unknown) =>
  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) });

export const layerWith = (options: ClientOptions = {}): Layer.Layer<HttpClient.HttpClient> => {
  const env = { ...(options.env ?? process.env) };
  const systemCaPems = options.systemCaPems ?? defaultSystemCaPems;
  return Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      // Each layer owns a pool isolated from plugins' global fetch connections.
      // Keep session defaults neutral: per-request SDK trust decides proxy and CA.
      const session = yield* Effect.acquireRelease(
        Effect.sync(() => new Bun.FetchSession()),
        (session) => Effect.sync(() => session.close()),
      );
      const { fetch, direct, singleHop } = options;
      const transports = {
        fetch: fetch ?? strictDecodingFetch(session.fetch),
        direct: direct ?? directHttpRequest,
        pinDirectRedirects: direct !== undefined || fetch === undefined,
        ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
      };
      const layerContext = yield* Effect.context<never>();
      const layerEvents = yield* Effect.serviceOption(EventService);
      const client = HttpClient.make((request, url, signal, fiber) => {
        const policy = fiber.getRef(RequestPolicy);
        const timeouts = resolveRequestTimeouts(policy, fiber.getRef(HttpRequestTimeout));
        const network = url.protocol === "http:" || url.protocol === "https:";
        const safeUrl = redactedUrl(url, policy);
        const safeRequest = HttpClientRequest.setUrlParams(HttpClientRequest.setUrl(request, safeUrl), []);
        const redact = createStandaloneRedactor("secrets", {
          authoritativeTokens: policy.redactionTokens,
        }).redactString;
        const eventService = Option.orElse(Context.getOption(fiber.context, EventService), () => layerEvents);
        const publish = (event: Parameters<EventService["Service"]["publish"]>[0]) =>
          Option.isSome(eventService)
            ? eventService.value.publish(event).pipe(Effect.catchCause(() => Effect.void))
            : Effect.void;
        const execute = Effect.fn("HttpClient.request")(function* () {
          const canonical = Context.getOption(fiber.context, RedactionService);
          const spanUrl = Option.isNone(canonical)
            ? safeUrl
            : (yield* canonical.value.forProfile("secrets", {
                hostEnv: env,
                authoritativeTokens: policy.redactionTokens,
              })).redactString(safeUrl);
          yield* Effect.annotateCurrentSpan({ "http.request.method": request.method, "url.full": spanUrl });
          const startedAt = yield* Clock.currentTimeMillis;
          const timestamp = yield* DateTime.now;
          const correlation = {
            ...(policy.callerId === undefined ? {} : { callerId: redact(policy.callerId) }),
            ...(policy.onBehalfOf === undefined ? {} : { onBehalfOf: redact(policy.onBehalfOf) }),
          };
          yield* publish(
            PreHttpCallEvent.make({
              eventName: "pre-http-call",
              urlOrigin: url.origin,
              method: request.method,
              timestamp,
              ...correlation,
            }),
          );
          const controller = new AbortController();
          const scoped = yield* Effect.serviceOption(Scope.Scope);
          let published = false;
          let status: number | undefined;
          const complete = Effect.fnUntraced(function* (exit: Exit.Exit<unknown, unknown>) {
            if (published) return;
            published = true;
            const endedAt = yield* Clock.currentTimeMillis;
            const timestamp = yield* DateTime.now;
            yield* publish(
              PostHttpCallEvent.make({
                eventName: "post-http-call",
                urlOrigin: url.origin,
                method: request.method,
                timestamp,
                durationMs: endedAt - startedAt,
                ...correlation,
                ...(status === undefined ? {} : { status }),
                ...(Exit.isSuccess(exit)
                  ? { outcome: "success" as const }
                  : { outcome: "failure" as const, failureDetail: redact(failureDetail(exit)) }),
              }),
            );
          }, Effect.uninterruptible);
          if (Option.isSome(scoped))
            yield* Scope.addFinalizerExit(scoped.value, (exit) =>
              Effect.andThen(
                Effect.sync(() => controller.abort()),
                complete(exit),
              ),
            );
          // Stall deadlines: headers covers connect plus the whole redirect
          // chain until final headers arrive; body is an idle bound reset by
          // each chunk. Firing aborts the fetch so the socket reaps. The
          // origin is scheme+host only, so no credential or query can leak.
          const stallError = (phase: "headers" | "body", timeoutMs: number, buffered = false) => {
            controller.abort();
            return transportError(
              safeRequest,
              httpTimeoutError({ urlOrigin: redact(url.origin), phase, timeoutMs, buffered }),
            );
          };
          const headersTimeoutMs = network ? timeouts.headersTimeoutMs : undefined;
          const bodyIdleTimeoutMs = network ? timeouts.bodyIdleTimeoutMs : undefined;
          const response = yield* Effect.gen(function* () {
            if (policy.offline === true)
              return yield* Effect.fail(
                transportError(safeRequest, "offline-only request cannot open a connection"),
              );
            if (url.protocol === "file:") {
              if (policy.allowFileSource !== true)
                return yield* Effect.fail(transportError(safeRequest, "file:// source not permitted"));
              const file = Bun.file(url);
              const exists = yield* Effect.promise(() => file.exists());
              if (!exists)
                return yield* Effect.fail(transportError(safeRequest, "file source does not exist"));
              return HttpClientResponse.fromWeb(safeRequest, new Response(file.stream()));
            }
            if (url.protocol !== "http:" && url.protocol !== "https:")
              return yield* Effect.fail(transportError(safeRequest, "unsupported scheme"));
            const resolved = yield* resolveTrust(
              Context.merge(layerContext, fiber.context),
              fiber.getRef(NetworkTrust),
              env,
            ).pipe(mapFailures((cause) => transportError(safeRequest, cause)));
            const localSource = yield* Effect.serviceOption(LocalCaTrustSource);
            const prepared =
              url.protocol !== "https:" || Option.isNone(localSource)
                ? undefined
                : yield* localSource.value.prepare(url.hostname);
            const accepted = acceptedAdditionalCaPems(prepared?.pem === undefined ? [] : [prepared.pem]);
            const localCa =
              prepared === undefined || accepted[0] === undefined
                ? undefined
                : { pem: accepted[0], isLocalHost: prepared.isLocalHost };
            const hostCaPems =
              defaultStoreOmitsHostRoots() || resolved !== undefined || localCa !== undefined
                ? systemCaPems()
                : [];
            const trust = resolved === undefined ? undefined : withHostTrust(resolved, hostCaPems);
            const body = yield* requestBody(request);
            const web = yield* Effect.tryPromise({
              try: () =>
                requestWithNetworkTrust(
                  {
                    url: url.href,
                    method: request.method,
                    headers: request.headers,
                    body,
                    redirect: policy.redirect ?? "follow",
                    direct: policy.direct,
                    connectionTarget: policy.connectionTarget,
                  },
                  {
                    transports,
                    trust,
                    systemCaPems: hostCaPems,
                    env,
                    ...(localCa === undefined ? {} : { localCa }),
                  },
                  AbortSignal.any([signal, controller.signal]),
                ),
              catch: (cause) => transportError(safeRequest, trustFailure(url, cause, redact)),
            });
            return HttpClientResponse.fromWeb(safeRequest, web);
          }).pipe(
            headersTimeoutMs === undefined
              ? (effect) => effect
              : Effect.timeoutOrElse({
                  duration: Duration.millis(headersTimeoutMs),
                  orElse: () => Effect.fail(stallError("headers", headersTimeoutMs)),
                }),
            Effect.onExit((exit) => (Exit.isFailure(exit) ? complete(exit) : Effect.void)),
          );
          status = response.status;
          return observeResponse(
            response,
            complete,
            bodyIdleTimeoutMs === undefined
              ? undefined
              : {
                  timeoutMs: bodyIdleTimeoutMs,
                  makeError: (buffered) => stallError("body", bodyIdleTimeoutMs, buffered),
                },
          );
        });
        return execute();
      });
      // The standard runner records raw URL attributes before invoking its transport.
      // Disable those spans and use the redacted egress span above instead.
      const traced = HttpClient.transformResponse(
        client,
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
      if ((fetch === undefined && direct === undefined) || singleHop === true) policyClients.add(traced);
      return traced;
    }),
  );
};

export const layer = layerWith();
