import { describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { composeKnobsForDialect } from "@lando/container-runtime/podman/compose-knobs";
import {
  dockerCapabilitiesForHost,
  dockerCapabilitiesForPlatform,
  introspectProviderCapabilities,
  linuxDockerCapabilities,
  macosDockerCapabilities,
  makeDockerApiClient,
  layer as makeProviderLayer,
  npipeSocketPath,
  resolveDockerHost,
  windowsDockerCapabilities,
} from "@lando/provider-docker";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { makeMemoryLogFileAccess } from "@lando/sdk/log-follow";
import { ProviderCapabilities } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect, Exit, Result, Stream } from "effect";

const listen = (server: Server, socketPath: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

test.each(["linux", "darwin", "win32"] as const)(
  "Docker %s declares only its dialect realizations",
  (platform) => {
    expect(dockerCapabilitiesForPlatform(platform).composeKnobs?.supported).toEqual(
      composeKnobsForDialect("docker"),
    );
  },
);

const close = (server: Server): Promise<void> =>
  new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });

const createSelfSignedCertificate = async (
  directory: string,
): Promise<{ readonly key: string; readonly cert: string }> => {
  const keyPath = join(directory, "key.pem");
  const certPath = join(directory, "cert.pem");
  const proc = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-subj",
      "/CN=127.0.0.1",
      "-days",
      "1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exitCode !== 0) throw new Error(`openssl failed to create test certificate: ${stderr}`);
  return { key: await Bun.file(keyPath).text(), cert: await Bun.file(certPath).text() };
};

const listenTcp = (server: Server): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected TCP server address"));
        return;
      }
      resolve(address.port);
    });
  });

// The offline declaration carries `composePreservedPaths` only to withhold `start_interval`.
const UNDECLARED_COMPOSE_CAPABILITY_FIELDS = ["fileSyncTargets", "privateStorageReclaim"];

const withoutPreservedPaths = ({ composePreservedPaths: _paths, ...rest }: ProviderCapabilities) => rest;

const expectStartIntervalAwaitsLiveEvidence = (capabilities: ProviderCapabilities) => {
  expect(capabilities.composePreservedPaths?.supported).toEqual([]);
  expect(capabilities.composePreservedPaths?.withheld).toMatchObject([
    { key: "healthcheck.start_interval", remediation: expect.stringContaining("API 1.44") },
  ]);
};

// A live endpoint below API 1.44 withholds start_interval with the upgrade or the unpin step.
const expectStartIntervalNeedsNewerApi = (capabilities: ProviderCapabilities) => {
  expect(capabilities.composePreservedPaths?.supported).toEqual([]);
  expect(capabilities.composePreservedPaths?.withheld).toMatchObject([
    { key: "healthcheck.start_interval", remediation: expect.stringContaining("DOCKER_API_VERSION") },
  ]);
};

const EXPECTED_CAPABILITY_FIELDS = Object.keys(ProviderCapabilities.fields)
  .filter((field) => !UNDECLARED_COMPOSE_CAPABILITY_FIELDS.includes(field))
  // Declared only from a live engine.
  .filter((field) => field !== "volumeSubpath")
  .sort();

const EXPECTED_CAPABILITY_FIELDS_WITHOUT_HOST_PROXY = EXPECTED_CAPABILITY_FIELDS.filter(
  (field) => field !== "hostProxy",
);

describe("provider-docker capabilities", () => {
  test("native linux docker advertises bind-directory; desktop hosts advertise volume-relay", () => {
    // Given / When
    const native = dockerCapabilitiesForHost("linux", "/var/run/docker.sock");
    const desktop = [
      dockerCapabilitiesForHost("darwin", "/var/run/docker.sock"),
      dockerCapabilitiesForHost("win32", "npipe://./pipe/docker_engine"),
      dockerCapabilitiesForHost("linux", "/home/alice/.docker/desktop/docker.sock"),
    ];
    // Then
    expect(native.agentSocket).toEqual({ delivery: "bind-directory" });
    for (const capabilities of desktop)
      expect(capabilities.agentSocket).toEqual({ delivery: "volume-relay" });
  });

  test("declares image-renumber only on a local rootful engine", () => {
    const rootful = dockerCapabilitiesForHost("linux", "/var/run/docker.sock");
    expect(rootful.projectUserMapping).toBe("image-renumber");
    expect(rootful.bindOwnership).toBe("host-ids");

    const rootless = dockerCapabilitiesForHost("linux", "/var/run/docker.sock", { rootless: true });
    expect(rootless.projectUserMapping).toBe("unsupported");
    expect(rootless.bindOwnership).toBe("root-is-host-user");

    const remapped = dockerCapabilitiesForHost("linux", "/var/run/docker.sock", { usernsRemap: true });
    expect(remapped.projectUserMapping).toBe("unsupported");
    expect(remapped.bindOwnership).toBe("userns-remap");

    const remote = dockerCapabilitiesForHost("linux", "tcp://127.0.0.1:2375");
    expect(remote.projectUserMapping).toBe("unsupported");
    expect(remote.bindOwnership).toBe("unknown");
  });

  test("reports rootless and userns-remap from the engine's security options", async () => {
    const rootless = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: {
              info: Effect.succeed({
                ID: "fixture-docker",
                SecurityOptions: ["name=seccomp", "name=rootless"],
              }),
            },
          }),
        ),
      ),
    );
    expect(rootless.capabilities.rootless).toBe(true);
    expect(rootless.capabilities.bindOwnership).toBe("root-is-host-user");
    expect(rootless.capabilities.projectUserMapping).toBe("unsupported");

    const remapped = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({ ID: "fixture-docker", SecurityOptions: ["name=userns"] }) },
          }),
        ),
      ),
    );
    expect(remapped.capabilities.rootless).toBe(false);
    expect(remapped.capabilities.bindOwnership).toBe("userns-remap");
    expect(remapped.capabilities.projectUserMapping).toBe("unsupported");
  });

  test("declares every ProviderCapabilities field for Linux and macOS", () => {
    const linux = dockerCapabilitiesForPlatform("linux");
    const macos = dockerCapabilitiesForPlatform("darwin");

    expect(Object.keys(linux).sort()).toEqual(EXPECTED_CAPABILITY_FIELDS_WITHOUT_HOST_PROXY);
    expect(Object.keys(macos).sort()).toEqual(EXPECTED_CAPABILITY_FIELDS_WITHOUT_HOST_PROXY);
    expect(linux.artifactPull).toBe(true);
    expect(macos.artifactPull).toBe(true);
    expect(linux.bindMountPerformance).toBe("native");
    expect(macos.bindMountPerformance).toBe("slow");
    expect(linux.architectureEmulation).toBe(false);
    expect(macos.architectureEmulation).toBe(true);
    expect(macos.bindMounts).toBe(true);
    expect(linux.sharedCrossAppNetwork).toBe(true);
    expect(macos.sharedCrossAppNetwork).toBe(true);
    expectStartIntervalAwaitsLiveEvidence(linux);
    expectStartIntervalAwaitsLiveEvidence(macos);
    expect(linux.composeProjectFields).toEqual({ supported: ["configs"] });
    expect(macos.composeProjectFields).toEqual({ supported: ["configs"] });
  });

  test.each([
    ["1.44", true],
    ["1.48", true],
    ["1.43", false],
    [undefined, false],
  ] as const)(
    "declares healthcheck.start_interval from live requests at API %s: %p",
    async (version, honored) => {
      // Given a live endpoint whose start-interval requests would use this API version
      const api = { info: Effect.succeed({}), requestApiVersion: () => version };
      // When capabilities are introspected
      const capabilities = await Effect.runPromise(introspectProviderCapabilities(api, "linux"));
      // Then only an endpoint that honors StartInterval declares it; an older one names the fix
      if (honored)
        expect(capabilities.composePreservedPaths).toEqual({ supported: ["healthcheck.start_interval"] });
      else expectStartIntervalNeedsNewerApi(capabilities);
    },
  );

  test.each([
    ["1.45", true],
    ["1.44", undefined],
    [undefined, undefined],
  ] as const)("declares volume subpaths from live requests at API %s: %p", async (version, honored) => {
    // An older engine ignores the field and would mount the volume's root.
    const api = { info: Effect.succeed({}), requestApiVersion: () => version };
    const capabilities = await Effect.runPromise(introspectProviderCapabilities(api, "linux"));
    expect(capabilities.volumeSubpath).toBe(honored);
    expect(dockerCapabilitiesForHost("linux", "/var/run/docker.sock").volumeSubpath).toBeUndefined();
  });

  test("leaves native healthchecks to the Docker daemon", () => {
    expect(dockerCapabilitiesForHost("linux", "unix:///var/run/docker.sock").serviceHealth).toBe("native");
    expect(dockerCapabilitiesForHost("darwin", "unix:///var/run/docker.sock").serviceHealth).toBe("native");
  });

  test("classifies Docker host bind mount performance", () => {
    expect(dockerCapabilitiesForHost("linux", "/var/run/docker.sock").bindMountPerformance).toBe("native");
    expect(
      dockerCapabilitiesForHost("linux", "/home/alice/.docker/desktop/docker.sock").bindMountPerformance,
    ).toBe("slow");
    expect(dockerCapabilitiesForHost("linux", "tcp://127.0.0.1:2375").bindMountPerformance).toBe("slow");
    expect(dockerCapabilitiesForHost("darwin", "/var/run/docker.sock").bindMountPerformance).toBe("slow");
    expect(dockerCapabilitiesForHost("wsl", "/var/run/docker.sock").bindMountPerformance).toBe("native");
  });

  test("advertises architectureEmulation only on Docker Desktop-class hosts", () => {
    expect(dockerCapabilitiesForHost("linux", "/var/run/docker.sock").architectureEmulation).toBe(false);
    expect(dockerCapabilitiesForHost("wsl", "/var/run/docker.sock").architectureEmulation).toBe(false);
    expect(dockerCapabilitiesForHost("darwin", "/var/run/docker.sock").architectureEmulation).toBe(true);
    expect(dockerCapabilitiesForHost("win32", "npipe://./pipe/docker_engine").architectureEmulation).toBe(
      true,
    );
  });

  test("keeps WSL identity while using Linux-family behavior", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "wsl",
            env: { HOME: "/home/alice", LANDO_DOCKER_DESKTOP: "1" },
            dockerApi: { info: Effect.succeed({ Architecture: "x86_64" }) },
          }),
        ),
      ),
    );

    expect(provider.platform).toBe("wsl");
    expect(
      Result.getOrThrow(
        resolveDockerHost({ platform: "wsl", env: { HOME: "/home/alice", LANDO_DOCKER_DESKTOP: "1" } }),
      ).host,
    ).toBe("unix:///home/alice/.docker/desktop/docker.sock");
    expect(provider.capabilities.bindMountPerformance).toBe("slow");
  });

  test("introspects platform-specific Docker capabilities after API discovery", async () => {
    const linuxProvider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({ ID: "fixture-docker" }) },
          }),
        ),
      ),
    );
    const macosProvider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "darwin",
            env: {},
            dockerApi: { info: Effect.succeed({ ID: "fixture-docker" }) },
          }),
        ),
      ),
    );

    // A live endpoint without API 1.44 evidence withholds start_interval with the upgrade step.
    expectStartIntervalNeedsNewerApi(linuxProvider.capabilities);
    expect(withoutPreservedPaths(linuxProvider.capabilities)).toEqual(
      withoutPreservedPaths({ ...linuxDockerCapabilities, serviceLogSources: false }),
    );
    expectStartIntervalNeedsNewerApi(macosProvider.capabilities);
    expect(withoutPreservedPaths(macosProvider.capabilities)).toEqual(
      withoutPreservedPaths({ ...macosDockerCapabilities, serviceLogSources: false }),
    );
  });

  test("selects a Podman compatibility endpoint with marker evidence and never falls back to its daemon ID", async () => {
    let markerStatus = 200;
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: {
              info: Effect.succeed({
                ID: "transient-podman-id",
                BuildahVersion: "1.44.0",
                Name: "host",
                DockerRootDir: "/storage",
              }),
              request: ({ method, path }) =>
                method === "GET" && path === "/volumes/lando-storage-identity-v1"
                  ? Effect.sync(() => ({
                      status: markerStatus,
                      body: JSON.stringify({
                        Name: "lando-storage-identity-v1",
                        Driver: "local",
                        Options: {},
                        Labels: {
                          "dev.lando.storage-identity-version": "1",
                          "dev.lando.storage-identity": "c58cacbb-4dbe-4f0b-bd86-8dc9bf9a390c",
                        },
                      }),
                    }))
                  : Effect.die("Expected read-only marker lookup"),
            },
          }),
        ),
      ),
    );
    expect(provider.engineIdentity?.fingerprint).toMatch(/^podman-storage-v1:/u);

    markerStatus = 403;
    const readIdentity = provider.readEngineIdentity;
    if (readIdentity === undefined) throw new Error("Missing readEngineIdentity");
    expect(await Effect.runPromise(readIdentity)).toBeUndefined();
  });

  test("falls back to static capabilities when default Docker API construction cannot inspect info", async () => {
    const dockerHost = "/tmp/lando-missing-docker.sock";
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({ platform: "linux", env: { LANDO_TEST_DOCKER_SOCKET: dockerHost } }),
        ),
      ),
    );

    expect(provider.capabilities).toEqual({
      ...dockerCapabilitiesForHost("linux", dockerHost),
      serviceLogSources: false,
    });
  });

  test("does not mask explicitly injected Docker API capability failures", async () => {
    const exit = await Effect.runPromiseExit(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: {
              info: Effect.fail(
                new ProviderUnavailableError({
                  providerId: "docker",
                  operation: "capabilities",
                  message: "injected failure",
                  remediation:
                    "Install or start the `docker` provider and confirm it can perform `capabilities`.",
                }),
              ),
            },
          }),
        ),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("uses Docker info architecture for host-proxy target capability", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({ ID: "fixture-docker", Architecture: "aarch64" }) },
          }),
        ),
      ),
    );

    expect(provider.capabilities.hostProxy?.containerTargets).toEqual([{ os: "linux", arch: "arm64" }]);
  });

  test("omits Docker host-proxy target capability when API architecture is missing", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({}) },
          }),
        ),
      ),
    );

    expect(provider.capabilities.hostProxy).toBeUndefined();
  });

  test("default construction introspects Docker info architecture through resolved socket transport", async () => {
    const socketDir = await mkdtemp(join(tmpdir(), "lando-provider-docker-default-info-"));
    const socketPath = join(socketDir, "docker.sock");
    const requests: string[] = [];
    const responseBody = JSON.stringify({ ID: "fixture-docker", Architecture: "x86_64" });
    const server = createServer((socket) => {
      socket.once("data", (chunk) => {
        requests.push(chunk.toString());
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${responseBody.length}\r\n\r\n${responseBody}`,
        );
      });
    });

    try {
      await listen(server, socketPath);
      const provider = await Effect.runPromise(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({ platform: "linux", env: { LANDO_TEST_DOCKER_SOCKET: socketPath } }),
          ),
        ),
      );

      expect(requests).toHaveLength(1);
      expect(requests[0]).toStartWith("GET /v1.43/info HTTP/1.1");
      expect(provider.capabilities.hostProxy?.containerTargets).toEqual([{ os: "linux", arch: "x64" }]);
    } finally {
      await close(server);
      await rm(socketDir, { recursive: true, force: true });
    }
  });

  test("advertises Docker Desktop host alias for Windows TCP transport", () => {
    expect(dockerCapabilitiesForHost("win32", "npipe://./pipe/docker_engine").hostProxy).toEqual({
      containerTargets: [],
      tcpHostGateway: "host.docker.internal",
    });
  });

  test("advertises service log source following only when file access is injected", async () => {
    const fs = makeMemoryLogFileAccess();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({}) },
            logFileAccess: fs.access,
          }),
        ),
      ),
    );

    expect(provider.capabilities.serviceLogSources).toBe(true);
  });

  test("advertises service log source following when a helper payload matches Docker info architecture", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({ ID: "fixture-docker", Architecture: "aarch64" }) },
            resolveContainerHelper: () => Effect.die("provider construction resolved helper bytes"),
          }),
        ),
      ),
    );

    expect(provider.capabilities.serviceLogSources).toBe(true);
  });

  test("does not advertise service log source following when Docker info architecture has no helper payload", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({ Architecture: "riscv64" }) },
            resolveContainerHelper: () => Effect.die("provider construction resolved helper bytes"),
          }),
        ),
      ),
    );

    expect(provider.capabilities.serviceLogSources).toBe(false);
  });

  test("uses resolved Docker hosts for API creation and capabilities", async () => {
    const createdHosts: Array<string> = [];
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: {},
            dockerApiFactory: (endpoint) => {
              createdHosts.push(endpoint.host);
              return { info: Effect.succeed({}) };
            },
          }),
        ),
      ),
    );
    const desktopProvider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            env: { HOME: "/home/alice", LANDO_DOCKER_DESKTOP: "1" },
            dockerApiFactory: (endpoint) => {
              createdHosts.push(endpoint.host);
              return { info: Effect.succeed({}) };
            },
          }),
        ),
      ),
    );

    expect(createdHosts).toEqual([
      "unix:///var/run/docker.sock",
      "unix:///home/alice/.docker/desktop/docker.sock",
    ]);
    expect(provider.capabilities.bindMountPerformance).toBe("native");
    expect(desktopProvider.capabilities.bindMountPerformance).toBe("slow");
  });

  test("declares the Windows capability matrix with slow bind mount performance", () => {
    const windows = dockerCapabilitiesForPlatform("win32");

    expect(Object.keys(windows).sort()).toEqual(EXPECTED_CAPABILITY_FIELDS);
    expect(windows.artifactPull).toBe(true);
    expect(windows.bindMountPerformance).toBe("slow");
    expect(windows.bindMounts).toBe(true);
    expect(windows.sharedCrossAppNetwork).toBe(true);
    expectStartIntervalAwaitsLiveEvidence(windows);
    expect(windows.composeProjectFields).toEqual({ supported: ["configs"] });
    expect(windows).toEqual(windowsDockerCapabilities);
  });

  test("classifies Windows Docker Desktop bind mount performance", () => {
    expect(dockerCapabilitiesForHost("win32", "npipe://./pipe/docker_engine").bindMountPerformance).toBe(
      "slow",
    );
    expect(dockerCapabilitiesForHost("win32", "tcp://127.0.0.1:2375").bindMountPerformance).toBe("slow");
  });

  test("introspects the Windows Docker capability matrix after API discovery", async () => {
    const windowsProvider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "win32",
            env: {},
            dockerApi: { info: Effect.succeed({ ID: "fixture-docker" }) },
          }),
        ),
      ),
    );

    expectStartIntervalNeedsNewerApi(windowsProvider.capabilities);
    expect(withoutPreservedPaths(windowsProvider.capabilities)).toEqual(
      withoutPreservedPaths({ ...windowsDockerCapabilities, serviceLogSources: false }),
    );
    expect(windowsProvider.capabilities.bindMountPerformance).toBe("slow");
  });

  test("uses the resolved Windows Docker host when constructing the API client", async () => {
    const createdHosts: Array<string> = [];
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "win32",
            env: {},
            dockerApiFactory: (endpoint) => {
              createdHosts.push(endpoint.host);
              return { info: Effect.succeed({}) };
            },
          }),
        ),
      ),
    );

    expect(createdHosts).toEqual(["npipe://./pipe/docker_engine"]);
    expect(provider.capabilities.bindMountPerformance).toBe("slow");
  });

  test("constructs an npipe Docker API client without invoking the transport", () => {
    const client = makeDockerApiClient({
      host: "npipe://./pipe/docker_engine",
      transport: { kind: "socket" },
    });
    expect(typeof client.request).toBe("function");
    expect(typeof client.stream).toBe("function");
  });

  test("normalizes Docker Desktop npipe URIs to Windows named-pipe paths", () => {
    expect(npipeSocketPath("npipe://./pipe/docker_engine")).toBe("\\\\.\\pipe\\docker_engine");
    expect(npipeSocketPath("npipe:////./pipe/docker_engine")).toBe("\\\\.\\pipe\\docker_engine");
  });

  test("sends npipe Docker API requests over an IPC socket", async () => {
    const socketDir = await mkdtemp(join(tmpdir(), "lando-provider-docker-npipe-"));
    const socketPath = join(socketDir, "docker.sock");
    const requests: string[] = [];
    const server = createServer((socket) => {
      socket.once("data", (chunk) => {
        requests.push(chunk.toString());
        socket.end("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}");
      });
    });

    try {
      await listen(server, socketPath);
      const client = makeDockerApiClient({ host: `npipe:${socketPath}`, transport: { kind: "socket" } });
      await Effect.runPromise(client.info);

      expect(requests).toHaveLength(1);
      expect(requests[0]).toStartWith("GET /v1.43/info HTTP/1.1");
    } finally {
      await close(server);
      await rm(socketDir, { recursive: true, force: true });
    }
  });

  test("streams npipe Docker API responses over an IPC socket", async () => {
    const socketDir = await mkdtemp(join(tmpdir(), "lando-provider-docker-npipe-stream-"));
    const socketPath = join(socketDir, "docker.sock");
    const body = new Uint8Array([1, 2, 3]);
    const server = createServer((socket) => {
      socket.once("data", () => {
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`);
        socket.end(body);
      });
    });

    try {
      await listen(server, socketPath);
      const client = makeDockerApiClient({ host: `npipe:${socketPath}`, transport: { kind: "socket" } });
      if (client.stream === undefined) throw new Error("Expected npipe Docker API client to expose stream");
      const chunks = await Effect.runPromise(
        client.stream({ method: "GET", path: "/containers/lando-myapp--web/logs?stdout=true" }).pipe(
          Stream.runCollect,
          Effect.map((collected) => Array.from(collected)),
        ),
      );

      expect(chunks).toEqual([body]);
    } finally {
      await close(server);
      await rm(socketDir, { recursive: true, force: true });
    }
  });
  test("plain https:// rejects a self-signed engine and names the TLS files step", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "lando-provider-docker-https-plain-"));
    const { key, cert } = await createSelfSignedCertificate(tempDir);
    const server = createTlsServer({ key, cert }, (socket) => socket.end());
    try {
      const port = await listenTcp(server);
      const client = makeDockerApiClient({
        host: `https://127.0.0.1:${port}`,
        transport: { kind: "system-ca" },
      });
      if (client.request === undefined) throw new Error("Expected HTTPS Docker API client to expose request");
      const error = await Effect.runPromise(
        client.request({ method: "GET", path: "/info" }).pipe(Effect.flip),
      );
      expect(error.message).toContain("did not verify against the system CA roots");
      expect(error.remediation).toContain("DOCKER_CERT_PATH");
    } finally {
      await close(server);
      await rm(tempDir, { recursive: true, force: true });
    }
  });
  test("streams attached stdin over HTTPS Docker API sockets", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "lando-provider-docker-https-stream-"));
    const { key, cert } = await createSelfSignedCertificate(tempDir);
    const body = new TextEncoder().encode("ok");
    const requests: string[] = [];
    const server = createTlsServer({ key, cert }, (socket) => {
      socket.once("data", (chunk) => {
        requests.push(chunk.toString());
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`);
        socket.end(body);
      });
    });
    try {
      // The self-signed engine certificate is its own CA; DOCKER_TLS_VERIFY reads it (plus the
      // client pair) from DOCKER_CERT_PATH, so the stream connects over verified TLS.
      await copyFile(join(tempDir, "cert.pem"), join(tempDir, "ca.pem"));
      const port = await listenTcp(server);
      const endpoint = resolveDockerHost({
        platform: "linux",
        env: {
          DOCKER_HOST: `https://127.0.0.1:${port}`,
          DOCKER_TLS_VERIFY: "1",
          DOCKER_CERT_PATH: tempDir,
        },
      });
      if (Result.isFailure(endpoint)) throw new Error(endpoint.failure.message);
      const client = makeDockerApiClient(endpoint.success);
      if (client.stream === undefined) throw new Error("Expected HTTPS Docker API client to expose stream");
      const chunks = await Effect.runPromise(
        client
          .stream({
            method: "POST",
            path: "/exec/session/start",
            stdin: (async function* () {
              yield new TextEncoder().encode("typed\n");
            })(),
            body: { Detach: false, Tty: true },
          })
          .pipe(
            Stream.runCollect,
            Effect.map((collected) => Array.from(collected)),
          ),
      );

      expect(requests[0]).toStartWith("POST /v1.43/exec/session/start HTTP/1.1");
      expect(chunks).toEqual([body]);
    } finally {
      await close(server);
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("streams delayed npipe chunked responses over an IPC socket", async () => {
    const socketDir = await mkdtemp(join(tmpdir(), "lando-provider-docker-npipe-stream-delayed-"));
    const socketPath = join(socketDir, "docker.sock");
    const encoder = new TextEncoder();
    const first = encoder.encode("hello");
    const second = encoder.encode(" world");
    const server = createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhe");
        setTimeout(() => socket.write("llo\r\n6\r\n wor"), 10);
        setTimeout(() => socket.end("ld\r\n0\r\n\r\n"), 20);
      });
    });

    try {
      await listen(server, socketPath);
      const client = makeDockerApiClient({ host: `npipe:${socketPath}`, transport: { kind: "socket" } });
      if (client.stream === undefined) throw new Error("Expected npipe Docker API client to expose stream");
      const chunks = await Effect.runPromise(
        client.stream({ method: "GET", path: "/containers/lando-myapp--web/logs?stdout=true" }).pipe(
          Stream.runCollect,
          Effect.map((collected) => Array.from(collected)),
        ),
      );

      expect(chunks).toEqual([first, second]);
    } finally {
      await close(server);
      await rm(socketDir, { recursive: true, force: true });
    }
  });
});
