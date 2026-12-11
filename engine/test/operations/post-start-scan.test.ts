import { describe, expect, test } from "bun:test";
import { LocalCaTrustSource } from "@lando/http-client/local-ca-trust";
import { ScannerError } from "@lando/sdk/errors";
import { LandoEvent } from "@lando/sdk/events";
import { GlobalConfig, type ListenerObservation, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import {
  ConfigService,
  type EventServiceShape,
  type ScanEndpoint,
  type UrlScannerShape,
} from "@lando/sdk/services";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect";
import { runPostStartScan } from "../../src/operations/post-start-scan.ts";
import { plan, web } from "./start-progress-topology-support.ts";

const url = "http://localhost:8080/";
const target = { service: web.name, url };
const parentId = `start-scan-${plan.id}`;
const taskId = `${parentId}:http:web:${url}`;
const label = `web ${url}`;
const endpoint = (overrides: Partial<ScanEndpoint> = {}): ScanEndpoint => ({
  ...target,
  reachable: true,
  verdict: "ready",
  outcome: "green",
  statusCode: 200,
  ...overrides,
});
const collector = () => {
  const published: LandoEvent[] = [];
  return {
    published,
    publish: (event: Parameters<EventServiceShape["publish"]>[0]) =>
      Effect.sync(() => {
        if (Schema.is(LandoEvent)(event)) published.push(event);
      }),
  };
};
const scannerReturning = (endpoints: ReadonlyArray<ScanEndpoint>): UrlScannerShape => ({
  id: "stub",
  scan: (appId, options) =>
    Effect.succeed({
      appId,
      endpoints: endpoints.filter((row) =>
        options?.urls?.some((url) => url.service === row.service && url.url === row.url),
      ),
    }),
});
const project = (events: ReadonlyArray<LandoEvent>) =>
  events.map((event) => {
    switch (event._tag) {
      case "task.tree.start":
        return [event._tag, event.parentId, event.label, event.children];
      case "task.start":
        return [event._tag, event.taskId, event.label];
      case "task.complete":
        return [event._tag, event.taskId, event.summary, event.outcome];
      case "task.fail":
        return [event._tag, event.taskId, event.summary];
      case "task.detail":
        return [event._tag, event.taskId, event.stream, event.line];
      case "task.tree.complete":
        return [event._tag, event.summary, event.succeeded, event.failed];
      case "message.warn":
        return [event._tag, event.body, event.code, event.context];
      default:
        throw new Error(`Unexpected event: ${event._tag}`);
    }
  });
const opening = [
  ["task.tree.start", parentId, `Checking ${plan.name}`, [{ id: taskId, label }]],
  ["task.start", taskId, label],
];

const routedTarget = {
  service: web.name,
  url: "http://app.example.test/",
  via: "route" as const,
};
const scannedService: ServicePlan = makeServicePlanFixture({
  ...web,
  endpoints: [{ kind: "internal", protocol: "http", port: 3000, primary: true }],
  listenerAuthority: { owner: "application", daemon: "node", port: 3000, variables: ["PORT"] },
});
const scannedPlan = { ...plan, services: { [web.name]: scannedService } };
const routedListenerTarget = {
  ...routedTarget,
  endpoint: { port: 3000, transport: "tcp", names: [], primary: true } as const,
};
const observedListener: ListenerObservation = {
  service: "web",
  port: 3000,
  transport: "tcp",
  basis: "primary-endpoint",
  state: "not-listening",
  listening: [],
};
const warningOf = (events: ReadonlyArray<LandoEvent>) =>
  events.find((event) => event._tag === "message.warn");

const configFor = (defaultDomain: string) => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({ proxy: { defaultDomain } });
  return ConfigService.of({
    load: Effect.succeed(config),
    get: <K extends keyof GlobalConfig>(key: K) => Effect.succeed(config[key]),
  });
};

describe("runPostStartScan causes", () => {
  test.each([
    {
      label: "a name under the public wildcard while the default domain is custom",
      hostname: "app.lndo.site",
      defaultDomain: "lndo.test",
      expected: [
        "relies on public DNS",
        "offline",
        "loopback answers",
        "*.lndo.site to 127.0.0.1",
        "hosts entry for app.lndo.site",
      ],
      absent: ["lando doctor"],
    },
    {
      label: "a name under a configured subdomain of the public wildcard",
      hostname: "app.dev.lndo.site",
      defaultDomain: "dev.lndo.site",
      expected: ["*.lndo.site to 127.0.0.1", "loopback answers", "lando doctor"],
    },
    {
      label: "a name under the public wildcard spelled in capitals",
      hostname: "APP.LNDO.SITE",
      defaultDomain: "LNDO.SITE",
      expected: ["*.lndo.site to 127.0.0.1", "loopback answers", "lando doctor"],
    },
    {
      label: "a name under a custom default domain",
      hostname: "app.example.test",
      defaultDomain: "example.test",
      expected: [
        "Lando does not configure DNS for example.test",
        "*.example.test",
        "127.0.0.1",
        "lando doctor",
      ],
    },
    {
      label: "the bare default domain",
      hostname: "lndo.site",
      defaultDomain: "lndo.site",
      expected: ["hosts-file entry or local DNS rule that resolves lndo.site to 127.0.0.1"],
      absent: ["Public DNS", "lando doctor", "Lando does not configure DNS"],
    },
    {
      label: "any other name",
      hostname: "idle.scan-verdicts.invalid",
      defaultDomain: undefined,
      expected: ["hosts-file entry or local DNS rule that resolves idle.scan-verdicts.invalid to 127.0.0.1"],
      absent: ["lando doctor"],
    },
  ])(
    "gives DNS advice for $label without reading listeners",
    async ({ hostname, defaultDomain, expected, absent = [] }) => {
      // Given a route whose hostname does not resolve in its domain class.
      const target = { ...routedListenerTarget, url: `http://${hostname}/` };
      const events = collector();
      let observations = 0;
      const scan = runPostStartScan({
        plan: scannedPlan,
        urls: [target],
        scanner: scannerReturning([
          endpoint({
            ...target,
            reachable: false,
            verdict: "lando-error",
            cause: "dns",
            detail: "getaddrinfo ENOTFOUND",
          }),
        ]),
        observeListener: () => {
          observations++;
          return Effect.succeed(observedListener);
        },
        events,
      });
      // When the scan finishes.
      const checks = await Effect.runPromise(
        defaultDomain === undefined
          ? scan
          : scan.pipe(Effect.provideService(ConfigService, configFor(defaultDomain))),
      );
      // Then the advice fits the domain class and points at DNS, not the service listener.
      expect(observations).toBe(0);
      expect(checks[0]).toMatchObject({ verdict: "lando-error", cause: "dns" });
      const warning = warningOf(events.published);
      expect(warning).toMatchObject({
        code: "LANDO_URL_UNREACHABLE",
        context: { url: target.url, cause: "dns" },
      });
      if (warning?._tag !== "message.warn") throw new Error("Expected a warning");
      expect(checks[0]?.next).toBe(warning.remediation);
      for (const fact of expected) expect(warning.remediation).toContain(fact);
      for (const fact of absent) expect(warning.remediation).not.toContain(fact);
      expect(warning.body).not.toContain("Make web listen");
    },
  );

  test("offers the issuer CA first for a missing custom CA and reads no listener", async () => {
    // Given a trust failure that a CA can fix.
    const events = collector();
    let observations = 0;
    // When the scan finishes.
    await Effect.runPromise(
      runPostStartScan({
        plan,
        urls: [routedTarget],
        scanner: scannerReturning([
          endpoint({
            ...routedTarget,
            reachable: false,
            verdict: "lando-error",
            cause: "tls",
            trustKind: "missing-custom-ca",
          }),
        ]),
        observeListener: () => {
          observations++;
          return Effect.succeed(observedListener);
        },
        events,
      }),
    );
    // Then the issuer CA is named first, with Lando's root as the conditional follow-up.
    expect(observations).toBe(0);
    const warning = warningOf(events.published);
    if (warning?._tag !== "message.warn") throw new Error("Expected a warning");
    expect(warning.remediation).toContain("network.ca.certs");
    expect(warning.remediation).toContain("LANDO_NETWORK_CA_CERTS");
    expect(warning.remediation).toContain("If Lando issued this certificate");
    expect(warning.remediation).toContain("lando setup");
  });

  test.each([
    {
      label: "an invalid certificate",
      trustKind: "certificate-invalid" as const,
      advice: "failed verification",
    },
    { label: "TLS interception", trustKind: "tls-interception" as const, advice: "intercepting TLS" },
    { label: "a handshake failure", trustKind: undefined, advice: "TLS negotiation" },
  ])("gives cause-specific advice for $label", async ({ trustKind, advice }) => {
    // Given a TLS failure that the local CA does not fix.
    const events = collector();
    // When the scan finishes.
    await Effect.runPromise(
      runPostStartScan({
        plan,
        urls: [routedTarget],
        scanner: scannerReturning([
          endpoint({
            ...routedTarget,
            reachable: false,
            verdict: "lando-error",
            cause: "tls",
            ...(trustKind === undefined ? {} : { trustKind }),
          }),
        ]),
        events,
      }),
    );
    // Then the advice names the actual problem.
    const warning = warningOf(events.published);
    if (warning?._tag !== "message.warn") throw new Error("Expected a warning");
    expect(warning.remediation).toContain(advice);
    expect(warning.remediation).not.toContain("lando setup");
  });

  test("names the router path for a connection failure on a route", async () => {
    // Given a routed connection that failed before the router answered.
    const events = collector();
    // When the scan finishes.
    await Effect.runPromise(
      runPostStartScan({
        plan,
        urls: [routedTarget],
        scanner: scannerReturning([
          endpoint({ ...routedTarget, reachable: false, verdict: "lando-error", cause: "connection" }),
        ]),
        events,
      }),
    );
    // Then the advice does not claim the service listener is at fault.
    const warning = warningOf(events.published);
    if (warning?._tag !== "message.warn") throw new Error("Expected a warning");
    expect(warning.remediation).toContain("app.example.test");
    expect(warning.remediation).toContain("lando doctor");
    expect(warning.remediation).toContain("NO_PROXY");
    expect(warning.remediation).not.toContain("Make web listen");
  });

  test.each([
    {
      label: "a proxy authentication refusal",
      trustKind: "proxy-authentication" as const,
      advice: "requires authentication",
    },
    {
      label: "a proxy tunnel refusal",
      trustKind: "proxy-tunnel-refused" as const,
      advice: "refused the connection",
    },
  ])("gives proxy-path advice for $label without reading the listener", async ({ trustKind, advice }) => {
    // Given a proxy or firewall failure on a routed URL.
    const events = collector();
    let observations = 0;
    // When the scan finishes.
    await Effect.runPromise(
      runPostStartScan({
        plan: scannedPlan,
        urls: [routedListenerTarget],
        scanner: scannerReturning([
          endpoint({
            ...routedListenerTarget,
            reachable: false,
            verdict: "lando-error",
            cause: "proxy",
            trustKind,
          }),
        ]),
        observeListener: () => {
          observations++;
          return Effect.succeed(observedListener);
        },
        events,
      }),
    );
    // Then the advice fits the observed kind and the service listener is untouched.
    expect(observations).toBe(0);
    const warning = warningOf(events.published);
    if (warning?._tag !== "message.warn") throw new Error("Expected a warning");
    expect(warning.remediation).toContain(advice);
    expect(warning.remediation).not.toContain("Make web listen");
  });

  test("reports a blocked network path with advice but no cause and no listener read", async () => {
    // Given a failure that does not identify a proxy.
    const events = collector();
    let observations = 0;
    // When the scan finishes.
    const checks = await Effect.runPromise(
      runPostStartScan({
        plan: scannedPlan,
        urls: [routedListenerTarget],
        scanner: scannerReturning([
          endpoint({
            ...routedListenerTarget,
            reachable: false,
            verdict: "lando-error",
            trustKind: "blocked-endpoint",
          }),
        ]),
        observeListener: () => {
          observations++;
          return Effect.succeed(observedListener);
        },
        events,
      }),
    );
    // Then nothing claims a proxy, and the path gets its own advice without touching the listener.
    expect(observations).toBe(0);
    expect(checks[0]?.cause).toBeUndefined();
    const warning = warningOf(events.published);
    if (warning?._tag !== "message.warn") throw new Error("Expected a warning");
    expect(warning.context).toEqual({ url: routedListenerTarget.url });
    expect(warning.remediation).toContain("network path to this endpoint is blocked");
    expect(warning.remediation).not.toContain("refused the request");
  });

  test("drops a cause a scanner attaches to a non-failure verdict", async () => {
    // Given a scanner substitute that labels an expected result with a cause.
    const events = collector();
    let observations = 0;
    // When the scan finishes.
    const checks = await Effect.runPromise(
      runPostStartScan({
        plan: scannedPlan,
        urls: [routedListenerTarget],
        scanner: scannerReturning([
          endpoint({
            ...routedListenerTarget,
            verdict: "expected",
            reachable: false,
            cause: "upstream",
          }),
        ]),
        observeListener: () => {
          observations++;
          return Effect.succeed(observedListener);
        },
        events,
      }),
    );
    // Then only a Lando failure carries a cause, and nothing reads the listener for it.
    expect(observations).toBe(0);
    expect(checks[0]?.verdict).toBe("expected");
    expect(checks[0]?.cause).toBeUndefined();
    expect(checks[0]?.next).toBeUndefined();
    expect(warningOf(events.published)).toBeUndefined();
  });

  test("does not ask about local CA trust for a target it will not request", async () => {
    // Given a skipped HTTPS target whose rewritten host would look local to the CA check.
    const events = collector();
    let preparations = 0;
    const problem = "https://127.1:8443/ is not a URL Lando can request";
    // When the scan finishes.
    await Effect.runPromise(
      runPostStartScan({
        plan,
        urls: [{ service: web.name, url: "https://127.1:8443/", problem }],
        scanner: scannerReturning([]),
        events,
      }).pipe(
        Effect.provideService(
          LocalCaTrustSource,
          LocalCaTrustSource.of({
            prepare: () => {
              preparations++;
              return Effect.succeed({ pem: "pem", isLocalHost: () => true });
            },
            trusted: Effect.succeed(false),
          }),
        ),
      ),
    );
    // Then the local CA is never consulted for an address Lando refused to request.
    expect(preparations).toBe(0);
  });

  test("adds no remediation for an unmatched route", async () => {
    // Given a hostname no route matched.
    const events = collector();
    // When the scan finishes.
    const checks = await Effect.runPromise(
      runPostStartScan({
        plan,
        urls: [routedTarget],
        scanner: scannerReturning([
          endpoint({
            ...routedTarget,
            reachable: false,
            verdict: "lando-error",
            routerMarker: "no-route",
            statusCode: 404,
          }),
        ]),
        events,
      }),
    );
    // Then the check reports the cause without inventing advice.
    expect(checks[0]).toMatchObject({ verdict: "lando-error", cause: "no-route" });
    expect(checks[0]?.next).toBeUndefined();
    const warning = warningOf(events.published);
    expect(warning).toMatchObject({ context: { url: routedTarget.url, cause: "no-route" } });
    expect(warning).not.toHaveProperty("remediation");
  });

  test.each([
    {
      label: "a reattributed routed 502",
      evidence: observedListener,
      summary: "1 unreachable",
    },
    {
      label: "a routed 502 from a listening service",
      evidence: {
        ...observedListener,
        state: "listening" as const,
        listening: [{ port: 3000, address: "0.0.0.0" }],
      },
      summary: "1 URL returned errors",
    },
  ])("counts $label in the summary", async ({ evidence, summary }) => {
    // Given a routed gateway status and the service's observed listener.
    const events = collector();
    // When the scan finishes.
    await Effect.runPromise(
      runPostStartScan({
        plan: scannedPlan,
        urls: [routedListenerTarget],
        scanner: scannerReturning([
          endpoint({
            ...routedListenerTarget,
            reachable: true,
            verdict: "service-error",
            outcome: "yellow",
            statusCode: 502,
          }),
        ]),
        observeListener: () => Effect.succeed(evidence),
        events,
      }),
    );
    // Then the final verdict drives the summary count.
    const settled = events.published.find((event) => event._tag === "task.tree.complete");
    if (settled?._tag !== "task.tree.complete") throw new Error("Expected a settled tree");
    expect(settled.summary).toContain(summary);
  });
});

describe("runPostStartScan", () => {
  test("app errors are neutral result data, not command warnings", async () => {
    const events = collector();
    const result = await Effect.runPromise(
      runPostStartScan({
        scanner: scannerReturning([endpoint({ verdict: "app-error", outcome: "yellow", statusCode: 500 })]),
        plan,
        events,
        urls: [target],
      }),
    );
    expect(result).toMatchObject([
      { id: `http:web:${url}`, kind: "http", verdict: "app-error", statusCode: 500 },
    ]);
    expect(project(events.published)).toEqual([
      ...opening,
      ["task.complete", taskId, `${label} · your app returned 500`, "info"],
      ["task.tree.complete", `${plan.name} checked · 1 URL returned errors`, 1, 0],
    ]);
  });

  test.each([
    ["no-route", "no route matched this hostname"],
    ["upstream-unreachable", "the router could not reach web"],
  ])("explains router marker %s as a Lando failure", async (routerMarker, detail) => {
    const events = collector();
    const result = await Effect.runPromise(
      runPostStartScan({
        scanner: scannerReturning([endpoint({ verdict: "lando-error", routerMarker, statusCode: 404 })]),
        plan,
        events,
        urls: [target],
      }),
    );
    expect(result[0]?.detail).toBe(detail);
    expect(events.published.filter((event) => event._tag === "message.warn")).toMatchObject([
      {
        code: "LANDO_URL_UNREACHABLE",
        body: `Lando could not reach ${url}: ${detail}`,
        context: { url },
      },
    ]);
  });
  test("publishes the exact all-green task lifecycle and forwards plan and singleton URL", async () => {
    const events = collector();
    const scanner: UrlScannerShape = {
      ...scannerReturning([]),
      scan: (appId, options) => {
        expect(appId).toBe(plan.id);
        expect(options?.plan).toBe(plan);
        expect(options?.urls).toEqual([target]);
        return Effect.succeed({ appId, endpoints: [endpoint()] });
      },
    };
    await Effect.runPromise(runPostStartScan({ scanner, plan, events, urls: [target] }));
    expect(project(events.published)).toEqual([
      ...opening,
      ["task.complete", taskId, `${label} · 200`, undefined],
      ["task.tree.complete", `${plan.name} answered on 1 URL`, 1, 0],
    ]);
  });

  test("settles mixed verdicts independently and preserves envelope warnings", async () => {
    const events = collector();
    const endpoints = [
      endpoint(),
      endpoint({ url: `${url}yellow`, verdict: "service-error", outcome: "yellow", statusCode: 502 }),
      endpoint({
        service: ServiceName.make("api"),
        url: `${url}red`,
        outcome: "red",
        verdict: "lando-error",
        reachable: false,
        detail: "connection refused",
      }),
    ];
    await Effect.runPromise(
      runPostStartScan({ scanner: scannerReturning(endpoints), plan, events, urls: endpoints }),
    );
    const ids = [taskId, `${parentId}:http:web:${url}yellow`, `${parentId}:http:api:${url}red`] as const;
    const summaries = [
      `${label} · 200`,
      `web ${url}yellow · web server returned 502`,
      `api ${url}red · unreachable: connection refused`,
    ];
    expect(project(events.published)).toEqual([
      [
        "task.tree.start",
        parentId,
        `Checking ${plan.name}`,
        [
          { id: ids[0], label },
          { id: ids[1], label: `web ${url}yellow` },
          { id: ids[2], label: `api ${url}red` },
        ],
      ],
      ["task.start", ids[0], label],
      ["task.complete", ids[0], summaries[0], undefined],
      ["task.start", ids[1], `web ${url}yellow`],
      ["task.complete", ids[1], summaries[1], "warn"],
      ["task.start", ids[2], `api ${url}red`],
      ["task.complete", ids[2], summaries[2], "warn"],
      [
        "message.warn",
        `Lando could not reach ${url}red: connection refused`,
        "LANDO_URL_UNREACHABLE",
        { url: `${url}red` },
      ],
      ["task.tree.complete", `${plan.name} checked · 1 URL returned errors, 1 unreachable`, 3, 0],
    ]);
  });

  test("settles an idle check as info and carries the next step without a warning", async () => {
    const events = collector();
    const detail = "nothing is listening on port 3000 yet";
    const next = "Start your server or set `command:` in your Landofile.";
    const checks = await Effect.runPromise(
      runPostStartScan({
        scanner: scannerReturning([
          endpoint({
            verdict: "expected",
            statusCode: 502,
            detail,
            next,
            routerMarker: "upstream-unreachable",
          }),
        ]),
        plan,
        events,
        urls: [target],
      }),
    );
    expect(checks[0]).toMatchObject({ verdict: "expected", statusCode: 502, detail, next });
    const rows = project(events.published);
    expect(rows[2]).toEqual([
      "task.complete",
      taskId,
      `${label} · expected: ${detail}; start your server or set \`command:\` in your Landofile.`,
      "info",
    ]);
    expect(events.published.some((event) => event._tag === "message.warn")).toBe(false);
  });

  test("warns for one failed scan without failing start or losing other URL verdicts", async () => {
    const events = collector();
    const scanner: UrlScannerShape = {
      ...scannerReturning([]),
      scan: (appId, options) =>
        options?.urls?.[0]?.url === url
          ? Effect.fail(
              new ScannerError({
                message: "scan blew up",
                scannerId: "stub",
                remediation: "Start the app services, then re-run URL checks (scanner `stub`).",
              }),
            )
          : Effect.succeed({ appId, endpoints: [endpoint({ url: `${url}ready` })] }),
    };
    await Effect.runPromise(
      runPostStartScan({ scanner, plan, events, urls: [target, { ...target, url: `${url}ready` }] }),
    );
    expect(project(events.published)).toEqual([
      [
        "task.tree.start",
        parentId,
        `Checking ${plan.name}`,
        [
          { id: taskId, label },
          { id: `${parentId}:http:web:${url}ready`, label: `web ${url}ready` },
        ],
      ],
      ["task.start", taskId, label],
      ["task.complete", taskId, `${label} · unreachable: scan blew up`, "warn"],
      ["message.warn", `Lando could not reach ${url}: scan blew up`, "LANDO_URL_UNREACHABLE", { url }],
      ["task.start", `${parentId}:http:web:${url}ready`, `web ${url}ready`],
      ["task.complete", `${parentId}:http:web:${url}ready`, `web ${url}ready · 200`, undefined],
      ["task.tree.complete", `${plan.name} checked · 1 unreachable`, 2, 0],
    ]);
  });

  test("settles an unrequestable address without probing and warns naming it", async () => {
    const events = collector();
    const problemUrl = "http://web.123:8000/";
    const problem = "The URL parser rejected the hostname.";
    let calls = 0;
    const scanner: UrlScannerShape = {
      ...scannerReturning([]),
      scan: (appId) => {
        calls++;
        return Effect.succeed({ appId, endpoints: [] });
      },
    };
    const checks = await Effect.runPromise(
      runPostStartScan({ scanner, plan, events, urls: [{ service: web.name, url: problemUrl, problem }] }),
    );
    expect(calls).toBe(0);
    expect(checks).toMatchObject([{ verdict: "lando-error", detail: problem }]);
    expect(checks[0]?.listener).toBeUndefined();
    expect(checks[0]?.cause).toBeUndefined();
    const warnings = events.published.filter((event) => event._tag === "message.warn");
    expect(warnings).toMatchObject([{ code: "LANDO_URL_UNREACHABLE", context: { url: problemUrl } }]);
    expect(warnings[0]?.body).toContain(problemUrl);
    expect(warnings[0]?.body).toContain(problem);
    expect(warnings[0]?.remediation).toMatch(/edit.*route hostname/iu);
  });

  test("publishes only non-green attempt details before settling", async () => {
    const events = collector();
    const scanner: UrlScannerShape = {
      ...scannerReturning([]),
      scan: (appId, options) =>
        Effect.gen(function* () {
          yield* options?.onAttempt?.({
            ...target,
            attempt: 1,
            maxAttempts: 2,
            outcome: "yellow",
            verdict: "service-error",
            statusCode: 502,
            detail: "HTTP 502",
          }) ?? Effect.void;
          yield* options?.onAttempt?.({
            ...target,
            attempt: 2,
            maxAttempts: 2,
            outcome: "green",
            verdict: "ready",
            statusCode: 200,
            detail: "HTTP 200",
          }) ?? Effect.void;
          return { appId, endpoints: [endpoint()] };
        }),
    };
    await Effect.runPromise(runPostStartScan({ scanner, plan, events, urls: [target] }));
    expect(project(events.published)).toEqual([
      ...opening,
      ["task.detail", taskId, "stderr", "attempt 1/2: HTTP 502"],
      ["task.complete", taskId, `${label} · 200`, undefined],
      ["task.tree.complete", `${plan.name} answered on 1 URL`, 1, 0],
    ]);
  });

  test("external cancellation settles the tree and still interrupts", async () => {
    const events = collector();
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const probing = yield* Deferred.make<void>();
        const scanner: UrlScannerShape = {
          ...scannerReturning([]),
          scan: () => Deferred.succeed(probing, undefined).pipe(Effect.andThen(Effect.never)),
        };
        const fiber = yield* Effect.forkChild(runPostStartScan({ scanner, plan, events, urls: [target] }));
        yield* Deferred.await(probing);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(project(events.published)).toEqual([
      ...opening,
      ["task.fail", taskId, `${plan.name} check interrupted`],
      ["task.tree.complete", `${plan.name} check interrupted`, 0, 1],
    ]);
  });
});
