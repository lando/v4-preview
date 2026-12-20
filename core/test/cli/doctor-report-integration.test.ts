import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigService,
  PathsService,
  RouterService,
  RuntimeProviderRegistry,
  SshService,
} from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import { CertificateAuthorityResolver } from "@lando/engine/plugins/certificate-authority-resolver";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { makeLandoPaths } from "@lando/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { AbsolutePath, GlobalConfig, ProviderId, type ProxyConfig } from "@lando/sdk/schema";
import {
  makeTestCertificateAuthority,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
  makeTestSshService,
} from "@lando/sdk/test";
import { type Context, Effect, Layer, Schema } from "effect";
import { resilientDoctorReport } from "../../src/cli/commands/doctor-bootstrap";
import { certsSubsystemCheck } from "../../src/cli/commands/doctor-certs-status";
import {
  DoctorReportSchema,
  collectDoctorReport,
  renderDoctorReport,
} from "../../src/cli/commands/doctor-report.ts";
import { independentSection } from "../../src/cli/commands/doctor-sections";
import { subsystemDoctor } from "../../src/cli/commands/doctor-subsystems.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import { makeLandoRuntime } from "../../src/runtime/layer";
import { CORE_VERSION } from "../../src/version.ts";
import { collectRuntimeDoctor as doctorReport, renderDoctorReportAsNdjson } from "./doctor-report-fixture";
import { DefaultSubsystemDoctorLayer } from "./doctor-subsystem-fixture.ts";

const makeConfig = (input: unknown = {}): GlobalConfig => Schema.decodeUnknownSync(GlobalConfig)(input);

const configService = (
  load: Effect.Effect<GlobalConfig>,
  fallback: GlobalConfig,
): Context.Service.Shape<typeof ConfigService> =>
  ConfigService.of({
    load,
    get: (key) => Effect.succeed(fallback[key]),
  });

const registryService: Context.Service.Shape<typeof RuntimeProviderRegistry> =
  makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make(TestRuntimeProvider.id)]),
  });

const runtimeLayer = (config: GlobalConfig) =>
  Layer.mergeAll(
    PluginRegistryLayer.layer,
    Layer.succeed(ConfigService, configService(Effect.succeed(config), config)),
    Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", env: {} })),
    Layer.succeed(RuntimeProviderRegistry, registryService),
  );

describe("combined doctor certificate and network-trust wiring", () => {
  test("uses the optional resolver service and appends network trust after host proxy", async () => {
    // Given
    const config = makeConfig({});
    const authority = { ...makeTestCertificateAuthority(), id: "mkcert-selected" };
    const layer = Layer.mergeAll(
      runtimeLayer(config),
      Layer.succeed(
        CertificateAuthorityResolver,
        CertificateAuthorityResolver.of({ resolve: Effect.succeed(authority) }),
      ),
    );

    // When
    const report = await Effect.runPromise(
      doctorReport({ env: {} }).pipe(Effect.provide(layer), Effect.provide(DefaultSubsystemDoctorLayer)),
    );

    // Then
    expect(
      report.checks.filter((check) => check.section === "subsystems").map((check) => check.name),
    ).toEqual(["router", "ssh", "host-dns"]);
    expect(
      report.checks.find((check) => check.section === "certificate-authority" && check.name === "certs"),
    ).toMatchObject({
      name: "certs",
      status: "pass",
      context: { subsystemId: "mkcert-selected", ready: "true", certsTrusted: "true" },
    });
    expect(report.skipped.some((entry) => entry.check === "certs")).toBe(false);
    expect(report.checks.find((check) => check.section === "network-trust")).toMatchObject({
      name: "network-trust",
      status: "pass",
      severity: "info",
      recovery: "manual",
    });
  });

  test("honors an injected certificate status effect during report collection", async () => {
    // Given
    const config = makeConfig({});

    // When
    const report = await Effect.runPromise(
      collectDoctorReport({
        options: {},
        contexts: {},
        table: [
          independentSection({
            id: "certificate-authority",
            run: certsSubsystemCheck(
              { _tag: "selected", id: "injected-ca", trusted: true, trustStores: [] },
              false,
            ).pipe(Effect.map((check) => ({ checks: check === undefined ? [] : [check] }))),
          }),
        ],
      }).pipe(Effect.provide(Layer.succeed(ConfigService, configService(Effect.succeed(config), config)))),
    );

    // Then
    expect(report.version).toBe(CORE_VERSION);
    expect(renderDoctorReport(report)).toContain(`version: ${CORE_VERSION}`);
    expect(
      report.checks.find((check) => check.section === "certificate-authority" && check.name === "certs"),
    ).toMatchObject({
      name: "certs",
      status: "pass",
      context: { subsystemId: "injected-ca", ready: "true", certsTrusted: "true" },
    });
    expect(report.skipped.some((entry) => entry.check === "certs")).toBe(false);
  });

  test("DoctorReportSchema requires version", () => {
    expect(() =>
      Schema.decodeUnknownSync(DoctorReportSchema)({
        provider: { checks: [] },
        subsystems: { checks: [] },
        globalApp: { checks: [] },
        mcp: { checks: [] },
      }),
    ).toThrow();
  });

  test("redacts a failing network trust path in every format and keeps the report schema stable", async () => {
    // Given
    const secret = "doctor-network-secret";
    const path = `/unreadable/${secret}/corp-root.pem`;
    const redactedPath = "/unreadable/[redacted]/corp-root.pem";
    const config = makeConfig({ network: { ca: { certs: [path] } } });

    // When
    const report = await Effect.runPromise(
      doctorReport({ env: { LANDO_TEST_SECRET: secret } }).pipe(Effect.provide(runtimeLayer(config))),
    );

    // Then
    const networkTrust = report.checks.find((check) => check.section === "network-trust");
    expect(networkTrust).toMatchObject({
      name: "network-trust",
      status: "warn",
      severity: "warn",
      recovery: "manual",
      context: { failure: "missing-custom-ca" },
      solutions: [{ kind: "manual", command: "lando setup" }],
    });
    const io = createBufferedRendererIO();
    await runWithRendererHandling(Effect.succeed(report), {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat: "yaml",
      command: "meta:doctor",
      resultSchema: DoctorReportSchema,
      io,
      render: () => undefined,
      formatError: ({ error }) => String(error),
    });
    const parsed = Schema.decodeUnknownSync(Schema.Struct({ result: DoctorReportSchema }))(
      Bun.YAML.parse(io.stdout()),
    );
    expect(parsed.result.checks.find((check) => check.section === "network-trust")).toEqual(networkTrust);
    for (const output of [renderDoctorReport(report), io.stdout(), renderDoctorReportAsNdjson(report)]) {
      expect(output).toContain(redactedPath);
      expect(output).not.toContain(secret);
      expect(output).not.toContain(path);
    }
    const encoded = Schema.encodeSync(DoctorReportSchema)(report);
    expect(() => Schema.decodeUnknownSync(DoctorReportSchema)(encoded)).not.toThrow();
  });

  test("skips config-dependent subsystem checks when config construction fails", async () => {
    // Given
    const layer = makeLandoRuntime({
      bootstrap: "none",
      configSources: { user: false, env: false },
      config: { router: { httpPort: 99999 } },
    });

    // When
    const report = await Effect.runPromise(resilientDoctorReport().pipe(Effect.provide(layer)));

    // Then
    expect(report.checks.some((check) => check.section === "filesystem-watch")).toBe(true);
    expect(report.skipped?.map((entry) => entry.section)).toContain("network-trust");
    expect(report.checks.find((check) => check.section === "global-config")).toMatchObject({
      status: "fail",
      details: { _tag: "ConfigError" },
    });
  });
});

const mentionsUnavailableStub = (value: unknown): boolean => {
  const dump = JSON.stringify(value);
  return dump.includes("CertificateAuthority requires @lando/ca-mkcert");
};

describe("runtime-wired subsystem doctor", () => {
  test("uses injected Traefik running + SSH sidecar instead of unavailable stubs", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "doctor-report-agent-"));
    const socketPath = join(root, "agent.sock");
    const server = createServer((socket) =>
      socket.once("data", () => socket.end(Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 0]))),
    );
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      const config = makeConfig({});
      const proxy = RouterService.of({ ...makeTestRouterService(), id: "traefik" });
      await Effect.runPromise(Effect.scoped(proxy.setup({ defaultDomain: "lndo.site" })));
      const wired = Layer.mergeAll(
        Layer.succeed(RouterService, proxy),
        Layer.succeed(
          SshService,
          SshService.of({
            ...makeTestSshService(),
            id: "sidecar",
            getAgentSocket: (appId) => Effect.succeed({ appId, socketPath: AbsolutePath.make(socketPath) }),
          }),
        ),
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: registryService,
            select: (target) =>
              Effect.map(registryService.select(target), (provider) => ({
                ...provider,
                capabilities: {
                  ...provider.capabilities,
                  agentSocket: { delivery: "bind-directory" as const },
                },
              })),
          }),
        ),
      );

      // When
      const report = await Effect.runPromise(
        collectDoctorReport({
          options: {},
          contexts: {},
          table: [
            independentSection({
              id: "subsystems",
              run: subsystemDoctor().pipe(Effect.provide(wired), Effect.provide(DefaultSubsystemDoctorLayer)),
            }),
          ],
        }).pipe(Effect.provide(Layer.succeed(ConfigService, configService(Effect.succeed(config), config)))),
      );

      // Then
      const proxyCheck = report.checks.find(
        (check) => check.section === "subsystems" && check.name === "router",
      );
      const sshCheck = report.checks.find((check) => check.section === "subsystems" && check.name === "ssh");
      expect(proxyCheck).toMatchObject({
        status: "pass",
        context: { subsystemId: "traefik", ready: "true", state: "running" },
      });
      expect(sshCheck).toMatchObject({
        status: "pass",
        context: { subsystemId: "sidecar", ready: "true" },
      });
      expect(mentionsUnavailableStub(report)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  test("--fix invokes the injected stopped Traefik setup, not RouterServiceLayer.layerUnavailable", async () => {
    // Given
    const config = makeConfig({});
    let setupCalls = 0;
    const proxyService = makeTestRouterService();
    const stoppedTraefik = RouterService.of({
      ...proxyService,
      id: "traefik",
      setup: (setupConfig: ProxyConfig) =>
        Effect.tap(proxyService.setup(setupConfig), () =>
          Effect.sync(() => {
            setupCalls += 1;
          }),
        ),
    });
    const wired = Layer.mergeAll(
      Layer.succeed(RouterService, stoppedTraefik),
      Layer.succeed(SshService, SshService.of({ ...makeTestSshService(), id: "sidecar" })),
    );

    // When
    const report = await Effect.runPromise(
      collectDoctorReport({
        options: { fix: true },
        contexts: {},
        table: [
          independentSection({
            id: "subsystems",
            run: subsystemDoctor({ fix: true }).pipe(
              Effect.provide(wired),
              Effect.provide(DefaultSubsystemDoctorLayer),
            ),
          }),
        ],
      }).pipe(Effect.provide(Layer.succeed(ConfigService, configService(Effect.succeed(config), config)))),
    );

    // Then
    const proxyCheck = report.checks.find(
      (check) => check.section === "subsystems" && check.name === "router",
    );
    expect(setupCalls).toBe(1);
    expect(proxyCheck).toMatchObject({
      status: "pass",
      context: { subsystemId: "traefik", ready: "true", state: "running", fixOutcome: "recovered" },
    });
    expect(proxyCheck?.context.state).not.toBe("stopped");
    expect(proxyCheck?.context.fixError).toBeUndefined();
    expect(mentionsUnavailableStub(report)).toBe(false);
  });
});
