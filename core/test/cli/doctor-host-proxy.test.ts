import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigService, PathsService, RuntimeProviderRegistry } from "@lando/core/services";
import { ensureHostProxyContainerDirectory } from "@lando/engine/subsystems/host-proxy/run-directory";
import {
  HOST_PROXY_WORKER_PROTOCOL_VERSION,
  type HostProxyWorkerRecord,
  writeWorkerRecord as writeWorkerRecordV2,
} from "@lando/engine/subsystems/host-proxy/worker-state";
import { makeLandoPaths, sanitizeAppName } from "@lando/paths";
import { ServiceExecError } from "@lando/sdk/errors";
import { AbsolutePath, GlobalConfig, ProviderId } from "@lando/sdk/schema";
import { makeTestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { type Context, Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { doctor } from "../../src/cli/commands/doctor.ts";
import { hostProxyTransportDoctorChecks } from "../../src/cli/commands/doctor-host-proxy.ts";
import { HostProxyDoctorFileSystem } from "../../src/cli/commands/doctor-host-proxy-filesystem.ts";
import { DoctorReportSchema, collectDoctorReport } from "../../src/cli/commands/doctor-report.ts";
import { independentSection } from "../../src/cli/commands/doctor-sections";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const testProvider = makeTestRuntimeProvider();
const roots: string[] = [];
const servers: Server[] = [];
const writeWorkerRecord = (
  app: Parameters<typeof writeWorkerRecordV2>[0],
  paths: Parameters<typeof writeWorkerRecordV2>[1],
  record: Omit<HostProxyWorkerRecord, "sessionId" | "token" | "configDigest" | "providerId"> & {
    readonly providerId?: string;
  },
  access: Parameters<typeof writeWorkerRecordV2>[3],
) =>
  writeWorkerRecordV2(
    app,
    paths,
    {
      providerId: String(testProvider.id),
      sessionId: "doctor-session",
      token: "doctor-bearer",
      configDigest: "doctor-config",
      ...record,
    },
    access,
  );

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) return resolve();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const tempRoot = async (prefix = "lando-doctor-host-proxy-"): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
};

const buildRegistry = (provider: typeof testProvider) =>
  makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make(provider.id)]),
    select: () => Effect.succeed(provider),
  });

const buildConfigService = (userDataRoot: string): Context.Service.Shape<typeof ConfigService> => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({
    defaultProviderId: ProviderId.make("lando"),
    telemetry: { enabled: false },
    userDataRoot: AbsolutePath.make(userDataRoot),
  });
  const load = Effect.succeed(config);
  return ConfigService.of({
    load,
    get: (key) => Effect.map(load, (loadedConfig) => loadedConfig[key]),
  });
};

const runDoctor = (
  userDataRoot: string,
  provider: typeof testProvider = testProvider,
  env?: Readonly<Record<string, string | undefined>>,
) =>
  Effect.runPromise(
    doctor(env === undefined ? {} : { env }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(RuntimeProviderRegistry, buildRegistry(provider)),
          Layer.succeed(ConfigService, ConfigService.of(buildConfigService(userDataRoot))),
          Layer.succeed(PathsService, makeLandoPaths({ userDataRoot, platform: "linux", env: {} })),
        ),
      ),
    ),
  );

const hostProxyDoctorLayer = (userDataRoot: string) =>
  Layer.mergeAll(
    HostProxyDoctorFileSystem.layer,
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot, platform: "linux", env: {} })),
  );

const listenUnix = (server: Server, socketPath: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      resolve();
    });
    server.listen(socketPath);
  });

const listenTcp = (server: Server): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      resolve();
    });
    server.listen(0, "127.0.0.1");
  });

describe("meta:doctor host-proxy transport reachability", () => {
  test.each(["supported", "outside"] as const)("reports a live Unix-socket worker (%s)", async (kind) => {
    // Given
    const root = await tempRoot("ldhp-");
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const runDir = makeLandoPaths({ userDataRoot: root }).hostProxyRunDir(app.id, app.root);
    const socketPath = join(
      await ensureHostProxyContainerDirectory(kind === "supported" ? runDir : join(root, "other-run")),
      "sock",
    );
    const controlToken = "doctor-control-token";
    let controlRequests = 0;
    const server = createServer((request, response) => {
      controlRequests += 1;
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "unix-socket",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenUnix(server, socketPath);
    await chmod(socketPath, 0o666);
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          transport: "unix-socket",
          socketPath,
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );

    // When
    const result = await runDoctor(root);

    // Then
    const check = result.checks.find((candidate) => candidate.name === "host-proxy-transport");
    expect(check).toMatchObject({
      status: kind === "supported" ? "pass" : "warn",
      severity: kind === "supported" ? "info" : "warn",
      context: {
        appId: "demo",
        transport: "unix-socket",
        privateRunDirectory: kind === "supported" ? "true" : "false",
        ...(kind === "supported"
          ? { reachability: "reachable" }
          : { reachability: "unreachable", failure: "socket-path-mismatch" }),
        endpoint: socketPath,
      },
      ...(kind === "supported" ? { solutions: [] } : {}),
    });
    if (kind === "outside") expect(controlRequests).toBe(0);
  });

  test("reports a live protocol-v1 legacy Unix-socket worker as reachable", async () => {
    // Given
    const root = await tempRoot();
    const appId = "legacy-demo";
    const runDir = join(makeLandoPaths({ userDataRoot: root }).hostProxyRunRoot, sanitizeAppName(appId));
    const socketPath = join(runDir, "host-proxy.sock");
    const controlToken = "legacy-control-token";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId,
          sessionId: "legacy-session",
          transport: "unix-socket",
          protocolVersion: 1,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    await listenUnix(server, socketPath);
    await chmod(socketPath, 0o600);
    await writeFile(
      join(runDir, "worker.json"),
      `${JSON.stringify({
        appId,
        transport: "unix-socket",
        socketPath,
        shimPath: join(runDir, "lando"),
        protocolVersion: 1,
        startedAt: "2026-07-15T00:00:00.000Z",
        pid: process.pid,
        controlToken,
      })}\n`,
    );

    // When
    const result = await runDoctor(root);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toMatchObject({
      subject: appId,
      status: "pass",
      context: { appId, transport: "unix-socket", reachability: "reachable" },
    });
  });

  test("warns when a live Unix socket is outside an owner-only run directory", async () => {
    // Given
    const root = await tempRoot("ldhp-");
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const runDir = makeLandoPaths({ userDataRoot: root }).hostProxyRunDir(app.id, app.root);
    const socketPath = join(await ensureHostProxyContainerDirectory(runDir), "sock");
    const controlToken = "doctor-control-token";
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "unix-socket",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenUnix(server, socketPath);
    await chmod(socketPath, 0o666);
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          transport: "unix-socket",
          socketPath,
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    await chmod(runDir, 0o755);

    // When
    const result = await runDoctor(root);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toMatchObject({
      status: "warn",
      context: {
        socketType: "socket",
        socketMode: "0666",
        privateRunDirectory: "false",
        reachability: "unreachable",
      },
    });
  });

  test("stays silent when no host-proxy worker is expected", async () => {
    // Given
    const root = await tempRoot();

    // When
    const result = await runDoctor(root);

    // Then
    expect(result.checks.some((check) => check.name === "host-proxy-transport")).toBe(false);
    expect(result.checks.some((check) => check.name === "host-proxy-state")).toBe(false);
  });

  test("scans injected PathsService run root when config omits userDataRoot", async () => {
    // Given: ambient process env points at leftover workers; PathsService does not
    const isolated = await tempRoot();
    const ambient = await tempRoot();
    const isolatedApp = {
      kind: "user" as const,
      id: "isolated-app",
      root: AbsolutePath.make(join(isolated, "app")),
    };
    const ambientApp = {
      kind: "user" as const,
      id: "ambient-app",
      root: AbsolutePath.make(join(ambient, "app")),
    };
    const workerFields = {
      transport: "unix-socket" as const,
      protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
      startedAt: "2026-07-15T00:00:00.000Z",
      pid: process.pid,
      controlToken: "isolation-token",
    };
    await Effect.runPromise(
      writeWorkerRecord(
        isolatedApp,
        { userDataRoot: isolated },
        {
          appId: isolatedApp.id,
          appRoot: isolatedApp.root,
          socketPath: join(
            makeLandoPaths({ userDataRoot: isolated }).hostProxyRunDir(isolatedApp.id, isolatedApp.root),
            "container",
            "sock",
          ),
          shimPath: join(isolated, "lando"),
          ...workerFields,
        },
        ownerOnlyFileAccess,
      ),
    );
    await Effect.runPromise(
      writeWorkerRecord(
        ambientApp,
        { userDataRoot: ambient },
        {
          appId: ambientApp.id,
          appRoot: ambientApp.root,
          socketPath: join(
            makeLandoPaths({ userDataRoot: ambient }).hostProxyRunDir(ambientApp.id, ambientApp.root),
            "container",
            "sock",
          ),
          shimPath: join(ambient, "lando"),
          ...workerFields,
        },
        ownerOnlyFileAccess,
      ),
    );
    const previousUserDataRoot = process.env.LANDO_USER_DATA_ROOT;
    process.env.LANDO_USER_DATA_ROOT = ambient;

    try {
      // When: options omit userDataRoot so only PathsService can isolate the scan
      const { checks } = await Effect.runPromise(
        hostProxyTransportDoctorChecks({
          provider: testProvider,
        }).pipe(
          Effect.provide(HostProxyDoctorFileSystem.layer),
          Effect.provide(
            Layer.succeed(
              PathsService,
              makeLandoPaths({ userDataRoot: isolated, platform: "linux", env: {} }),
            ),
          ),
        ),
      );

      // Then: one transport check for the injected root, none for ambient leftovers
      expect(
        checks.filter((check) => check.name === "host-proxy-transport").map((check) => check.context.appId),
      ).toEqual(["isolated-app"]);
    } finally {
      if (previousUserDataRoot === undefined) {
        Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
      } else process.env.LANDO_USER_DATA_ROOT = previousUserDataRoot;
    }
  });

  test("warns when the host-proxy worker root is unreadable as a directory", async () => {
    // Given
    const root = await tempRoot();
    const secret = "unreadable-root-secret";
    const userDataRoot = join(root, secret);
    const hostProxyRunRoot = makeLandoPaths({ userDataRoot }).hostProxyRunRoot;
    await mkdir(dirname(hostProxyRunRoot), { recursive: true });
    await writeFile(hostProxyRunRoot, "not-a-directory\n");

    // When
    const result = await runDoctor(userDataRoot, testProvider, { LANDO_TEST_TOKEN: secret });

    // Then
    const check = result.checks.find((candidate) => candidate.name === "host-proxy-state");
    expect(check).toMatchObject({
      status: "warn",
      severity: "warn",
      context: {
        workerState: "unreadable",
        reason: "worker-root-unreadable",
        errorCode: "ENOTDIR",
      },
      solutions: [
        {
          kind: "manual",
          description:
            "The persisted host-proxy worker state is unreadable or malformed. Inspect or remove that worker state, then retry.",
        },
      ],
    });
    const json = JSON.stringify(result);
    expect(json).toContain("host-proxy-state");
    expect(json).toContain("workerState");
    expect(json).not.toContain(secret);
  });

  test("skips a pre-upgrade TCP worker without probe metadata", async () => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const closedPortServer = createServer();
    await listenTcp(closedPortServer);
    const address = closedPortServer.address() as AddressInfo;
    await new Promise<void>((resolve) => closedPortServer.close(() => resolve()));
    const endpoint = `http://127.0.0.1:${address.port}`;
    const controlToken = "unreachable-control-token";
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: endpoint,
          shimPath: join(root, "lando.exe"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    const provider = {
      ...testProvider,
      platform: "win32" as const,
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    const check = result.checks.find((candidate) => candidate.name === "host-proxy-transport");
    expect(check).toBeUndefined();
    expect(result.skipped).toContainEqual({
      check: "host-proxy-transport:demo",
      reason: "pre-upgrade-record",
    });
    expect(JSON.stringify(result)).not.toContain(controlToken);
  });

  test("rejects a persisted TCP alias that does not match the provider gateway", async () => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const containerUrl = "http://unexpected.internal:32123";
    const controlToken = "unreachable-control-token";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "tcp-host-gateway",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenTcp(server);
    const address = server.address() as AddressInfo;
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: `http://127.0.0.1:${address.port}`,
          containerUrl,
          probeServices: ["appserver"],
          shimPath: join(root, "lando.exe"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    let execCalls = 0;
    const provider = {
      ...testProvider,
      platform: "win32" as const,
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
      exec: () => {
        execCalls += 1;
        return Effect.die("provider exec must not run for a mismatched container gateway");
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    const check = result.checks.find((candidate) => candidate.name === "host-proxy-transport");
    expect(check).toMatchObject({
      status: "warn",
      context: { reachability: "unreachable", failure: "container-gateway-mismatch" },
    });
    expect(execCalls).toBe(0);
  });

  test("redacts record-derived context before returning machine-readable doctor results", async () => {
    // Given
    const root = await tempRoot();
    const secret = "multi-format-secret-value";
    const app = { kind: "user" as const, id: `demo-${secret}`, root: AbsolutePath.make(join(root, "app")) };
    const socketPath = join(root, `${secret}.sock`);
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          transport: "unix-socket",
          socketPath,
          shimPath: join(root, secret),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken: secret,
        },
        ownerOnlyFileAccess,
      ),
    );

    // When
    const result = await runDoctor(root, testProvider, { LANDO_TEST_TOKEN: secret });

    // Then
    const json = JSON.stringify(result);
    expect(json).not.toContain(secret);
    expect(json).toContain("[redacted]");
  });

  test("proves TCP reachability from the persisted eligible service through its container alias", async () => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const controlToken = "control-token";
    const containerUrl = "http://host.containers.internal:32123";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "tcp-host-gateway",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenTcp(server);
    const address = server.address() as AddressInfo;
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: `http://127.0.0.1:${address.port}`,
          containerUrl,
          probeServices: ["a-stopped", "b-broken", "c-appserver"],
          shimPath: join(root, "lando.exe"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    const calls: Array<{ readonly target: unknown; readonly command: unknown }> = [];
    const provider = {
      ...testProvider,
      platform: "win32" as const,
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
      exec: (
        target: Parameters<typeof testProvider.exec>[0],
        command: Parameters<typeof testProvider.exec>[1],
      ) => {
        calls.push({ target, command });
        if (target.service === "a-stopped")
          return Effect.succeed({ exitCode: 1, stdout: "", stderr: "service is stopped" });
        if (target.service === "b-broken")
          return Effect.succeed({ exitCode: 127, stdout: "", stderr: "host proxy unavailable" });
        return Effect.succeed({
          exitCode: 0,
          stdout: JSON.stringify({
            apiVersion: "v4",
            command: "app:open",
            ok: true,
            result: {
              app: "demo",
              targets: [
                {
                  service: "appserver",
                  hostname: "demo.lndo.site",
                  scheme: "https",
                  url: "https://demo.lndo.site",
                },
              ],
              launch: "printed",
            },
            warnings: [],
            deprecations: [],
          }),
          stderr: "",
        });
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toMatchObject({
      status: "pass",
      context: { reachability: "reachable" },
      solutions: [],
    });
    expect(calls).toEqual([
      {
        target: { app: "demo", kind: "user", service: "a-stopped" },
        command: {
          command: ["/usr/local/bin/lando", "open", "--print", "--format=json"],
          env: { LANDO_HOST_PROXY_URL: containerUrl },
          stdin: "ignore",
          tty: false,
        },
      },
      {
        target: { app: "demo", kind: "user", service: "b-broken" },
        command: {
          command: ["/usr/local/bin/lando", "open", "--print", "--format=json"],
          env: { LANDO_HOST_PROXY_URL: containerUrl },
          stdin: "ignore",
          tty: false,
        },
      },
      {
        target: { app: "demo", kind: "user", service: "c-appserver" },
        command: {
          command: ["/usr/local/bin/lando", "open", "--print", "--format=json"],
          env: { LANDO_HOST_PROXY_URL: containerUrl },
          stdin: "ignore",
          tty: false,
        },
      },
    ]);
  });

  test("reports malformed worker state through redacted text and NDJSON context", async () => {
    // Given
    const root = await tempRoot();
    const secret = "malformed-state-secret";
    const runDir = join(makeLandoPaths({ userDataRoot: root }).hostProxyRunRoot, secret);
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, "worker.json"), "{not-json\n");

    // When
    const result = await runDoctor(root, testProvider, { LANDO_TEST_TOKEN: secret });

    // Then
    const check = result.checks.find((candidate) => candidate.name === "host-proxy-state");
    expect(check).toMatchObject({
      status: "warn",
      severity: "warn",
      context: { workerState: "malformed" },
    });
    const json = JSON.stringify(result);
    expect(json).toContain("host-proxy-state");
    expect(json).toContain("workerState");
    expect(json).not.toContain(secret);
  });

  test("treats a schema-valid app:open error envelope as transport reachability proof", async () => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const controlToken = "control-token";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "tcp-host-gateway",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenTcp(server);
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP test address.");
    const containerUrl = "http://host.containers.internal:32123";
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: `http://127.0.0.1:${address.port}`,
          containerUrl,
          probeServices: ["appserver"],
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    const commands: unknown[] = [];
    const provider = {
      ...testProvider,
      tcpHostGateway: "host.containers.internal",
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
      exec: (
        _target: Parameters<typeof testProvider.exec>[0],
        command: Parameters<typeof testProvider.exec>[1],
      ) => {
        commands.push(command.command);
        return Effect.succeed({
          exitCode: 1,
          stdout: JSON.stringify({
            apiVersion: "v4",
            command: "app:open",
            ok: false,
            error: {
              _tag: "LandoCommandError",
              message: "No routes matched.",
              remediation: "Configure a route for the app before opening it.",
            },
            warnings: [],
            deprecations: [],
          }),
          stderr: "No routes matched.",
        });
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toMatchObject({
      status: "pass",
      context: { reachability: "reachable" },
      solutions: [],
    });
    expect(commands).toEqual([["/usr/local/bin/lando", "open", "--print", "--format=json"]]);
  });

  test.each([
    ["scratch", "resolved", (dataRoot: string) => join(dataRoot, "scratch", "scratch-demo-abc123", "root")],
    ["scratch", "configured", (dataRoot: string) => join(dataRoot, "scratch", "scratch-demo-abc123", "root")],
    ["user", "resolved", (dataRoot: string) => join(dataRoot, "..", "scratch-demo-abc123", "root")],
  ] as const)(
    "probes a %s app as its own kind when the data root is a symlink and its record holds the %s root",
    async (kind, recorded, rootIn) => {
      // Given a data root behind a symlink and a live worker for one of its apps.
      const base = await realpath(await tempRoot());
      await mkdir(join(base, "real"));
      const dataRoot = join(base, "link");
      await symlink(join(base, "real"), dataRoot);
      const appRoot = rootIn(recorded === "resolved" ? join(base, "real") : dataRoot);
      await mkdir(appRoot, { recursive: true });
      const app = { kind, id: "scratch-demo-abc123", root: AbsolutePath.make(appRoot) };
      const server = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            appId: app.id,
            sessionId: "doctor-session",
            transport: "tcp-host-gateway",
            protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
            pid: process.pid,
            bridge: "none",
          }),
        );
      });
      servers.push(server);
      await listenTcp(server);
      const { port } = server.address() as AddressInfo;
      await Effect.runPromise(
        writeWorkerRecord(
          app,
          { userDataRoot: dataRoot },
          {
            appId: app.id,
            appRoot: app.root,
            transport: "unix-socket",
            url: `http://127.0.0.1:${port}`,
            socketPath: "/home/user/host-proxy.sock",
            probeServices: ["appserver"],
            shimPath: join(dataRoot, "lando"),
            protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
            startedAt: "2026-07-15T00:00:00.000Z",
            pid: process.pid,
            controlToken: "control-token",
          },
          ownerOnlyFileAccess,
        ),
      );
      const kinds: unknown[] = [];
      // When the doctor probes its container.
      await runDoctor(dataRoot, {
        ...testProvider,
        exec: (target) => {
          kinds.push(target.kind);
          return Effect.succeed({ exitCode: 1, stdout: "", stderr: "" });
        },
      });
      // Then it asks the provider for the app of that kind.
      expect(kinds).toEqual([kind]);
    },
  );

  test("probes a bridged guest Unix socket through the container instead of the host filesystem", async () => {
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const controlToken = "control-token";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "tcp-host-gateway",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenTcp(server);
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP test address.");
    const guestSocket = "/home/user/.local/share/lando/host-proxy/session/host-proxy.sock";
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "unix-socket",
          url: `http://127.0.0.1:${address.port}`,
          socketPath: guestSocket,
          probeServices: ["appserver"],
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    const commands: unknown[] = [];
    const provider = {
      ...testProvider,
      exec: (
        _target: Parameters<typeof testProvider.exec>[0],
        command: Parameters<typeof testProvider.exec>[1],
      ) => {
        commands.push(command);
        return Effect.succeed({
          exitCode: 1,
          stdout: JSON.stringify({
            apiVersion: "v4",
            command: "app:open",
            ok: false,
            error: {
              _tag: "LandoCommandError",
              message: "No routes matched.",
              remediation: "Configure a route for the app before opening it.",
            },
            warnings: [],
            deprecations: [],
          }),
          stderr: "No routes matched.",
        });
      },
    };

    const result = await runDoctor(root, provider);

    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toMatchObject({
      status: "pass",
      context: { transport: "unix-socket", endpoint: guestSocket, reachability: "reachable" },
      solutions: [],
    });
    expect(commands).toEqual([
      {
        command: ["/usr/local/bin/lando", "open", "--print", "--format=json"],
        env: {},
        stdin: "ignore",
        tty: false,
      },
    ]);
  });

  test("warns when a bridged worker record has no guest socket path", async () => {
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "unix-socket",
          url: "http://127.0.0.1:1",
          probeServices: ["appserver"],
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken: "control-token",
        },
        ownerOnlyFileAccess,
      ),
    );

    const result = await runDoctor(root);

    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toMatchObject({
      status: "warn",
      context: {
        transport: "unix-socket",
        endpoint: "missing",
        reachability: "unreachable",
        failure: "guest-socket-missing",
      },
      solutions: [{ command: "lando restart" }],
    });
  });

  test("does not execute a worker persisted for another provider", async () => {
    // Given
    const root = await tempRoot();
    const appRoot = AbsolutePath.make(join(root, "app"));
    const paths = makeLandoPaths({ userDataRoot: root });
    const runDir = paths.hostProxyRunDir("demo", appRoot);
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, "worker.json"),
      `${JSON.stringify({
        appId: "demo",
        appRoot,
        providerId: "different-provider",
        sessionId: "doctor-session",
        token: "doctor-bearer",
        configDigest: "doctor-config",
        transport: "tcp-host-gateway",
        url: "http://127.0.0.1:1",
        containerUrl: "http://host.containers.internal:32123",
        probeServices: ["appserver"],
        shimPath: join(root, "lando"),
        protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
        startedAt: "2026-07-15T00:00:00.000Z",
        pid: process.pid,
        controlToken: "control-token",
      })}\n`,
    );
    let execCalls = 0;
    const provider = {
      ...testProvider,
      tcpHostGateway: "host.containers.internal",
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
      exec: () => {
        execCalls += 1;
        return Effect.die("mismatched provider must not execute the worker");
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toBeUndefined();
    expect(result.skipped).toContainEqual({
      check: "host-proxy-transport:demo",
      reason: "provider-mismatch",
    });
    expect(execCalls).toBe(0);
  });

  test("skips legacy TCP state without probe metadata", async () => {
    // Given
    const root = await tempRoot();
    const appId = "legacy-tcp";
    const runDir = join(makeLandoPaths({ userDataRoot: root }).hostProxyRunRoot, sanitizeAppName(appId));
    await mkdir(runDir, { recursive: true });
    await chmod(runDir, 0o700);
    await writeFile(
      join(runDir, "worker.json"),
      `${JSON.stringify({
        appId,
        transport: "tcp-host-gateway",
        url: "http://127.0.0.1:1",
        shimPath: join(root, "lando"),
        protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
        startedAt: "2026-07-15T00:00:00.000Z",
        pid: process.pid,
        controlToken: "control-token",
      })}\n`,
    );
    const provider = {
      ...testProvider,
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toBeUndefined();
    expect(result.skipped).toContainEqual({
      check: `host-proxy-transport:${appId}`,
      reason: "pre-upgrade-record",
    });
  });

  test("distinguishes an authenticated control failure from a container probe failure", async () => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: "http://127.0.0.1:1",
          containerUrl: "http://host.containers.internal:32123",
          probeServices: ["appserver"],
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken: "control-token",
        },
        ownerOnlyFileAccess,
      ),
    );
    const provider = {
      ...testProvider,
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toMatchObject({
      status: "warn",
      context: { failure: "control-probe-failed" },
    });
  });

  test("caps and sorts persisted worker state before diagnosis", async () => {
    // Given
    const root = await tempRoot();
    const paths = makeLandoPaths({ userDataRoot: root });
    for (const name of ["worker-c", "worker-a", "worker-b"]) {
      const runDir = join(paths.hostProxyRunRoot, name);
      await mkdir(runDir, { recursive: true });
      await writeFile(join(runDir, "worker.json"), "{not-json\n");
    }

    // When
    const { checks } = await Effect.runPromise(
      hostProxyTransportDoctorChecks({
        provider: testProvider,
        limits: { maxWorkers: 2, maxProbeServices: 8, budgetMs: 1_000 },
      }).pipe(Effect.provide(hostProxyDoctorLayer(root))),
    );

    // Then
    expect(checks.filter((check) => check.name === "host-proxy-state").map((check) => check.subject)).toEqual(
      [
        join(paths.hostProxyRunRoot, "worker-a", "worker.json"),
        join(paths.hostProxyRunRoot, "worker-b", "worker.json"),
      ],
    );
  });

  test("caps workers using locale-independent code-point order", async () => {
    // Given
    const root = await tempRoot();
    const paths = makeLandoPaths({ userDataRoot: root });
    for (const name of ["ä-worker", "z-worker"]) {
      const runDir = join(paths.hostProxyRunRoot, name);
      await mkdir(runDir, { recursive: true });
      await writeFile(join(runDir, "worker.json"), "{not-json\n");
    }

    // When
    const { checks } = await Effect.runPromise(
      hostProxyTransportDoctorChecks({
        provider: testProvider,
        limits: { maxWorkers: 1, maxProbeServices: 8, budgetMs: 1_000 },
      }).pipe(Effect.provide(hostProxyDoctorLayer(root))),
    );

    // Then
    expect(checks.find((check) => check.name === "host-proxy-state")?.context.statePath).toBe(
      join(paths.hostProxyRunRoot, "z-worker", "worker.json"),
    );
  });

  test("caps and sorts persisted probe services", async () => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const controlToken = "control-token";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "tcp-host-gateway",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenTcp(server);
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP test address.");
    const services = Array.from(
      { length: 10 },
      (_, index) => `service-${String(9 - index).padStart(2, "0")}`,
    );
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: `http://127.0.0.1:${address.port}`,
          containerUrl: "http://host.containers.internal:32123",
          probeServices: services,
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    const calls: string[] = [];
    const provider = {
      ...testProvider,
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
      exec: (target: Parameters<typeof testProvider.exec>[0]) => {
        calls.push(String(target.service));
        return Effect.succeed({ exitCode: 1, stdout: "not-an-envelope", stderr: "failed" });
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    expect(calls).toEqual(
      Array.from({ length: 8 }, (_, index) => `service-${String(index).padStart(2, "0")}`),
    );
    expect(result.skipped).toContainEqual({
      check: "host-proxy-transport:demo",
      reason: "probe-service-cap-exhausted",
    });
  });

  test("skips stopped and unavailable probe services when reachability is inconclusive", async () => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const controlToken = "control-token";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "tcp-host-gateway",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenTcp(server);
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP test address.");
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: `http://127.0.0.1:${address.port}`,
          containerUrl: "http://host.containers.internal:32123",
          probeServices: ["stopped", "unavailable"],
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    const calls: string[] = [];
    const provider = {
      ...testProvider,
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
      exec: (target: Parameters<typeof testProvider.exec>[0]) => {
        calls.push(String(target.service));
        if (target.service === "stopped")
          return Effect.succeed({ exitCode: 1, stdout: "", stderr: "service is stopped" });
        return Effect.fail(
          new ServiceExecError({
            providerId: testProvider.id,
            operation: "exec",
            service: target.service,
            message: "service is unavailable",
            remediation:
              "Confirm the target service is running and the exec command is valid inside that container, then retry.",
          }),
        );
      },
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toBeUndefined();
    expect(result.skipped).toContainEqual({
      check: "host-proxy-transport:demo",
      reason: "probe-services-inconclusive",
    });
    expect(calls).toEqual(["stopped", "unavailable"]);
    const report = await Effect.runPromise(
      collectDoctorReport({
        options: { env: {} },
        contexts: {},
        table: [independentSection({ id: "provider", run: Effect.succeed(result) })],
      }).pipe(Effect.provideService(ConfigService, buildConfigService(root))),
    );
    const encoded = Schema.encodeSync(DoctorReportSchema)(report);
    expect(
      encoded.checks
        .filter((check) => check.section === "provider")
        .some((check) => check.name === "host-proxy-transport"),
    ).toBe(false);
    expect(encoded.skipped).toContainEqual({
      section: "provider",
      check: "host-proxy-transport:demo",
      reason: "probe-services-inconclusive",
    });
  });

  test.each([69, 127])("warns when app:open exits %d without a valid envelope", async (exitCode) => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const controlToken = "control-token";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "tcp-host-gateway",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenTcp(server);
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP test address.");
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: `http://127.0.0.1:${address.port}`,
          containerUrl: "http://host.containers.internal:32123",
          probeServices: ["appserver"],
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    const provider = {
      ...testProvider,
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
      exec: () => Effect.succeed({ exitCode, stdout: "", stderr: "host proxy unavailable" }),
    };

    // When
    const result = await runDoctor(root, provider);

    // Then
    expect(result.checks.find((candidate) => candidate.name === "host-proxy-transport")).toMatchObject({
      status: "warn",
      severity: "warn",
      context: { reachability: "unreachable", failure: "container-probe-failed" },
    });
  });

  test("ends aggregate diagnosis at its overall budget without a false warning", async () => {
    // Given
    const root = await tempRoot();
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(join(root, "app")) };
    const controlToken = "control-token";
    const server = createServer((request, response) => {
      if (request.headers["x-lando-host-proxy-control"] !== controlToken) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          appId: app.id,
          sessionId: "doctor-session",
          transport: "tcp-host-gateway",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          pid: process.pid,
          bridge: "none",
        }),
      );
    });
    servers.push(server);
    await listenTcp(server);
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP test address.");
    const malformedRunDir = join(makeLandoPaths({ userDataRoot: root }).hostProxyRunRoot, "000-malformed");
    const probeStarted = Effect.runSync(Deferred.make<void>());
    await mkdir(malformedRunDir, { recursive: true });
    await writeFile(join(malformedRunDir, "worker.json"), "{not-json\n");
    await Effect.runPromise(
      writeWorkerRecord(
        app,
        { userDataRoot: root },
        {
          appId: app.id,
          appRoot: app.root,
          providerId: String(testProvider.id),
          transport: "tcp-host-gateway",
          url: `http://127.0.0.1:${address.port}`,
          containerUrl: "http://host.containers.internal:32123",
          probeServices: ["appserver"],
          shimPath: join(root, "lando"),
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          startedAt: "2026-07-15T00:00:00.000Z",
          pid: process.pid,
          controlToken,
        },
        ownerOnlyFileAccess,
      ),
    );
    const provider = {
      ...testProvider,
      tcpHostGateway: "host.containers.internal",
      capabilities: {
        ...testProvider.capabilities,
        hostProxy: {
          containerTargets: [{ os: "linux" as const, arch: "x64" as const }],
          tcpHostGateway: "host.containers.internal",
        },
      },
      exec: () =>
        Deferred.succeed(probeStarted, undefined).pipe(
          Effect.andThen(Effect.sleep(75)),
          Effect.as({ exitCode: 1, stdout: "not-an-envelope", stderr: "failed" }),
        ),
    };

    // When
    const { checks, skipped } = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          hostProxyTransportDoctorChecks({
            provider,
            limits: { maxWorkers: 32, maxProbeServices: 8, budgetMs: 25 },
          }),
        );
        yield* Deferred.await(probeStarted);
        yield* TestClock.adjust("25 millis");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(hostProxyDoctorLayer(root)), Effect.provide(TestClock.layer())),
    );

    // Then
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ name: "host-proxy-state", status: "warn" });
    expect(skipped).toContainEqual({
      reason: "worker-budget-exhausted",
    });
  });

  test("bounds root discovery with the aggregate Effect-clock budget without a false warning", async () => {
    // Given
    const root = await tempRoot();
    let rootReads = 0;
    const rootReadStarted = Effect.runSync(Deferred.make<void>());
    const fileSystem = Layer.succeed(
      HostProxyDoctorFileSystem,
      HostProxyDoctorFileSystem.of({
        readRoot: Effect.fnUntraced(function* () {
          rootReads += 1;
          yield* Deferred.succeed(rootReadStarted, undefined);
          return yield* Effect.never;
        }),
        socketMetadata: () => Effect.succeed(undefined),
        socketDirectoryPrivate: () => Effect.die("not used"),
      }),
    );

    // When
    const { checks, skipped } = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          hostProxyTransportDoctorChecks({
            provider: testProvider,
            limits: { maxWorkers: 32, maxProbeServices: 8, budgetMs: 25 },
          }),
        );
        yield* Deferred.await(rootReadStarted);
        expect(rootReads).toBe(1);
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("25 millis");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(fileSystem),
        Effect.provide(
          Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: root, platform: "linux", env: {} })),
        ),
        Effect.provide(TestClock.layer()),
      ),
    );

    // Then
    expect(checks.some((check) => check.name === "host-proxy-state")).toBe(false);
    expect(checks.some((check) => check.name === "host-proxy-transport")).toBe(false);
    expect(skipped).toContainEqual({
      reason: "worker-root-budget-exhausted",
    });
  });
});
