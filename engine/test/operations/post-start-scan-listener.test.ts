import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { LandoEvent, type MessageWarnEvent } from "@lando/sdk/events";
import { type ListenerObservation, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ScanEndpoint, UrlScannerShape } from "@lando/sdk/services";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect";
import { runPostStartScan } from "../../src/operations/post-start-scan.ts";
import { plan, web } from "./start-progress-topology-support.ts";

const service: ServicePlan = makeServicePlanFixture({
  ...web,
  endpoints: [{ kind: "internal", protocol: "http", port: 3000, primary: true }],
  listenerAuthority: { owner: "application", daemon: "node", port: 3000, variables: ["PORT"] },
});
const plannedApp = { ...plan, services: { [web.name]: service } };
const target = {
  service: web.name,
  url: "http://web.example.test/",
  endpoint: { port: 3000, transport: "tcp", names: [], primary: true } as const,
};
const listener: ListenerObservation = {
  service: "web",
  port: 3000,
  transport: "tcp",
  basis: "primary-endpoint",
  state: "not-listening",
  listening: [],
};
const failed: ScanEndpoint = {
  ...target,
  reachable: true,
  verdict: "lando-error",
  outcome: "yellow",
  routerMarker: "upstream-unreachable",
  statusCode: 502,
};
/** A scanner row override; `undefined` clears an optional field of the failed baseline. */
type Clearable = "routerMarker" | "statusCode" | "detail";
type ScanRow = Partial<Omit<ScanEndpoint, Clearable>> & {
  readonly [K in Clearable]?: ScanEndpoint[K] | undefined;
};
const scannerReturning = (row: ScanRow = {}): UrlScannerShape => ({
  id: "test",
  scan: (appId, options) =>
    Effect.succeed({
      appId,
      endpoints: (options?.urls ?? []).map((url) => {
        const { routerMarker, statusCode, detail, ...rest } = { ...failed, ...url, ...row };
        return {
          ...rest,
          ...(routerMarker === undefined ? {} : { routerMarker }),
          ...(statusCode === undefined ? {} : { statusCode }),
          ...(detail === undefined ? {} : { detail }),
        };
      }),
    }),
});

test.each(
  [
    { routerMarker: "upstream-unreachable", reachable: true },
    { routerMarker: undefined, reachable: false, statusCode: undefined, detail: "connection refused" },
  ].flatMap((row) => ["not-listening", "listening"].map((state) => ({ ...row, state }))),
)("adds listener evidence and a warning action for %j", async ({ state, ...row }) => {
  // Given an unreachable expected listener and available socket evidence.
  const warnings: MessageWarnEvent[] = [];
  const observed: ListenerObservation = {
    ...listener,
    state: state === "listening" ? "listening" : "not-listening",
    listening: state === "listening" ? [{ port: 3000, address: "0.0.0.0" }] : [],
  };
  // When the scan finishes.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [target],
      scanner: scannerReturning(row),
      observeListener: () => Effect.succeed(observed),
      events: {
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEvent)(event) && event._tag === "message.warn") warnings.push(event);
          }),
      },
    }),
  );
  // Then failure remains a warning, with evidence and authority advice.
  expect(checks[0]).toMatchObject({ verdict: "lando-error", listener: observed });
  expect(checks[0]?.cause).toBe(row.routerMarker === undefined ? undefined : "upstream");
  const detail = row.routerMarker === undefined ? "connection refused" : "the router could not reach web";
  expect(warnings).toMatchObject([
    {
      code: "LANDO_URL_UNREACHABLE",
      body: `Lando could not reach ${target.url}: ${detail}. ${
        state === "listening"
          ? "TCP 3000 has a non-loopback binding, but this endpoint remains unreachable."
          : "No TCP listener observed on 3000; observed ports: none."
      }`,
      remediation:
        state === "listening"
          ? "Check the network path and HTTP/TLS configuration for this endpoint."
          : "Make web listen on 3000. Make your server listen on 0.0.0.0:3000; your application owns this listener and Lando sets `PORT` to 3000.",
      context: { url: target.url },
    },
  ]);
});

test.each([
  { verdict: "ready", routerMarker: undefined },
  { verdict: "app-error", routerMarker: undefined },
  { verdict: "service-error", routerMarker: undefined },
  { verdict: "lando-error", routerMarker: "no-route", reachable: false },
  { verdict: "lando-error", routerMarker: "other-marker", reachable: false },
  { verdict: "lando-error", reachable: false, cause: "dns" },
  { verdict: "lando-error", reachable: false, cause: "tls", trustKind: "missing-custom-ca" },
  { verdict: "lando-error", reachable: false, cause: "proxy" },
] satisfies ReadonlyArray<ScanRow>)("does no listener work for %j", async (row) => {
  // Given a verdict unrelated to service listener reachability.
  let observations = 0;
  // When every URL has that verdict.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [target, { ...target, url: `${target.url}second` }],
      scanner: scannerReturning(row),
      observeListener: () => {
        observations++;
        return Effect.succeed(listener);
      },
      events: { publish: () => Effect.void },
    }),
  );
  // Then even constructing the observer is avoided.
  expect(observations).toBe(0);
  expect(checks.map((check) => check.listener)).toEqual([undefined, undefined]);
});

test.each([
  {
    label: "a publication connection failure",
    via: "publication" as const,
    row: { verdict: "lando-error", reachable: false, cause: "connection", detail: "ECONNREFUSED" },
  },
  {
    label: "a route timeout",
    via: "route" as const,
    row: { verdict: "lando-error", reachable: false, cause: "timeout", detail: "timeout after 5000ms" },
  },
] satisfies ReadonlyArray<{ label: string; via: "publication" | "route"; row: ScanRow }>)(
  "reads evidence for $label",
  async ({ via, row }) => {
    // Given a failure whose cause still points at the service's own listener.
    const warnings: MessageWarnEvent[] = [];
    // When the scan finishes.
    const checks = await Effect.runPromise(
      runPostStartScan({
        plan: plannedApp,
        urls: [{ ...target, via }],
        scanner: scannerReturning(row),
        observeListener: () => Effect.succeed(listener),
        events: {
          publish: (event) =>
            Effect.sync(() => {
              if (Schema.is(LandoEvent)(event) && event._tag === "message.warn") warnings.push(event);
            }),
        },
      }),
    );
    // Then the evidence and its advice are reported.
    expect(checks[0]).toMatchObject({ verdict: "lando-error", cause: row.cause, listener });
    expect(warnings[0]?.remediation).toContain("Make web listen on 3000.");
  },
);

test("does no listener work for a connection failure on a route", async () => {
  // Given a route failure that says nothing about the service's own listener.
  let observations = 0;
  const warnings: MessageWarnEvent[] = [];
  // When the scan finishes.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [{ ...target, via: "route" }],
      scanner: scannerReturning({ verdict: "lando-error", reachable: false, cause: "connection" }),
      observeListener: () => {
        observations++;
        return Effect.succeed(listener);
      },
      events: {
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEvent)(event) && event._tag === "message.warn") warnings.push(event);
          }),
      },
    }),
  );
  // Then the advice names the router path, not the app listener.
  expect(observations).toBe(0);
  expect(checks[0]?.listener).toBeUndefined();
  expect(warnings[0]?.remediation).toMatch(/connection.*router.*failed/iu);
});

test.each([
  {
    status: 502,
    evidence: { state: "not-listening", listening: [] },
    finding: /no TCP listener.*3000/iu,
    action: /listen on 3000/iu,
  },
  {
    status: 504,
    evidence: { state: "loopback-only", listening: [{ port: 3000, address: "127.0.0.1" }] },
    finding: /only loopback.*3000/iu,
    action: /instead of loopback/iu,
  },
] satisfies ReadonlyArray<{
  status: number;
  evidence: { state: ListenerObservation["state"]; listening: ListenerObservation["listening"] };
  finding: RegExp;
  action: RegExp;
}>)("attributes an unmarked routed $status with $evidence.state evidence", async (row) => {
  // Given a routed gateway status and a listener that cannot receive it.
  const warnings: MessageWarnEvent[] = [];
  const observed: ListenerObservation = { ...listener, ...row.evidence };
  // When the scan finishes.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [{ ...target, via: "route" }],
      scanner: scannerReturning({
        verdict: "service-error",
        routerMarker: undefined,
        statusCode: row.status,
      }),
      observeListener: () => Effect.succeed(observed),
      events: {
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEvent)(event) && event._tag === "message.warn") warnings.push(event);
          }),
      },
    }),
  );
  // Then the row is a Lando failure that says only what was observed.
  expect(checks[0]).toMatchObject({
    verdict: "lando-error",
    cause: "upstream",
    statusCode: row.status,
    listener: observed,
  });
  expect(warnings).toMatchObject([
    {
      code: "LANDO_URL_UNREACHABLE",
      context: { url: target.url, cause: "upstream" },
    },
  ]);
  expect(checks[0]?.detail).toContain(`HTTP ${row.status}`);
  expect(checks[0]?.detail).toContain("router");
  expect(checks[0]?.detail).not.toContain("could not reach");
  expect(warnings[0]?.body).toMatch(row.finding);
  expect(warnings[0]?.remediation).toMatch(row.action);
  expect(warnings[0]?.remediation).toContain("0.0.0.0:3000");
  expect(warnings[0]?.remediation).toContain("`PORT`");
});

test.each([
  {
    label: "a listening service",
    observed: { ...listener, state: "listening" as const, listening: [{ port: 3000, address: "0.0.0.0" }] },
  },
  { label: "unavailable evidence", observed: undefined },
])("keeps a routed 502 a web-server row for $label", async ({ observed }) => {
  // Given a routed 502 the service may have produced itself.
  const warnings: MessageWarnEvent[] = [];
  // When the scan finishes.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [{ ...target, via: "route" }],
      scanner: scannerReturning({ verdict: "service-error", routerMarker: undefined, statusCode: 502 }),
      observeListener: () => Effect.succeed(observed),
      events: {
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEvent)(event) && event._tag === "message.warn") warnings.push(event);
          }),
      },
    }),
  );
  // Then the row stays the app's own answer, without a cause, evidence, or warning.
  expect(checks[0]).toMatchObject({ verdict: "service-error", statusCode: 502 });
  expect(checks[0]?.cause).toBeUndefined();
  expect(checks[0]?.next).toBeUndefined();
  expect(checks[0]?.listener).toBeUndefined();
  expect(warnings).toEqual([]);
});

test.each([
  { label: "a routed 500", via: "route" as const, status: 500 },
  { label: "a routed 503", via: "route" as const, status: 503 },
  { label: "a publication 502", via: "publication" as const, status: 502 },
])("does no listener work for $label", async ({ via, status }) => {
  // Given a response that is not an unmarked routed gateway status.
  let observations = 0;
  // When the scan finishes.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [{ ...target, via }],
      scanner: scannerReturning({ verdict: "service-error", routerMarker: undefined, statusCode: status }),
      observeListener: () => {
        observations++;
        return Effect.succeed(listener);
      },
      events: { publish: () => Effect.void },
    }),
  );
  // Then no observation is made.
  expect(observations).toBe(0);
  expect(checks[0]?.listener).toBeUndefined();
});

test("does no listener work for a routed 502 on another port", async () => {
  // Given a routed 502 whose endpoint is not the service's expected listener.
  let observations = 0;
  // When the scan finishes.
  await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [{ ...target, endpoint: { ...target.endpoint, port: 9000 }, via: "route" }],
      scanner: scannerReturning({ verdict: "service-error", routerMarker: undefined, statusCode: 502 }),
      observeListener: () => {
        observations++;
        return Effect.succeed(listener);
      },
      events: { publish: () => Effect.void },
    }),
  );
  // Then the mismatched port is not diagnosed from this service's listener.
  expect(observations).toBe(0);
});

test("reads one observation for two routed 502 URLs of one service", async () => {
  // Given two sibling routed gateway failures.
  let observations = 0;
  // When observation yields before completing, so competing URL fibers overlap.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [
        { ...target, via: "route" },
        { ...target, url: `${target.url}second`, via: "route" },
      ],
      scanner: scannerReturning({ verdict: "service-error", routerMarker: undefined, statusCode: 502 }),
      observeListener: () =>
        Effect.sync(() => {
          observations++;
        }).pipe(Effect.andThen(Effect.yieldNow), Effect.as(listener)),
      events: { publish: () => Effect.void },
    }),
  );
  // Then one read serves both rows.
  expect(observations).toBe(1);
  expect(checks.map((check) => check.verdict)).toEqual(["lando-error", "lando-error"]);
  expect(checks.map((check) => check.listener)).toEqual([listener, listener]);
});

test("never reattributes an expected result", async () => {
  // Given the idle rule's own verdict on a routed gateway status.
  let observations = 0;
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [{ ...target, via: "route" }],
      scanner: scannerReturning({
        verdict: "expected",
        statusCode: 502,
        detail: "nothing is listening on port 3000 yet",
        next: "Start your server or set `command:` in your Landofile.",
      }),
      observeListener: () => {
        observations++;
        return Effect.succeed(listener);
      },
      events: { publish: () => Effect.void },
    }),
  );
  // Then expected stays neutral, keeps its own next step, and carries no cause or evidence.
  expect(observations).toBe(0);
  expect(checks[0]).toMatchObject({
    verdict: "expected",
    statusCode: 502,
    next: "Start your server or set `command:` in your Landofile.",
  });
  expect(checks[0]?.cause).toBeUndefined();
  expect(checks[0]?.listener).toBeUndefined();
});

test.each([3000, 9000])(
  "shares one in-flight observation per service but skips port %s when mismatched",
  async (port) => {
    // Given simultaneous failures on multiple URLs across two services.
    let observations = 0;
    const api = { ...service, name: ServiceName.make("api") };
    // When observation yields before completing, so competing URL fibers overlap.
    const checks = await Effect.runPromise(
      runPostStartScan({
        plan: { ...plannedApp, services: { ...plannedApp.services, [api.name]: api } },
        urls: [
          target,
          { ...target, url: `${target.url}second` },
          { ...target, url: `${target.url}third` },
          { ...target, service: api.name, url: "http://api.example.test/" },
        ].map((url) => ({ ...url, endpoint: { ...url.endpoint, port } })),
        scanner: scannerReturning(),
        events: { publish: () => Effect.void },
        observeListener: (service) =>
          Effect.sync(() => {
            observations++;
          }).pipe(Effect.andThen(Effect.yieldNow), Effect.as({ ...listener, service: String(service.name) })),
      }),
    );
    // Then only matching endpoints share evidence, without racing duplicate reads.
    expect(observations).toBe(port === 3000 ? 2 : 0);
    expect(checks.map((check) => check.listener)).toEqual(
      port === 3000
        ? [listener, listener, listener, { ...listener, service: "api" }]
        : [undefined, undefined, undefined, undefined],
    );
  },
);

test("missing scan results do not imply a connection-level failure", async () => {
  let observations = 0;
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [target],
      scanner: { ...scannerReturning(), scan: (appId) => Effect.succeed({ appId, endpoints: [] }) },
      observeListener: () => {
        observations++;
        return Effect.succeed(listener);
      },
      events: { publish: () => Effect.void },
    }),
  );
  expect(observations).toBe(0);
  expect(checks[0]).toMatchObject({ verdict: "lando-error", detail: "no response reported" });
  expect(checks[0]?.listener).toBeUndefined();
});

test("unavailable observation preserves the original warning", async () => {
  // Given a best-effort observer without evidence.
  const warnings: MessageWarnEvent[] = [];
  // When an upstream cannot be reached.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: plannedApp,
      urls: [target],
      scanner: scannerReturning(),
      observeListener: () => Effect.succeed(undefined),
      events: {
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEvent)(event) && event._tag === "message.warn") warnings.push(event);
          }),
      },
    }),
  );
  // Then absence is not diagnosed as an absent listener.
  expect(checks[0]?.listener).toBeUndefined();
  expect(warnings).toMatchObject([
    {
      code: "LANDO_URL_UNREACHABLE",
      body: `Lando could not reach ${target.url}: the router could not reach web`,
      context: { url: target.url },
    },
  ]);
  expect(warnings[0]).not.toHaveProperty("remediation");
});

test("redacts authority advice in scan warnings", async () => {
  // Given a secret-bearing authority supplied by a service type.
  const warnings: MessageWarnEvent[] = [];
  const redaction = makeRedactionService();
  await Effect.runPromise(redaction.registerValues(["authority-canary"]));
  // When the diagnostic is published.
  await Effect.runPromise(
    runPostStartScan({
      plan: {
        ...plannedApp,
        services: {
          [web.name]: {
            ...service,
            listenerAuthority: {
              owner: "launcher",
              daemon: "node",
              port: 3000,
              setting: "--token authority-canary",
            },
          },
        },
      },
      urls: [target],
      scanner: scannerReturning(),
      observeListener: () => Effect.succeed(listener),
      events: {
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEvent)(event) && event._tag === "message.warn") warnings.push(event);
          }),
      },
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  // Then the action cannot leak the authority's secret.
  expect(warnings[0]?.remediation).toContain("--token [redacted]");
  expect(warnings[0]?.remediation).not.toContain("authority-canary");
  expect(warnings[0]?.body).not.toContain("authority-canary");
});

test("interruption during listener observation propagates and settles the scan", async () => {
  // Given an observation that is still in flight.
  const events: LandoEvent[] = [];
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const observing = yield* Deferred.make<void>();
      // When the caller interrupts after the read starts.
      const fiber = yield* Effect.forkChild(
        runPostStartScan({
          plan: plannedApp,
          urls: [target, { ...target, url: `${target.url}second` }],
          scanner: scannerReturning(),
          observeListener: () => Deferred.succeed(observing, undefined).pipe(Effect.andThen(Effect.never)),
          events: {
            publish: (event) =>
              Effect.sync(() => {
                if (Schema.is(LandoEvent)(event)) events.push(event);
              }),
          },
        }),
      );
      yield* Deferred.await(observing);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }),
  );
  // Then cancellation is never converted to a warning-only success.
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(events.filter((event) => event._tag === "task.tree.complete")).toMatchObject([
    { summary: `${plan.name} check interrupted`, failed: 2 },
  ]);
});
