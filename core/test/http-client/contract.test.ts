import { describe, expect, test } from "bun:test";
import { makeTestHttpClient } from "@lando/core/testing";
import { RequestPolicy, layerWith } from "@lando/http-client/live";
import { NetworkTrust, type ResolvedNetworkTrust } from "@lando/http-client/network-trust";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import {
  type HttpClientContractHarness,
  type HttpClientContractRequestPolicy,
  runHttpClientContract,
} from "@lando/sdk/test";
import { DateTime, Duration, Effect, Layer, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(effect);

const SYSTEM_CA_SAMPLE = "-----BEGIN CERTIFICATE-----\nSYSTEM-ROOT-SAMPLE\n-----END CERTIFICATE-----";

const withPolicy = <A, E, R>(
  policy: HttpClientContractRequestPolicy,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => effect.pipe(Effect.provideService(RequestPolicy, RequestPolicy.of(policy)));

const originOf = (url: string): string => {
  try {
    const parsed = new URL(url);
    return parsed.host.length > 0 ? `${parsed.protocol}//${parsed.host}` : parsed.protocol;
  } catch {
    return "unknown";
  }
};

/** Minimal in-memory Effect HttpClient for the contract suite. */
const makeMemoryHttpClient = (options: {
  readonly sources: Map<string, Uint8Array>;
  readonly events: LandoEvent[];
  readonly corruptStream?: boolean;
  readonly leakSecret?: boolean;
}): HttpClient.HttpClient =>
  HttpClient.make((request, url) =>
    Effect.gen(function* () {
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return yield* Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "unsupported scheme" }),
          }),
        );
      }

      const href = url.href;
      const body = options.sources.get(href);
      const status = body === undefined ? 404 : 200;
      const timestamp = yield* DateTime.now;
      options.events.push({
        _tag: "pre-http-call",
        eventName: "pre-http-call",
        urlOrigin: originOf(href),
        timestamp,
      } as unknown as LandoEvent);
      options.events.push({
        _tag: "post-http-call",
        eventName: "post-http-call",
        urlOrigin: originOf(href),
        status,
        outcome: "success",
        durationMs: 0,
        timestamp,
        ...(options.leakSecret === true ? { leaked: "ULW-HTTP-SECRET-9f8e7d6c5b4a3" } : {}),
      } as unknown as LandoEvent);

      const bytes =
        options.corruptStream === true ? new TextEncoder().encode("corrupted") : (body ?? new Uint8Array());
      return HttpClientResponse.fromWeb(
        request,
        new Response(bytes, { status, headers: { "content-type": "application/octet-stream" } }),
      );
    }),
  );

describe("HttpClient contract suite", () => {
  test("in-memory Effect HttpClient satisfies the contract", async () => {
    const sources = new Map<string, Uint8Array>();
    const events: LandoEvent[] = [];
    const service = makeMemoryHttpClient({ sources, events });
    const harness: HttpClientContractHarness = {
      name: "MemoryHttpClient",
      service,
      serveSource: (url, bytes) => Effect.sync(() => void sources.set(url, bytes)),
      events: () => Effect.sync(() => [...events]),
    };
    const result = await run(runHttpClientContract(harness));
    expect(result).toBeUndefined();
  });

  test("HttpClient layer (injected fetch + NetworkTrust) satisfies the contract", async () => {
    const sources = new Map<string, Uint8Array>();
    const events: LandoEvent[] = [];
    let lastInit:
      | { url: string; proxy?: BunFetchRequestInit["proxy"]; tls?: { ca?: ReadonlyArray<string> } }
      | undefined;
    let connectCount = 0;
    const failures = new Map<string, string>();
    const statuses = new Map<string, number>();
    const requests = new Map<string, number>();
    let offline = false;
    let interruptSignal: AbortSignal | undefined;
    let interruptReceived = false;
    let interruptAborted = false;
    let timeoutSignal: AbortSignal | undefined;
    let timeoutAborted = false;

    const fetchImpl = ((input: string | URL | Request, init?: unknown) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.set(url, (requests.get(url) ?? 0) + 1);
      const code = failures.get(url);
      if (code !== undefined) {
        failures.delete(url);
        return Promise.reject(Object.assign(new TypeError("fetch failed"), { code }));
      }
      const status = statuses.get(url);
      if (status !== undefined) return Promise.resolve(new Response(null, { status }));
      if (offline) return Promise.reject(new Error("offline"));
      const requestInit = (init ?? {}) as {
        proxy?: BunFetchRequestInit["proxy"];
        signal?: AbortSignal;
        tls?: { ca?: ReadonlyArray<string> };
      };
      if (url === "https://contract.test/interrupt.bin") {
        interruptReceived = true;
        interruptSignal = requestInit.signal;
        return new Promise<Response>((_resolve, reject) => {
          requestInit.signal?.addEventListener("abort", () => {
            interruptAborted = true;
            reject(new Error("aborted"));
          });
        });
      }
      if (url === "https://contract.test/headers-hang.bin") {
        return new Promise<Response>((_resolve, reject) => {
          requestInit.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      if (url === "https://contract.test/timeout-hang.bin") {
        timeoutSignal = requestInit.signal;
        const body = new ReadableStream<Uint8Array>({
          start: (_controller) => {
            requestInit.signal?.addEventListener("abort", () => {
              timeoutAborted = true;
            });
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      }
      lastInit = {
        url,
        ...(requestInit.proxy === undefined ? {} : { proxy: requestInit.proxy }),
        ...(requestInit.tls?.ca === undefined ? {} : { tls: { ca: requestInit.tls.ca } }),
      };
      const body = sources.get(url);
      if (body === undefined) return Promise.resolve(new Response("missing", { status: 404 }));
      connectCount += 1;
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as unknown as typeof fetch;

    const eventLayer = Layer.succeed(
      EventService,
      EventService.of({
        publish: (event: LandoEvent) => Effect.sync(() => void events.push(event)),
        subscribe: () => Stream.empty,
        subscribeQueue: undefined,
        waitFor: () => Effect.never,
        waitForAny: () => Effect.never,
        query: () => Effect.succeed([]),
      } as never),
    );

    const layer = layerWith({
      fetch: fetchImpl,
      systemCaPems: () => [SYSTEM_CA_SAMPLE],
    }).pipe(Layer.provide(eventLayer));

    const service = await run(
      Effect.provide(
        Effect.gen(function* () {
          return yield* HttpClient.HttpClient;
        }),
        layer,
      ) as Effect.Effect<HttpClient.HttpClient, never, never>,
    );

    const harness: HttpClientContractHarness<ResolvedNetworkTrust> = {
      name: "HttpClientLayer",
      service,
      failures: {
        rejectNext: (url, code) => Effect.sync(() => void failures.set(url, code)),
        serveStatus: (url, status) => Effect.sync(() => void statuses.set(url, status)),
        requestCount: (url) => Effect.sync(() => requests.get(url) ?? 0),
      },
      serveSource: (url, bytes) => Effect.sync(() => void sources.set(url, bytes)),
      events: () => Effect.sync(() => [...events]),
      withPolicy,
      trust: {
        make: (input) => ({
          proxy: input.proxy,
          caPems: input.caPems,
          trustHost: input.trustHost ?? true,
        }),
        withTrust: (trust, effect) =>
          effect.pipe(Effect.provideService(NetworkTrust, NetworkTrust.of(trust))),
        lastInit: () => Effect.sync(() => lastInit),
        systemCaSample: SYSTEM_CA_SAMPLE,
      },
      offline: {
        withOffline: (effect) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              offline = true;
            }),
            () => effect,
            () =>
              Effect.sync(() => {
                offline = false;
              }),
          ),
        connectCount: () => Effect.sync(() => connectCount),
      },
      interruption: {
        run: Effect.fnUntraced(function* () {
          const response = yield* service.get("https://contract.test/interrupt.bin");
          return yield* Stream.runDrain(response.stream);
        }),
        inFlight: () => Effect.sync(() => interruptReceived),
        finalized: () => Effect.sync(() => interruptSignal?.aborted === true && interruptAborted),
      },
      timeout: {
        run: Effect.fnUntraced(function* (timeoutMs) {
          const response = yield* service.get("https://contract.test/timeout-hang.bin");
          return yield* Stream.runDrain(response.stream).pipe(Effect.timeout(Duration.millis(timeoutMs)));
        }),
        reaped: () => Effect.sync(() => timeoutSignal?.aborted === true && timeoutAborted),
        runStalled: (policy) =>
          withPolicy(
            policy,
            policy.headersTimeoutMs === undefined
              ? Effect.flatMap(service.get("https://contract.test/timeout-hang.bin"), (response) =>
                  Stream.runDrain(response.stream),
                )
              : Effect.asVoid(service.get("https://contract.test/headers-hang.bin")),
          ),
      },
    };
    const result = await run(runHttpClientContract(harness));
    expect(result).toBeUndefined();
  });

  test("in-memory test client satisfies the contract, stall deadlines included", async () => {
    const handle = makeTestHttpClient({ systemCaPems: [SYSTEM_CA_SAMPLE] });
    handle.serveHang("https://contract.test/headers-hang.bin");
    handle.serve("https://contract.test/body-hang.bin", new Uint8Array([1]));
    handle.serveBodyHang("https://contract.test/body-hang.bin");
    const harness: HttpClientContractHarness<ResolvedNetworkTrust> = {
      name: "TestHttpClient",
      service: handle.service,
      serveSource: (url, bytes) => Effect.sync(() => handle.serve(url, bytes)),
      events: () => Effect.sync(() => handle.events()),
      withPolicy: (policy, effect) => handle.withPolicy(policy, effect),
      trust: {
        make: (input) => ({
          proxy: input.proxy,
          caPems: input.caPems,
          trustHost: input.trustHost ?? true,
        }),
        withTrust: (trust, effect) => handle.withTrust(trust, effect),
        lastInit: () => Effect.sync(() => handle.lastInit()),
        systemCaSample: SYSTEM_CA_SAMPLE,
      },
      offline: {
        withOffline: (effect) => handle.withOffline(effect),
        connectCount: () => Effect.sync(() => handle.connectCount()),
      },
      interruption: {
        run: () => handle.service.get("https://contract.test/headers-hang.bin"),
        inFlight: () => Effect.sync(() => handle.pendingHangs() > 0),
        finalized: () => Effect.sync(() => handle.pendingHangs() === 0),
      },
      timeout: {
        run: Effect.fnUntraced(function* (timeoutMs) {
          const response = yield* handle.service.get("https://contract.test/body-hang.bin");
          return yield* Stream.runDrain(response.stream).pipe(Effect.timeout(Duration.millis(timeoutMs)));
        }),
        reaped: () => Effect.sync(() => handle.pendingBodyHangs() === 0),
        runStalled: (policy) =>
          handle.withPolicy(
            policy,
            policy.headersTimeoutMs === undefined
              ? Effect.flatMap(handle.service.get("https://contract.test/body-hang.bin"), (response) =>
                  Stream.runDrain(response.stream),
                )
              : Effect.asVoid(handle.service.get("https://contract.test/headers-hang.bin")),
          ),
      },
    };
    const result = await run(runHttpClientContract(harness));
    expect(result).toBeUndefined();
  });

  test("a contributed Effect HttpClient implementation satisfies the contract", async () => {
    const sources = new Map<string, Uint8Array>();
    const events: LandoEvent[] = [];
    const service = makeMemoryHttpClient({ sources, events });
    const harness: HttpClientContractHarness = {
      name: "ContributedHttpClient",
      service,
      serveSource: (url, bytes) => Effect.sync(() => void sources.set(url, bytes)),
      events: () => Effect.sync(() => [...events]),
    };
    const result = await run(runHttpClientContract(harness));
    expect(result).toBeUndefined();
  });
});

describe("HttpClient contract rejects weakened implementations", () => {
  test("an implementation that streams the wrong bytes fails the contract", async () => {
    const sources = new Map<string, Uint8Array>();
    const events: LandoEvent[] = [];
    const service = makeMemoryHttpClient({ sources, events, corruptStream: true });
    const harness: HttpClientContractHarness = {
      name: "RogueHttpClient",
      service,
      serveSource: (url, bytes) => Effect.sync(() => void sources.set(url, bytes)),
      events: () => Effect.succeed([]),
    };
    const exit = await Effect.runPromiseExit(runHttpClientContract(harness));
    expect(exit._tag).toBe("Failure");
  });

  test("an implementation that leaks a secret into an event fails the contract", async () => {
    const sources = new Map<string, Uint8Array>();
    const events: LandoEvent[] = [];
    const service = makeMemoryHttpClient({ sources, events, leakSecret: true });
    const harness: HttpClientContractHarness = {
      name: "RogueRedaction",
      service,
      serveSource: (url, bytes) => Effect.sync(() => void sources.set(url, bytes)),
      events: () => Effect.sync(() => [...events]),
    };
    const exit = await Effect.runPromiseExit(runHttpClientContract(harness));
    expect(exit._tag).toBe("Failure");
  });
});
