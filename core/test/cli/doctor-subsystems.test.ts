import { describe, expect, test } from "bun:test";
import { EventPublicationObserver, layer as eventLayer } from "@lando/engine/services/event-service";
import { makeUnavailableRouter } from "@lando/engine/subsystems/proxy/api";
import { makeLandoPaths } from "@lando/paths";
import { ProxyError } from "@lando/sdk/errors";
import {
  GlobalConfig,
  HostChangeId,
  type RouterFallbackReason,
  type RouterPortSelection,
  StreamFrame,
} from "@lando/sdk/schema";
import { ConfigService, InteractionService, PathsService, RouterService } from "@lando/sdk/services";
import { makeTestRouterService } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import type { CertsDoctorStatus } from "../../src/cli/commands/doctor-certs-status.ts";
import { certsSubsystemCheck } from "../../src/cli/commands/doctor-certs-status.ts";
import { DoctorFinding, type DoctorSectionResult } from "../../src/cli/commands/doctor-contract.ts";
import { HostDnsResolver } from "../../src/cli/commands/doctor-host-dns.ts";
import { renderDoctorReport } from "../../src/cli/commands/doctor-render-text.ts";
import { makeDoctorReport } from "../../src/cli/commands/doctor-report.ts";
import { HOST_DNS_SPEC, PROXY_SPEC } from "../../src/cli/commands/doctor-subsystem-checks.ts";
import { subsystemDoctor } from "../../src/cli/commands/doctor-subsystems.ts";
import { renderDoctorReportAsNdjson } from "./doctor-report-fixture";
import { DefaultSubsystemDoctorLayer, doctorPathsLayer } from "./doctor-subsystem-fixture.ts";

const EXPECTED_SUBSYSTEMS = ["router", "ssh", "host-dns"] as const;

const dnsLayer = (addresses: ReadonlyArray<string>) =>
  Layer.succeed(HostDnsResolver, HostDnsResolver.of({ lookup: () => Effect.succeed(addresses) }));

const runDefault = (): Promise<DoctorSectionResult> =>
  Effect.runPromise(
    subsystemDoctor().pipe(Effect.provide(dnsLayer([])), Effect.provide(DefaultSubsystemDoctorLayer)),
  );

const inspectRouter = async ({
  selection,
  running = true,
  fix = false,
  afterSetup,
  portHelper = true,
}: {
  readonly selection?: RouterPortSelection;
  readonly running?: boolean;
  readonly fix?: boolean;
  readonly afterSetup?: RouterPortSelection;
  readonly portHelper?: boolean;
}) => {
  const router = makeTestRouterService();
  let selected = selection;
  if (running) await Effect.runPromise(Effect.scoped(router.setup({ defaultDomain: "lndo.site" })));
  const layer = Layer.succeed(
    RouterService,
    RouterService.of({
      ...router,
      id: "traefik",
      portSelection: Effect.sync(() => selected),
      setup: (config, options) =>
        router.setup(config, options).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              selected = afterSetup ?? selection;
            }),
          ),
        ),
    }),
  );
  const config = Schema.decodeUnknownSync(GlobalConfig)({ router: { portHelper } });
  const result = await Effect.runPromise(
    subsystemDoctor({ fix }).pipe(
      Effect.provide(Layer.merge(layer, doctorPathsLayer)),
      Effect.provideService(ConfigService, {
        load: Effect.succeed(config),
        get: (key) => Effect.succeed(config[key]),
      }),
    ),
  );
  const deferred = result.fixes?.find(({ check }) => check === "router");
  const checks = deferred === undefined ? result.checks : await Effect.runPromise(deferred.run);
  return checks.find(({ name }) => name === "router");
};

const needsHelper: RouterPortSelection = {
  mode: "needs-helper",
  bindAddress: "127.0.0.1",
  http: { port: 8080, preferredPort: 80, fallbackReason: "unknown" },
  https: { port: 8443, preferredPort: 443, fallbackReason: "unknown" },
};

const fallbackSelection = (
  http: RouterFallbackReason | undefined,
  https: RouterFallbackReason | undefined,
): RouterPortSelection => ({
  mode: "fallback",
  bindAddress: "127.0.0.1",
  http: http === undefined ? { port: 80, preferredPort: 80 } : { ...needsHelper.http, fallbackReason: http },
  https:
    https === undefined ? { port: 443, preferredPort: 443 } : { ...needsHelper.https, fallbackReason: https },
});

describe("meta:doctor subsystem checks", () => {
  test("names ingress and host DNS checks distinctly", () => {
    expect(PROXY_SPEC.name).toBe("router");
    expect(HOST_DNS_SPEC.name).toBe("host-dns");
  });

  test("aggregates one check per subsystem with a {status, severity, context, solution} record", async () => {
    const result = await runDefault();

    expect(result.checks.map((check) => check.name)).toEqual([...EXPECTED_SUBSYSTEMS]);
    for (const check of result.checks) {
      expect(["pass", "warn", "fail"]).toContain(check.status);
      expect(["info", "warn", "error"]).toContain(check.severity);
      expect(check.context.subsystem).toBe(check.name);
      if (check.name !== "host-dns") expect(typeof check.context.subsystemId).toBe("string");
      expect(Array.isArray(check.solutions)).toBe(true);
    }
  });

  test("covers a failing-state check per subsystem with a recovery-classified solution", async () => {
    const result = await runDefault();
    const failing = result.checks.filter((check) => check.status !== "pass");

    expect(failing.length).toBeGreaterThanOrEqual(1);
    for (const check of failing) {
      expect(check.solutions.length).toBeGreaterThanOrEqual(1);
      const solution = check.solutions[0];
      expect(solution?.description.length).toBeGreaterThan(0);
      if (check.recovery === "automatic") {
        expect(solution?.kind).toBe("automatic");
        expect(solution?.command).toBe("lando doctor --fix");
      } else {
        expect(solution?.kind).toBe("manual");
        // Host DNS and an unselectable router have no single command that repairs them.
        if (check.name !== "host-dns" && check.name !== "router") expect(solution?.command).toBeDefined();
      }
    }
    const manual = failing.filter((check) => check.recovery === "manual");
    expect(manual.length).toBeGreaterThanOrEqual(1);
    expect(
      manual
        .filter((check) => check.name !== "host-dns" && check.name !== "router")
        .every((check) => check.solutions[0]?.command === "lando setup"),
    ).toBe(true);
  });

  test("host-dns check surfaces structured DNS observations", async () => {
    const result = await runDefault();
    const hostDns = result.checks.find((check) => check.name === "host-dns");

    expect(hostDns?.context).toEqual({
      subsystem: "host-dns",
      baseDomain: "lndo.site",
      loopback: "127.0.0.1",
      dnsHostname: "lando-doctor-probe.lndo.site",
      dnsResolved: "false",
    });
  });

  test("passes host DNS when the hostname resolves to loopback", async () => {
    const result = await Effect.runPromise(
      subsystemDoctor().pipe(
        Effect.provide(dnsLayer(["127.0.0.1"])),
        Effect.provide(DefaultSubsystemDoctorLayer),
      ),
    );
    const hostDns = result.checks.find((check) => check.name === "host-dns");
    expect(hostDns).toMatchObject({
      status: "pass",
      severity: "info",
      context: {
        dnsHostname: "lando-doctor-probe.lndo.site",
        dnsResolved: "true",
      },
      solutions: [],
    });
  });

  test("warns with manual DNS remediation when the resolver cannot resolve hostnames", async () => {
    const result = await runDefault();
    const hostProxy = result.checks.find((check) => check.name === "host-dns");
    expect(hostProxy?.status).toBe("warn");
    expect(hostProxy?.context.dnsResolved).toBe("false");
    expect(hostProxy?.solutions[0]?.description).toContain("Add a local DNS rule");
    expect(hostProxy?.solutions[0]?.command).toBeUndefined();
  });

  test("warns when host DNS resolves away from the configured loopback", async () => {
    const result = await Effect.runPromise(
      subsystemDoctor().pipe(
        Effect.provide(dnsLayer(["192.0.2.1"])),
        Effect.provide(DefaultSubsystemDoctorLayer),
      ),
    );
    const hostProxy = result.checks.find((check) => check.name === "host-dns");
    expect(hostProxy?.status).toBe("warn");
    expect(hostProxy?.context.dnsAddresses).toEqual(["192.0.2.1"]);
  });

  test("skips manual DNS recovery when fix is requested", async () => {
    const result = await Effect.runPromise(
      subsystemDoctor({ fix: true }).pipe(
        Effect.provide(dnsLayer([])),
        Effect.provide(DefaultSubsystemDoctorLayer),
      ),
    );
    const hostProxy = result.checks.find((check) => check.name === "host-dns");
    expect(hostProxy?.status).toBe("warn");
    expect(hostProxy?.context.fixOutcome).toBe("skipped-manual");
    expect(hostProxy?.context.dnsResolved).toBe("false");
    expect(hostProxy?.solutions[0]?.kind).toBe("manual");
    expect(hostProxy?.solutions[0]?.command).toBeUndefined();
  });

  test("reports lookup failures as unresolved without leaking resolver errors", async () => {
    const result = await Effect.runPromise(
      subsystemDoctor().pipe(
        Effect.provide(
          Layer.succeed(
            HostDnsResolver,
            HostDnsResolver.of({
              lookup: () => Effect.fail(new Error("sensitive resolver detail")),
            }),
          ),
        ),
        Effect.provide(DefaultSubsystemDoctorLayer),
      ),
    );
    const hostProxy = result.checks.find((check) => check.name === "host-dns");
    expect(hostProxy?.status).toBe("warn");
    expect(hostProxy?.context.dnsResolved).toBe("false");
    expect(JSON.stringify(hostProxy)).not.toContain("sensitive resolver detail");
  });

  test("bounds a stalled host DNS lookup and reports it as unresolved", async () => {
    const started = performance.now();
    const result = await Effect.runPromise(
      subsystemDoctor().pipe(
        Effect.provide(Layer.succeed(HostDnsResolver, HostDnsResolver.of({ lookup: () => Effect.never }))),
        Effect.provide(DefaultSubsystemDoctorLayer),
      ),
    );
    const hostProxy = result.checks.find((check) => check.name === "host-dns");
    expect(hostProxy?.status).toBe("warn");
    expect(hostProxy?.context.dnsResolved).toBe("false");
    expect(performance.now() - started).toBeLessThan(3000);
  });

  test("runs with only the six subsystem layers", async () => {
    const result = await Effect.runPromise(
      subsystemDoctor().pipe(Effect.provide(DefaultSubsystemDoctorLayer)),
    );
    expect(result.checks.length).toBe(EXPECTED_SUBSYSTEMS.length);
  });

  test("reports a ready subsystem as pass with no remediation when a real implementation is wired", async () => {
    const proxyService = RouterService.of({ ...makeTestRouterService(), id: "traefik" });
    await Effect.runPromise(Effect.scoped(proxyService.setup({ defaultDomain: "lndo.site" })));
    const readyProxy = Layer.succeed(RouterService, proxyService);
    const layer = Layer.mergeAll(DefaultSubsystemDoctorLayer, readyProxy);
    const result = await Effect.runPromise(subsystemDoctor().pipe(Effect.provide(layer)));
    const proxy = result.checks.find((check) => check.name === "router");

    expect(proxy?.status).toBe("pass");
    expect(proxy?.severity).toBe("info");
    expect(proxy?.context.ready).toBe("true");
    expect(proxy?.context.subsystemId).toBe("traefik");
    expect(proxy?.context.state).toBe("running");
    expect(proxy?.solutions).toEqual([]);
  });

  test("reports a selected-but-stopped proxy as warn with automatic doctor --fix", async () => {
    const stoppedProxy = Layer.succeed(
      RouterService,
      RouterService.of({
        ...makeTestRouterService(),
        id: "traefik",
      }),
    );
    const layer = Layer.mergeAll(DefaultSubsystemDoctorLayer, stoppedProxy);
    const result = await Effect.runPromise(subsystemDoctor().pipe(Effect.provide(layer)));
    const proxy = result.checks.find((check) => check.name === "router");

    expect(proxy?.status).toBe("warn");
    expect(proxy?.severity).toBe("warn");
    expect(proxy?.recovery).toBe("automatic");
    expect(proxy?.context.ready).toBe("false");
    expect(proxy?.context.subsystemId).toBe("traefik");
    expect(proxy?.context.state).toBe("stopped");
    expect(proxy?.solutions[0]?.kind).toBe("automatic");
    expect(proxy?.solutions[0]?.command).toBe("lando doctor --fix");
  });

  test.each([false, true])(
    "#2138 reports an unselectable router's reason as a manual fix (fix: %s)",
    async (fix) => {
      // Given: the configured router is not installed.
      const router = makeUnavailableRouter(
        new ProxyError({
          message: "Router service missing is not installed.",
          proxyId: "missing",
          remediation: "Install a RouterService plugin or configure `defaultRouter` to an installed id.",
        }),
      );
      const layer = Layer.mergeAll(DefaultSubsystemDoctorLayer, Layer.succeed(RouterService, router));

      // When
      const result = await Effect.runPromise(subsystemDoctor({ fix }).pipe(Effect.provide(layer)));

      // Then: the selection failure is the remedy; doctor never offers or runs Traefik re-provisioning.
      expect(result.checks.find((check) => check.name === "router")).toEqual({
        name: "router",
        status: "warn",
        severity: "warn",
        recovery: "manual",
        context: {
          subsystem: "router",
          subsystemId: "unavailable",
          ready: "false",
          routerId: "missing",
          ...(fix ? { fixOutcome: "skipped-manual" } : {}),
        },
        solutions: [
          {
            kind: "manual",
            description:
              "Router service missing is not installed. Install a RouterService plugin or configure `defaultRouter` to an installed id.",
          },
        ],
      });
    },
  );

  test("surfaces needs-helper remediation from the router's selection", async () => {
    const proxy = await inspectRouter({ selection: needsHelper });
    expect(proxy?.context.acquisitionMode).toBe("needs-helper");
    expect(proxy?.status).toBe("warn");
    expect(proxy?.solutions[0]?.command).toBe("lando doctor --fix");
    expect(proxy?.solutions[0]?.description).toContain(":8080/:8443");
    expect(proxy?.solutions[0]?.description).not.toContain(":38080");
  });

  test.each([
    { http: "occupied", https: undefined, running: true, fix: false },
    { http: "occupied", https: undefined, running: false, fix: false },
    { http: undefined, https: "unknown", running: true, fix: false },
    { http: "retained", https: undefined, running: true, fix: false },
    { http: "occupied", https: "unknown", running: true, fix: true },
    { http: "permission-denied", https: "retained", running: true, fix: false },
  ] as const)("warns for fallback ($http/$https, running=$running, fix=$fix)", async (fixture) => {
    const { http, https, running, fix } = fixture;
    const proxy = await inspectRouter({ selection: fallbackSelection(http, https), running, fix });
    expect(proxy).toMatchObject({
      status: "warn",
      recovery: "manual",
      context: {
        acquisitionMode: "fallback",
        ready: String(running),
        httpPort: http === undefined ? "80" : "8080",
        httpsPort: https === undefined ? "443" : "8443",
      },
      solutions: [{ kind: "manual", command: "lando setup" }],
    });
    expect(proxy?.context.httpFallbackReason).toBe(http);
    expect(proxy?.context.httpsFallbackReason).toBe(https);
    expect(proxy?.context.fixOutcome).toBe(fix ? "skipped-manual" : undefined);
    expect(proxy?.solutions[0]?.description).toContain("lando info");
  });

  test("passes permission-only fallback without remediation even with --fix", async () => {
    const proxy = await inspectRouter({
      selection: fallbackSelection("permission-denied", undefined),
      fix: true,
    });
    expect(proxy).toMatchObject({
      status: "pass",
      context: {
        acquisitionMode: "fallback",
        httpPort: "8080",
        httpsPort: "443",
        httpFallbackReason: "permission-denied",
      },
      solutions: [],
    });
    expect(proxy?.context).not.toHaveProperty("httpsFallbackReason");
    expect(proxy?.context.urlHint).toContain("lando info");
  });

  test.each([
    ["install", true, true],
    ["install", true, false],
    ["remove", false, true],
    ["remove", false, false],
  ] as const)(
    "macOS doctor --fix asks before %s (portHelper=%s, answer=%s)",
    async (action, portHelper, answer) => {
      const router = makeTestRouterService();
      await Effect.runPromise(Effect.scoped(router.setup({ defaultDomain: "lndo.site" })));
      const id = HostChangeId.make(`proxy-traefik:${action}-loopback-forwarder`);
      const fallback = fallbackSelection("permission-denied", "permission-denied");
      const helper = { ...fallbackSelection(undefined, undefined), mode: "helper" } as const;
      const config = Schema.decodeUnknownSync(GlobalConfig)({ router: { portHelper } });
      let selection = portHelper ? fallback : helper;
      let asked = 0;
      const skipped: string[] = [];
      const service = RouterService.of({
        ...router,
        id: "traefik",
        portSelection: Effect.sync(() => selection),
        planHostChanges: () =>
          Effect.succeed([
            {
              change: {
                id,
                owner: "@lando/proxy-traefik",
                stage: "proxy",
                summary: `${action} macOS port forwarder`,
                reason: "Change how Traefik serves HTTP and HTTPS.",
                consent: "standard",
                requirement: "recommended",
                persistent: true,
                undo: { _tag: "none", detail: "Test change." },
                steps: [
                  {
                    id: "install",
                    summary: "Install",
                    argv: ["/usr/bin/true"],
                    when: "always",
                    privileged: false,
                  },
                ],
              },
              apply: () =>
                Effect.sync(() => {
                  selection = portHelper ? helper : fallback;
                  return { changed: true };
                }),
            },
          ]),
        setup: (_config, options) =>
          options?.hostChanges?.apply(id).pipe(Effect.orDie, Effect.asVoid) ?? Effect.void,
      });
      const result = await Effect.runPromise(
        subsystemDoctor({ fix: true }).pipe(
          Effect.provideService(PathsService, makeLandoPaths({ platform: "darwin" })),
          Effect.provideService(ConfigService, {
            load: Effect.succeed(config),
            get: (key) => Effect.succeed(config[key]),
          }),
          Effect.provideService(RouterService, service),
          Effect.provide(eventLayer),
          Effect.provideService(EventPublicationObserver, (event) =>
            event._tag === "message.warn" && event.code === "LANDO_HOST_CHANGE_SKIPPED"
              ? Effect.sync(() => void skipped.push("LANDO_HOST_CHANGE_SKIPPED"))
              : Effect.void,
          ),
          Effect.provideService(InteractionService, {
            id: "test",
            isInteractive: Effect.succeed(true),
            confirm: () =>
              Effect.sync(() => {
                asked++;
                return answer;
              }),
            prompt: () => Effect.die("unused"),
            promptAll: () => Effect.die("unused"),
            select: () => Effect.die("unused"),
            secret: () => Effect.die("unused"),
          }),
        ),
      );
      expect(asked).toBe(0);
      expect(result.checks.find(({ name }) => name === "router")).toMatchObject({
        status: "warn",
        context: portHelper ? {} : { portHelper: "disabled" },
      });
      const repair = result.fixes?.find(({ check }) => check === "router");
      if (repair === undefined) throw new Error("Expected a deferred router repair.");
      const [finding] = await Effect.runPromise(repair.run);
      expect(asked).toBe(1);
      expect(skipped).toEqual(answer ? [] : ["LANDO_HOST_CHANGE_SKIPPED"]);
      expect(finding).toMatchObject({
        status: answer ? "pass" : "warn",
        context: {
          acquisitionMode: answer === portHelper ? "helper" : "fallback",
          fixOutcome: answer ? "recovered" : "failed",
        },
      });
      if (!portHelper && !answer) {
        expect(finding?.context.portHelperCleanup).toBe("pending");
        expect(finding?.context).not.toHaveProperty("fixError");
        expect(finding?.solutions).toEqual([]);
      }
    },
  );

  test("doctor passes a healthy permission-only fallback with the port helper disabled", async () => {
    const finding = await inspectRouter({
      portHelper: false,
      selection: fallbackSelection("permission-denied", "permission-denied"),
    });
    expect(finding).toMatchObject({
      status: "pass",
      context: { portHelper: "disabled", httpPort: "8080", httpsPort: "8443" },
      solutions: [],
    });
  });

  test("does not report an acquisition mode when the router has no recorded selection", async () => {
    const proxy = await inspectRouter({});
    expect(proxy?.context).not.toHaveProperty("acquisitionMode");
  });

  test.each([
    ["needs-helper", undefined, "warn", "failed"],
    ["fallback", "occupied", "warn", "failed"],
    ["fallback", "permission-denied", "warn", "failed"],
    ["direct", undefined, "pass", "recovered"],
    ["helper", undefined, "pass", "recovered"],
  ] as const)("settles needs-helper repair after %s (%s)", async (mode, reason, status, outcome) => {
    const afterSetup: RouterPortSelection =
      reason !== undefined
        ? {
            ...fallbackSelection(reason, undefined),
            http: { port: 8880, preferredPort: 80, fallbackReason: reason },
          }
        : mode === "needs-helper"
          ? needsHelper
          : { ...fallbackSelection(undefined, undefined), mode };
    const proxy = await inspectRouter({ selection: needsHelper, fix: true, afterSetup });
    expect(proxy).toMatchObject({ status, context: { acquisitionMode: mode, fixOutcome: outcome } });
    expect(proxy?.context.httpFallbackReason).toBe(reason);
    if (reason === "occupied") {
      expect(proxy).toMatchObject({
        recovery: "automatic",
        context: {
          httpPort: "8880",
          httpsPort: "443",
          ready: "true",
          state: "running",
          fixExitCode: "1",
          fixCommand: "router.setup",
          fixError: expect.any(String),
        },
        solutions: [
          { kind: "manual", command: "lando setup", description: expect.stringContaining("lando info") },
        ],
      });
    }
    if (status === "pass" || reason === "permission-denied") expect(proxy?.solutions).toEqual([]);
  });

  test.each([false, true])(
    "skips uninspected subsystems with runtime services provided=%s",
    async (provided) => {
      // Given a runtime with or without the inspectable subsystem services.
      const runtime = provided ? DefaultSubsystemDoctorLayer : Layer.merge(dnsLayer([]), doctorPathsLayer);
      // When doctor inspects that runtime.
      const result = await Effect.runPromise(subsystemDoctor().pipe(Effect.provide(runtime)));
      // Then missing services and unexecuted probes never become passing checks.
      const healthcheck = result.checks.find((check) => check.name === "healthcheck");
      const scanner = result.checks.find((check) => check.name === "scanner");

      expect(healthcheck).toBeUndefined();
      expect(scanner).toBeUndefined();
      expect(result.checks.map((check) => check.name)).toEqual(
        provided ? [...EXPECTED_SUBSYSTEMS] : ["host-dns"],
      );
      expect(result.skipped?.map((entry) => entry.check)).toEqual(
        provided ? ["healthcheck", "scanner"] : ["router", "ssh", "healthcheck", "scanner"],
      );
      for (const entry of result.skipped ?? []) {
        expect(entry.reason.length).toBeGreaterThan(0);
      }
    },
  );
});

describe("certificate-authority check findings", () => {
  const certsFinding = (status: CertsDoctorStatus, fix = false) =>
    Effect.runPromise(certsSubsystemCheck(status, fix));

  test("passes the certs check when the local root is in the host trust store", async () => {
    const certs = await certsFinding({ _tag: "selected", id: "mkcert", trusted: true, trustStores: [] });

    expect(certs?.status).toBe("pass");
    expect(certs?.context.certsTrusted).toBe("true");
    expect(certs?.details).toBeUndefined();
  });

  const SYSTEM = { id: "system", name: "System trust store", state: "trusted" } as const;
  const BREW_PATH = "/opt/homebrew/etc/ca-certificates/cert.pem";
  const STALE_BREW = {
    id: "homebrew",
    name: "Homebrew CA bundle",
    location: BREW_PATH,
    state: "untrusted",
    reason: "missing",
    detail: "The bundle does not include the local CA.",
    remediation: "Run `lando setup` without `--skip-install-ca`.",
  } as const;
  const UNKNOWN_NSS = {
    id: "nss",
    name: "NSS database",
    state: "unknown",
    reason: "inspection-failed",
    detail: "Lando could not read the database: database is locked.",
  } as const;

  test("passes with the trust stores as typed details when every store trusts the root", async () => {
    const trustStores = [SYSTEM, { ...STALE_BREW, state: "trusted" as const }];
    const certs = await certsFinding({ _tag: "selected", id: "mkcert", trusted: true, trustStores });

    expect(certs?.status).toBe("pass");
    expect(certs?.details).toEqual({ trustStores });
    expect(Schema.is(DoctorFinding)(certs)).toBe(true);
  });

  test.each([
    { name: "an untrusted store", stores: [SYSTEM, STALE_BREW, UNKNOWN_NSS], reason: "store-untrusted" },
    { name: "only an uninspectable store", stores: [SYSTEM, UNKNOWN_NSS], reason: "store-unknown" },
  ])("warns about $name while the system trusts the root, and never fixes it", async ({ stores, reason }) => {
    const certs = await certsFinding(
      { _tag: "selected", id: "mkcert", trusted: true, trustStores: stores },
      true,
    );

    expect(certs?.status).toBe("warn");
    expect(certs?.recovery).toBe("manual");
    expect(certs?.context).toEqual({
      subsystem: "certs",
      subsystemId: "mkcert",
      ready: "true",
      certsTrusted: "true",
      certsReason: reason,
      fixOutcome: "skipped-manual",
    });
    expect(certs?.details).toEqual({ trustStores: stores });
    expect(Schema.is(DoctorFinding)(certs)).toBe(true);
    expect(certs?.solutions).toEqual(
      stores
        .filter(({ state }) => state !== "trusted")
        .map((store) =>
          store.id === "homebrew"
            ? {
                kind: "manual",
                description: `Homebrew CA bundle at ${BREW_PATH} does not trust the local CA: The bundle does not include the local CA. Run \`lando setup\` without \`--skip-install-ca\`.`,
                command: "lando setup",
              }
            : {
                kind: "manual",
                description:
                  "NSS database may not trust the local CA: Lando could not read the database: database is locked.",
              },
        ),
    );
  });

  test("an untrusted root wins over untrusted stores and still lists their fixes", async () => {
    const certs = await certsFinding({
      _tag: "selected",
      id: "mkcert",
      trusted: false,
      trustStores: [{ ...SYSTEM, state: "untrusted" }, STALE_BREW, UNKNOWN_NSS],
    });

    expect(certs?.context.certsReason).toBe("untrusted");
    expect(certs?.context.certsTrusted).toBe("false");
    expect(certs?.solutions.map(({ description }) => description)).toEqual([
      expect.stringContaining("Browsers will warn"),
      expect.stringContaining(`Homebrew CA bundle at ${BREW_PATH} does not trust the local CA`),
      expect.stringContaining("NSS database may not trust the local CA"),
    ]);
  });

  test("describes older-browser uncertainty without rendering profile controls or changing JSON rows", async () => {
    const row = {
      id: "nss",
      name: "Firefox (`Work\nProfile)",
      location: "/home/u/.mozilla/firefox/work\u202e",
      state: "unknown",
      reason: "older-browsers",
      detail: "Newer browsers trust the local CA here.",
    } as const;
    const certs = await certsFinding({
      _tag: "selected",
      id: "mkcert",
      trusted: true,
      trustStores: [SYSTEM, row],
    });

    expect(certs?.context.certsReason).toBe("store-unknown");
    expect(certs?.details).toEqual({ trustStores: [SYSTEM, row] });
    expect(certs?.solutions[0]?.description).toBe(
      "Firefox (?Work\\u000aProfile) at /home/u/.mozilla/firefox/work\\u202e may not trust the local CA: Newer browsers trust the local CA here.",
    );
  });

  test("offers `lando setup` as the command only for a remediation that is a plain rerun", async () => {
    const certs = await certsFinding({
      _tag: "selected",
      id: "mkcert",
      trusted: true,
      trustStores: [
        SYSTEM,
        STALE_BREW,
        { ...UNKNOWN_NSS, remediation: "Run `sudo apt install libnss3-tools`, then run `lando setup`." },
      ],
    });

    expect(certs?.solutions.map(({ command }) => command)).toEqual(["lando setup", undefined]);
  });

  test("warns when the local root is not in the host trust store", async () => {
    const certs = await certsFinding(
      { _tag: "selected", id: "mkcert", trusted: false, trustStores: [] },
      true,
    );

    expect(certs?.status).toBe("warn");
    expect(certs?.context.certsTrusted).toBe("false");
    expect(certs?.context.fixOutcome).toBe("skipped-manual");
    expect(certs?.solutions[0]?.description).toContain("--skip-install-ca");
    expect(certs?.solutions[0]?.command).toBe("lando setup");
  });

  test("warns with the authority remediation when the local root cannot be read", async () => {
    const status = {
      _tag: "root-unavailable",
      id: "mkcert",
      detail: "mkcert has no local CA in /caroot.",
      remediation: "Run `lando setup` to download mkcert and install the local CA.",
    } as const;

    const certs = await certsFinding(status, true);

    expect(certs?.status).toBe("warn");
    expect(certs?.recovery).toBe("manual");
    expect(certs?.context.subsystemId).toBe("mkcert");
    expect(certs?.context.fixOutcome).toBe("skipped-manual");
    expect(certs?.solutions[0]).toEqual({
      kind: "manual",
      description: status.remediation,
      command: "lando setup",
    });
  });

  test("preserves tagged certificate resolution context for degraded statuses", async () => {
    const cases: ReadonlyArray<{
      readonly status: CertsDoctorStatus;
      readonly context: Readonly<Record<string, string | ReadonlyArray<string>>>;
    }> = [
      { status: { _tag: "unresolved" }, context: {} },
      {
        status: { _tag: "ambiguous", candidateIds: ["first", "second"], detail: "choose one" },
        context: {
          certsReason: "ambiguous",
          certsCandidateIds: ["first", "second"],
          certsDetail: "choose one",
        },
      },
      {
        status: { _tag: "load-failed", pluginName: "ca-plugin", detail: "load failed" },
        context: {
          certsReason: "load-failed",
          certsPlugin: "ca-plugin",
          certsDetail: "load failed",
        },
      },
    ];

    for (const fixture of cases) {
      const certs = await certsFinding(fixture.status);
      expect(certs?.status).toBe("warn");
      expect(certs?.context).toMatchObject({
        subsystem: "certs",
        subsystemId: "unavailable",
        ready: "false",
        ...fixture.context,
      });
      expect(certs?.solutions[0]?.command).toBe("lando setup");
    }
  });
});

describe("subsystem report rendering", () => {
  const subsystemReport = async () => {
    const result = await runDefault();
    return makeDoctorReport({
      version: "4.0.0-test",
      checks: result.checks.map((finding) => ({ section: "subsystems" as const, ...finding })),
      skipped: [],
    });
  };

  test("plain-text renderer surfaces every subsystem name, status, and remediation", async () => {
    const text = renderDoctorReport(await subsystemReport(), undefined, { all: true });

    for (const name of EXPECTED_SUBSYSTEMS) {
      expect(text).toContain(`${name}:`);
    }
    expect(text).toContain("severity: warn");
    expect(text).toContain("solution[manual]:");
    expect(text).toContain("lando setup");
    expect(text).not.toContain("[object Object]");
  });

  test("ndjson stream emits one doctor.check event frame per subsystem and a terminal result frame", async () => {
    const report = await subsystemReport();
    const ndjson = renderDoctorReportAsNdjson(report);
    const frames = ndjson
      .trimEnd()
      .split("\n")
      .map((line) => Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line)));
    expect(frames.at(-1)?._tag).toBe("result");
    const checks = frames.flatMap((frame) =>
      frame._tag === "event" ? [frame.payload as Record<string, unknown>] : [],
    );
    expect(checks.map((check) => check.name)).toEqual([...EXPECTED_SUBSYSTEMS]);
    for (const check of checks) {
      expect(check.section).toBe("subsystems");
      expect(check).toHaveProperty("status");
      expect(check).toHaveProperty("severity");
      expect(check).toHaveProperty("context");
      expect(check).toHaveProperty("solutions");
    }
    const envelope = frames.at(-1);
    expect(envelope?._tag === "result" ? envelope.envelope : undefined).toMatchObject({
      command: "meta:doctor",
      ok: true,
      result: { version: report.version, summary: report.summary },
    });
  });
});
