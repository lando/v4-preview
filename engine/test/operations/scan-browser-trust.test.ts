import { expect, test } from "bun:test";
import { CaError } from "@lando/sdk/errors";
import type { StartedService, TrustStoreChange } from "@lando/sdk/schema";
import { type CertificateAuthorityShape, EventService, UrlScanner } from "@lando/sdk/services";
import { TestCertificateAuthority, TestRuntimeProvider } from "@lando/sdk/test";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import * as LocalCaTrust from "../../src/http/local-ca-trust.ts";
import { scanAppUrls, scanSelectedAppUrls } from "../../src/operations/scan-app-urls.ts";
import { CertificateAuthorityResolver } from "../../src/plugins/certificate-authority-resolver.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { plan, web as plannedWeb } from "./start-progress-topology-support.ts";

const web = (url: string): StartedService => {
  const parsed = new URL(url);
  return {
    name: "web",
    state: "running",
    connections: [],
    routes: [
      {
        host: parsed.hostname,
        hostMatch: "exact",
        protocol: parsed.protocol === "https:" ? "https" : "http",
        port: parsed.protocol === "https:" ? 443 : 80,
        pathPrefix: "",
        url,
        endpoint: { port: 3000, transport: "tcp", names: [], primary: true },
        binding: "assigned",
        state: "active",
      },
    ],
  };
};

const local = web("https://web.lndo.site");
const scanInput = { plan, provider: TestRuntimeProvider, services: [local] };
const scanner = UrlScanner.of({
  id: "test",
  scan: (appId, { urls }) =>
    Effect.succeed({
      appId,
      endpoints: urls.map((url) => ({ ...url, verdict: "ready", reachable: true, statusCode: 200 })),
    }),
});

const harness = (refreshTrust: NonNullable<CertificateAuthorityShape["refreshTrust"]>, trusted = true) => {
  const warnings = makeCommandWarnings();
  const provide = <A, E>(effect: Effect.Effect<A, E, EventService>) =>
    effect.pipe(
      Effect.provideService(UrlScanner, scanner),
      Effect.provide(LocalCaTrust.layer),
      Effect.provideService(CertificateAuthorityResolver, {
        resolve: Effect.succeed({
          ...TestCertificateAuthority,
          root: TestCertificateAuthority.root.pipe(Effect.map((root) => ({ ...root, trusted }))),
          refreshTrust,
        }),
      }),
      Effect.provideService(CommandWarnings, warnings),
      Effect.provide(Events.layerRuntime),
    );
  return { provide, warnings: warnings.list };
};

test("activation probes and refreshes concurrently, announcing changed trust and one combined warning", async () => {
  const rows = [
    { id: "nss", name: "Firefox", location: "/profiles/changed", changed: true, state: "trusted" },
    { id: "nss", name: "Firefox", location: "/profiles/no-op", changed: false, state: "trusted" },
    { id: "nss", name: "Firefox", location: "/profiles/locked", changed: false, state: "untrusted" },
    { id: "nss", name: "Chromium", location: "/profiles/unreadable", changed: false, state: "unknown" },
  ] as const satisfies readonly TrustStoreChange[];

  const actual = await Effect.runPromise(
    Effect.gen(function* () {
      const scanStarted = yield* Deferred.make<void>();
      const refreshStarted = yield* Deferred.make<void>();
      const { provide, warnings } = harness(
        Deferred.succeed(refreshStarted, undefined).pipe(
          Effect.andThen(Deferred.await(scanStarted)),
          Effect.as(rows),
        ),
      );
      return yield* provide(
        Effect.gen(function* () {
          const checks = yield* scanAppUrls(scanInput).pipe(
            Effect.provideService(UrlScanner, {
              ...scanner,
              scan: (appId, options) =>
                Deferred.succeed(scanStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(refreshStarted)),
                  Effect.andThen(scanner.scan(appId, options)),
                ),
            }),
          );
          const notices = yield* (yield* EventService).query("message.info");
          return { checks, notices, warnings: yield* warnings };
        }),
      );
    }).pipe(Effect.timeout("2 seconds")),
  );

  expect(actual.checks?.map(({ verdict }) => verdict)).toEqual(["ready"]);
  expect(actual.notices.map(({ body }) => body)).toEqual([expect.stringContaining("/profiles/changed")]);
  expect(actual.warnings.map(({ code, context }) => [code, context?.state])).toEqual([
    ["LANDO_CA_TRUST_INCOMPLETE", "untrusted"],
  ]);
  expect(actual.warnings[0]?.message).toContain("/profiles/locked does not trust the local CA");
  expect(actual.warnings[0]?.message).toContain("/profiles/unreadable may not trust the local CA");
  expect(actual.warnings[0]?.remediation).toContain("`lando setup`");
});

test("one warning for unknown browser trust keeps each distinct remedy once", async () => {
  const unlock = "Unlock the certificate store in Firefox.";
  const importRoot = "Import rootCA.pem in Chromium.";
  const { provide, warnings } = harness(
    Effect.succeed([
      {
        id: "nss",
        name: "Firefox",
        location: "/profiles/work",
        changed: false,
        state: "unknown",
        remediation: unlock,
      },
      {
        id: "nss",
        name: "Firefox",
        location: "/profiles/home",
        changed: false,
        state: "unknown",
        remediation: unlock,
      },
      { id: "nss", name: "Chromium", changed: false, state: "unknown", remediation: importRoot },
    ]),
  );

  await Effect.runPromise(provide(scanAppUrls(scanInput)));

  const actual = await Effect.runPromise(warnings);
  expect(actual).toMatchObject([
    {
      code: "LANDO_CA_TRUST_INCOMPLETE",
      context: { state: "unknown" },
      remediation: `${unlock} ${importRoot}`,
    },
  ]);
  const [warning] = actual;
  expect(warning?.remediation?.split(unlock)).toHaveLength(2);
  expect(warning?.remediation?.split(importRoot)).toHaveLength(2);
});

test("activation escapes browser profile names and locations in trust notices", async () => {
  const rows = [
    {
      id: "nss",
      name: "Firefox `Work\nProfile",
      location: "/profiles/work\u202e",
      changed: true,
      state: "trusted",
    },
    {
      id: "nss",
      name: "Chromium `Test\nProfile",
      location: "/profiles/test\u202e",
      changed: false,
      state: "untrusted",
    },
  ] as const satisfies readonly TrustStoreChange[];
  const { provide } = harness(Effect.succeed(rows));

  const notices = await Effect.runPromise(
    provide(
      Effect.gen(function* () {
        yield* scanAppUrls(scanInput);
        const events = yield* EventService;
        const info = yield* events.query("message.info");
        const warnings = yield* events.query("message.warn");
        return {
          info: info.map(({ body }) => body),
          warnings: warnings
            .filter(({ code }) => code === "LANDO_CA_TRUST_INCOMPLETE")
            .map(({ body }) => body),
        };
      }),
    ),
  );

  expect(notices).toEqual({
    info: [expect.stringContaining("Firefox ?Work\\u000aProfile (/profiles/work\\u202e)")],
    warnings: [expect.stringContaining("Chromium ?Test\\u000aProfile at /profiles/test\\u202e")],
  });
});

test.each(["check", "untrusted-system", "public-https", "local-http", "parked"] as const)(
  "leaves browser trust untouched for %s",
  async (mode) => {
    const services =
      mode === "public-https"
        ? [web("https://example.com")]
        : mode === "local-http"
          ? [web("http://web.lndo.site")]
          : mode === "parked"
            ? [{ ...local, parked: true as const }]
            : [local];
    const input = { ...scanInput, services };
    let writes = 0;
    const { provide } = harness(
      Effect.sync(() => {
        writes += 1;
        return [];
      }),
      mode !== "untrusted-system",
    );

    await Effect.runPromise(provide(mode === "check" ? scanSelectedAppUrls(input) : scanAppUrls(input)));

    expect(writes).toBe(0);
  },
);

test("a published local HTTPS service can refresh browser trust with URL probing disabled", async () => {
  let refreshes = 0;
  const { provide } = harness(
    Effect.sync(() => {
      refreshes += 1;
      return [];
    }),
  );
  const disabled = {
    ...plan,
    services: {
      [plannedWeb.name]: {
        ...plannedWeb,
        scanner: { enabled: false, path: "/", okCodes: [], retries: 0, timeoutMs: 1000 },
      },
    },
  };

  expect(await Effect.runPromise(provide(scanAppUrls({ ...scanInput, plan: disabled })))).toEqual([]);
  expect(refreshes).toBe(1);
});

test.each(["timeout", "interruption"] as const)("settles a stalled trust refresh on %s", async (mode) => {
  const actual = await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const { provide, warnings } = harness(
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
        ),
      );

      const scan = yield* provide(scanAppUrls(scanInput)).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      if (mode === "interruption") yield* Fiber.interrupt(scan);
      else yield* TestClock.adjust("10 seconds");
      const exit = yield* Fiber.await(scan);
      return { exit, stopped: yield* Deferred.isDone(stopped), warnings: yield* warnings };
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
  );

  expect(actual.stopped).toBe(true);
  if (mode === "interruption") {
    expect(Exit.isFailure(actual.exit) && Cause.hasInterruptsOnly(actual.exit.cause)).toBe(true);
    expect(actual.warnings).toEqual([]);
  } else {
    expect(Exit.isSuccess(actual.exit)).toBe(true);
    expect(actual.warnings).toMatchObject([
      {
        code: "LANDO_CA_TRUST_INCOMPLETE",
        message: expect.stringMatching(
          /^Lando could not check whether browsers trust the local CA:.*time limit/u,
        ),
        remediation: expect.stringContaining("`lando setup`"),
      },
    ]);
  }
});

test("keeps the check result when the authority reports a refresh error", async () => {
  const { provide, warnings } = harness(
    Effect.fail(
      new CaError({
        caId: "test",
        message: "The browser store is read-only.",
        remediation: "Repair browser profile permissions.",
      }),
    ),
  );

  const checks = await Effect.runPromise(provide(scanAppUrls(scanInput)));

  expect(checks?.map(({ verdict }) => verdict)).toEqual(["ready"]);
  expect(await Effect.runPromise(warnings)).toMatchObject([
    {
      code: "LANDO_CA_TRUST_INCOMPLETE",
      message: "Lando could not check whether browsers trust the local CA: The browser store is read-only.",
      remediation: expect.stringContaining("`lando setup`"),
    },
  ]);
});
