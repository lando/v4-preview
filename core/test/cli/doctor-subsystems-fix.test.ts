import { describe, expect, test } from "bun:test";
import * as CertificateAuthorityLayer from "@lando/engine/subsystems/certs/api";
import * as HealthcheckRunnerLayer from "@lando/engine/subsystems/healthcheck/api";
import * as RouterServiceLayer from "@lando/engine/subsystems/proxy/api";
import * as UrlScannerLayer from "@lando/engine/subsystems/scanner/api";
import * as SshServiceLayer from "@lando/engine/subsystems/ssh/api";
import { ProxyError, ProxySetupError } from "@lando/sdk/errors";
import {
  CertificateAuthority,
  HealthcheckRunner,
  RouterService,
  RuntimeProviderRegistry,
  SshService,
  UrlScanner,
} from "@lando/sdk/services";
import {
  TestRouterService,
  TestRuntimeProvider,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
  makeTestSshService,
} from "@lando/sdk/test";
// allow: SIZE_OK — Existing cross-subsystem recovery suite; keep its shared fixtures intact for this SSH-only change.
import { Effect, Layer } from "effect";
import { inputDoctorOptions } from "../../src/cli/command-specs/meta/doctor.ts";
import type { DoctorSectionResult } from "../../src/cli/commands/doctor-contract.ts";
import { HostDnsResolver } from "../../src/cli/commands/doctor-host-dns.ts";
import type { DoctorSectionRun } from "../../src/cli/commands/doctor-host-fix.ts";
import { renderDoctorReport } from "../../src/cli/commands/doctor-render-text.ts";
import { makeDoctorReport } from "../../src/cli/commands/doctor-report.ts";
import {
  classifySubsystemFailure,
  subsystemDoctor,
  subsystemFailureDiagnostic,
} from "../../src/cli/commands/doctor-subsystems.ts";
import { DefaultSubsystemDoctorLayer, doctorPathsLayer } from "./doctor-subsystem-fixture.ts";

test("doctor --fix skips idle global router and sidecar readiness", async () => {
  const provider = {
    ...TestRuntimeProvider,
    getStatus: Effect.succeed({ state: "idle" as const }),
    ensureReady: Effect.die("must not launch"),
  };
  const result = await Effect.runPromise(
    subsystemDoctor({ fix: true, sshAgent: { globalConfig: { sshAgent: { sidecar: true } } } }).pipe(
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          capabilities: Effect.succeed(provider.capabilities),
          appliedPlansFor: () => Effect.die("not requested"),
          resolveAppliedPlan: () => Effect.die("not requested"),
          resolveTeardownEvidence: () => Effect.die("not requested"),
          select: () => Effect.succeed(provider),
        }),
      ),
      Effect.provideService(RouterService, {
        ...TestRouterService,
        setup: () => Effect.die("must not start router"),
      }),
      Effect.provideService(SshService, {
        ...makeTestSshService(),
        setup: () => Effect.die("must not start sidecar"),
      }),
      Effect.provide(doctorPathsLayer),
    ),
  );
  expect(result.checks.find((check) => check.name === "router")).toBeUndefined();
  expect(result.skipped?.map((entry) => entry.check)).toEqual(
    expect.arrayContaining(["router", "ssh-sidecar"]),
  );
  expect(result.checks.find((check) => check.name === "ssh")?.context.fixOutcome).toBeUndefined();
});

/** What doctor does once its progress tree has closed: run each deferred fix in its finding's place. */
const applyFixes = async (result: DoctorSectionRun): Promise<DoctorSectionRun> => {
  let checks = result.checks;
  for (const fix of result.fixes ?? []) {
    const findings = await Effect.runPromise(fix.run);
    checks = [...checks.filter((check) => check.name !== fix.check), ...findings];
  }
  return { ...result, checks };
};

for (const fix of [false, true])
  describe(`doctor on an idle global provider (fix: ${fix})`, () => {
    const runIdle = (router: typeof RouterService.Service): Promise<DoctorSectionResult> => {
      const provider = {
        ...TestRuntimeProvider,
        getStatus: Effect.succeed({ state: "idle" as const }),
        ensureReady: Effect.die("must not launch"),
      };
      return Effect.runPromise(
        subsystemDoctor({ fix }).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              capabilities: Effect.succeed(provider.capabilities),
              appliedPlansFor: () => Effect.die("not requested"),
              resolveAppliedPlan: () => Effect.die("not requested"),
              resolveTeardownEvidence: () => Effect.die("not requested"),
              select: () => Effect.succeed(provider),
            }),
          ),
          Effect.provideService(RouterService, router),
          Effect.provide(doctorPathsLayer),
        ),
      );
    };

    test("reports an unselectable router as a manual finding, not as skipped", async () => {
      // Given: no router can be selected and the provider holding the global app is idle.
      const router = RouterServiceLayer.makeUnavailableRouter(
        new ProxyError({
          message: "Router service missing is not installed.",
          proxyId: "missing",
          remediation:
            "Install a RouterService plugin or configure `defaultRouterService` to an installed id.",
        }),
      );

      // When
      const result = await runIdle(router);

      // Then: selection is host-side metadata, so the finding stands and provisioning never runs.
      const check = result.checks.find((entry) => entry.name === "router");
      expect(check).toMatchObject({
        status: "warn",
        recovery: "manual",
        context: { routerId: "missing", ...(fix ? { fixOutcome: "skipped-manual" } : {}) },
      });
      expect(result.skipped?.map((entry) => entry.check)).not.toContain("router");
    });

    test("keeps live readiness of a selected router skipped", async () => {
      // Given: a selected router whose setup must never run while the provider is idle.
      const router = RouterService.of({
        ...makeTestRouterService(),
        id: "traefik",
        setup: () => Effect.die("must not start router"),
      });

      // When
      const result = await runIdle(router);

      // Then
      expect(result.checks.find((entry) => entry.name === "router")).toBeUndefined();
      expect(result.skipped?.map((entry) => entry.check)).toContain("router");
    });
  });

// The bundled stubs ship no router plugin, so the router is unselectable and only manually fixable.
const AUTOMATIC_SUBSYSTEMS = ["ssh"] as const;
const MANUAL_SUBSYSTEMS = ["router", "host-dns"] as const;
const DEGRADED_MANUAL_SUBSYSTEMS = ["router", "host-dns"] as const;
const UNINSPECTED_SUBSYSTEMS = ["healthcheck", "scanner"] as const;

const runDefault = (fix: boolean): Promise<DoctorSectionResult> =>
  Effect.runPromise(
    subsystemDoctor({ fix }).pipe(
      Effect.provide(
        Layer.succeed(HostDnsResolver, HostDnsResolver.of({ lookup: () => Effect.succeed([]) })),
      ),
      Effect.provide(DefaultSubsystemDoctorLayer),
    ),
  );

const expectTaggedDiagnosticForFailure = (
  subsystem: string,
  exit: { readonly _tag: string; readonly cause?: unknown },
): void => {
  expect(exit._tag).toBe("Failure");
  const diagnostic = subsystemFailureDiagnostic(subsystem, "unavailable", exit.cause);
  expect(diagnostic._tag).toBe("DoctorSubsystemFailure");
  expect(diagnostic.subsystem).toBe(subsystem);
  expect(["info", "warn", "error"]).toContain(diagnostic.severity);
  expect(diagnostic.solution.description.length).toBeGreaterThan(0);
};

describe("subsystem failure-recovery classification", () => {
  test("classifies inspected ssh as automatic and an unselectable router, certs, and host-dns as manual", async () => {
    const result = await runDefault(false);
    const byName = new Map(result.checks.map((check) => [check.name, check] as const));

    for (const name of AUTOMATIC_SUBSYSTEMS) {
      expect(byName.get(name)?.recovery).toBe("automatic");
    }
    for (const name of MANUAL_SUBSYSTEMS) {
      expect(byName.get(name)?.recovery).toBe("manual");
    }
  });

  test("read-only mode shows automatic solution for unavailable automatic subsystems", async () => {
    const result = await runDefault(false);
    for (const name of AUTOMATIC_SUBSYSTEMS) {
      const check = result.checks.find((c) => c.name === name);
      expect(check?.status).toBe("warn");
      const solution = check?.solutions[0];
      expect(solution?.kind).toBe("automatic");
      expect(solution?.command).toBe("lando doctor --fix");
    }
  });

  test("read-only mode gives manual remediation for degraded stub-backed subsystems", async () => {
    const result = await runDefault(false);
    for (const name of DEGRADED_MANUAL_SUBSYSTEMS) {
      const check = result.checks.find((c) => c.name === name);
      expect(check?.status).toBe("warn");
      const solution = check?.solutions[0];
      expect(solution?.kind).toBe("manual");
      expect(solution?.command).toBeUndefined();
    }
  });

  test("healthcheck and scanner remain skipped without executed probes", async () => {
    const result = await runDefault(false);
    for (const name of UNINSPECTED_SUBSYSTEMS) {
      const check = result.checks.find((c) => c.name === name);
      expect(check).toBeUndefined();
      expect(result.skipped).toContainEqual({ check: name, reason: expect.any(String) });
    }
  });

  test("read-only mode never attempts a fix (no fixOutcome context)", async () => {
    const result = await runDefault(false);
    for (const check of result.checks) {
      expect(check.context.fixOutcome).toBeUndefined();
    }
  });
});

describe("each subsystem failure path produces a tagged error with severity + solution", () => {
  test("classifySubsystemFailure returns severity + solution for every subsystem", () => {
    for (const name of [...AUTOMATIC_SUBSYSTEMS, ...MANUAL_SUBSYSTEMS]) {
      const classified = classifySubsystemFailure(name, "unavailable");
      expect(classified).toBeDefined();
      if (classified === undefined) throw new Error(`missing classification for ${name}`);
      expect(["info", "warn", "error"]).toContain(classified.severity);
      expect(classified.solution.description.length).toBeGreaterThan(0);
      if (name === "host-dns") expect(classified.solution.command).toBeUndefined();
    }
    expect(classifySubsystemFailure("nope", "unavailable")).toBeUndefined();
  });

  test("each bundled subsystem failure path fails with its tagged error and maps to a diagnostic", async () => {
    const proxy = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.flatMap(RouterService, (s) => s.setup({ defaultDomain: "lndo.site" })).pipe(
          Effect.provide(RouterServiceLayer.layerUnavailable),
        ),
      ),
    );
    expectTaggedDiagnosticForFailure("router", proxy);

    const ca = await Effect.runPromiseExit(
      Effect.flatMap(CertificateAuthority, (s) => s.setup({ force: false })).pipe(
        Effect.provide(CertificateAuthorityLayer.layerUnavailable),
      ),
    );
    expectTaggedDiagnosticForFailure("certs", ca);

    const ssh = await Effect.runPromiseExit(
      Effect.flatMap(SshService, (s) => s.setup({ force: false })).pipe(
        Effect.provide(SshServiceLayer.layerUnavailable),
      ),
    );
    expectTaggedDiagnosticForFailure("ssh", ssh);

    const hc = await Effect.runPromiseExit(
      Effect.flatMap(HealthcheckRunner, (s) =>
        s.run({ probes: [] } as never, "app" as never, "web" as never),
      ).pipe(Effect.provide(HealthcheckRunnerLayer.layerUnavailable)),
    );
    expectTaggedDiagnosticForFailure("healthcheck", hc);

    const scanner = await Effect.runPromiseExit(
      Effect.flatMap(UrlScanner, (s) => s.scan("app" as never, { urls: [] })).pipe(
        Effect.provide(UrlScannerLayer.layerUnavailable),
      ),
    );
    expectTaggedDiagnosticForFailure("scanner", scanner);

    const diag = subsystemFailureDiagnostic("router", "unavailable", new Error("boom"));
    expect(diag._tag).toBe("DoctorSubsystemFailure");
    expect(diag.subsystem).toBe("router");
    expect(["info", "warn", "error"]).toContain(diag.severity);
    expect(diag.solution.description.length).toBeGreaterThan(0);
  });
});

describe("doctor --fix recovery", () => {
  test("--fix attempts setup for degraded automatic subsystems and reports a failed outcome against the bundled stubs", async () => {
    const result = await runDefault(true);
    for (const name of AUTOMATIC_SUBSYSTEMS) {
      const check = result.checks.find((c) => c.name === name);
      expect(check?.context.fixOutcome).toBe("failed");
      expect(check?.context.fixExitCode).toBe("1");
      expect(check?.context.fixError?.length).toBeGreaterThan(0);
      expect(check?.context.fixError).not.toContain("full implementation is not available yet");
      expect(check?.context.fixError).not.toContain("not available yet");
      const solution = check?.solutions[0];
      expect(solution?.kind).toBe("manual");
      expect(solution?.command).toBe("lando setup");
    }
  });

  test("--fix records skipped-manual for degraded stub-backed subsystems and never runs them", async () => {
    const result = await runDefault(true);
    for (const name of DEGRADED_MANUAL_SUBSYSTEMS) {
      const check = result.checks.find((c) => c.name === name);
      expect(check?.context.fixOutcome).toBe("skipped-manual");
      expect(check?.context.fixExitCode).toBeUndefined();
      expect(check?.solutions[0]?.kind).toBe("manual");
      if (name === "host-dns") expect(check?.solutions[0]?.command).toBeUndefined();
    }
  });

  test("--fix cannot turn uninspected subsystems into passes", async () => {
    const result = await runDefault(true);
    for (const name of UNINSPECTED_SUBSYSTEMS) {
      const check = result.checks.find((c) => c.name === name);
      expect(check).toBeUndefined();
      expect(result.skipped).toContainEqual({ check: name, reason: expect.any(String) });
    }
  });

  test("--fix recovers a selected-but-stopped RouterService without using the unavailable stub", async () => {
    let setupCalls = 0;
    const proxyService = makeTestRouterService();
    const stoppedTraefik = Layer.succeed(
      RouterService,
      RouterService.of({
        ...proxyService,
        id: "traefik",
        setup: (config) =>
          Effect.tap(proxyService.setup(config), () =>
            Effect.sync(() => {
              setupCalls += 1;
            }),
          ),
      }),
    );
    const layer = Layer.mergeAll(DefaultSubsystemDoctorLayer, stoppedTraefik);
    const inspected = await Effect.runPromise(subsystemDoctor({ fix: true }).pipe(Effect.provide(layer)));
    // The section only inspects; the router setup waits for doctor's fix phase.
    expect(setupCalls).toBe(0);
    expect(inspected.fixes?.map(({ check }) => check)).toEqual(["router"]);
    const result = await applyFixes(inspected);
    const proxy = result.checks.find((c) => c.name === "router");

    expect(setupCalls).toBe(1);
    expect(proxy?.status).toBe("pass");
    expect(proxy?.severity).toBe("info");
    expect(proxy?.context.ready).toBe("true");
    expect(proxy?.context.state).toBe("running");
    expect(proxy?.context.state).not.toBe("stopped");
    expect(proxy?.context.fixOutcome).toBe("recovered");
    expect(proxy?.context.fixExitCode).toBe("0");
    expect(proxy?.context.fixError).toBeUndefined();
    expect(JSON.stringify(proxy)).not.toContain("full implementation is not available yet");
    expect(JSON.stringify(proxy)).not.toContain("not available yet");
    expect(proxy?.solutions).toEqual([]);
  });

  test("--fix recovers a SshService when setup restores agent reachability", async () => {
    let setupCalls = 0;
    const recoverableSsh = Layer.succeed(
      SshService,
      SshService.of({
        ...makeTestSshService(),
        id: "unavailable",
        setup: () =>
          Effect.sync(() => {
            setupCalls += 1;
          }),
      }),
    );
    const layer = Layer.mergeAll(DefaultSubsystemDoctorLayer, recoverableSsh);
    const result = await Effect.runPromise(
      subsystemDoctor({
        fix: true,
        sshAgent: {
          capabilities: { agentSocket: { delivery: "bind-directory" } },
          probe: async () => {
            if (setupCalls === 0) throw new Error("Agent is stopped.");
            return { identities: 0 };
          },
        },
      }).pipe(Effect.provide(layer)),
    );
    const ssh = result.checks.find((c) => c.name === "ssh");

    expect(setupCalls).toBe(1);
    expect(ssh?.status).toBe("pass");
    expect(ssh?.severity).toBe("info");
    expect(ssh?.context.ready).toBe("true");
    expect(ssh?.context.fixOutcome).toBe("recovered");
    expect(ssh?.context.fixExitCode).toBe("0");
    expect(ssh?.context.fixError).toBeUndefined();
    expect(JSON.stringify(ssh)).not.toContain("full implementation is not available yet");
    expect(JSON.stringify(ssh)).not.toContain("not available yet");
    expect(ssh?.solutions).toEqual([]);
  });

  test("--fix recovers a degraded automatic subsystem when its setup() succeeds", async () => {
    const proxyService = makeTestRouterService();
    const recoverableProxy = Layer.succeed(
      RouterService,
      RouterService.of({
        ...proxyService,
        id: "unavailable",
        setup: (config) => proxyService.setup(config),
        applyRoutes: (routes, owner) =>
          Effect.succeed({ app: owner.id, appliedRoutes: routes, authorities: [] }),
        removeRoutes: () => Effect.void,
      }),
    );
    const layer = Layer.mergeAll(DefaultSubsystemDoctorLayer, recoverableProxy);
    const result = await applyFixes(
      await Effect.runPromise(subsystemDoctor({ fix: true }).pipe(Effect.provide(layer))),
    );
    const proxy = result.checks.find((c) => c.name === "router");

    expect(proxy?.status).toBe("pass");
    expect(proxy?.severity).toBe("info");
    expect(proxy?.context.ready).toBe("true");
    expect(proxy?.context.state).toBe("running");
    expect(proxy?.context.state).not.toBe("stopped");
    expect(proxy?.context.fixOutcome).toBe("recovered");
    expect(proxy?.context.fixExitCode).toBe("0");
    expect(proxy?.solutions).toEqual([]);
  });

  test("--fix redacts secret-like environment values from failed setup errors", async () => {
    const secretErrorProxy = Layer.succeed(
      RouterService,
      RouterService.of({
        ...TestRouterService,
        id: "unavailable",
        setup: () =>
          Effect.fail(
            new ProxySetupError({
              proxyId: "unavailable",
              message: "setup failed API_TOKEN=abc123 DATABASE_PASSWORD=hunter2",
              remediation: "Retry setup.",
            }),
          ),
        applyRoutes: (routes, owner) =>
          Effect.succeed({ app: owner.id, appliedRoutes: routes, authorities: [] }),
        removeRoutes: () => Effect.void,
      }),
    );
    const layer = Layer.mergeAll(DefaultSubsystemDoctorLayer, secretErrorProxy);
    const result = await applyFixes(
      await Effect.runPromise(subsystemDoctor({ fix: true }).pipe(Effect.provide(layer))),
    );
    const proxy = result.checks.find((c) => c.name === "router");
    expect(proxy?.context.fixError).toContain("API_TOKEN=[redacted]");
    expect(proxy?.context.fixError).toContain("DATABASE_PASSWORD=[redacted]");
    expect(JSON.stringify(result)).not.toContain("abc123");
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  test("native flag mapping forwards --fix into doctor options", () => {
    expect(inputDoctorOptions({ flags: { fix: true } })).toEqual({ fix: true });
    expect(inputDoctorOptions({ flags: { provider: "docker", fix: true } })).toEqual({
      flagProviderId: "docker",
      fix: true,
    });
    expect(inputDoctorOptions({ flags: { fix: false } })).toEqual({});
    expect(inputDoctorOptions({ flags: {} })).toEqual({});
  });

  test("human renderer surfaces the fix outcome for degraded subsystems under --fix", async () => {
    const result = await runDefault(true);
    const report = makeDoctorReport({
      version: "4.0.0-test",
      checks: result.checks.map((finding) => ({ section: "subsystems" as const, ...finding })),
      skipped: [],
    });
    const text = renderDoctorReport(report);
    expect(text).toContain("fixOutcome: failed");
    expect(text).toContain("fixOutcome: skipped-manual");
  });
});
