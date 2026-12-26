import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { type IncomingMessage, createServer, request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";

import {
  HostProxyAuthenticationError,
  HostProxyBackpressureError,
  HostProxyCommandNotAllowedError,
  HostProxyRecursionError,
  HostProxySocketStaleError,
  HostProxyTransportUnavailableError,
} from "@lando/sdk/errors";
import { AbsolutePath, type CommandResultEnvelope } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { Cause, Context, Effect, Exit, Layer, Option, Stream } from "effect";
import { resolveCompiledBinaryVersion } from "../../../../scripts/compiled-binary-version.ts";
import type { HostProxyRunLandoExecutor } from "../../../src/subsystems/host-proxy/dispatch.ts";
import {
  createHostProxyRunLandoSession,
  hostProxyRunLandoStateDir,
  scopedHostProxyRunLandoSession,
  sendHostProxyRunLando,
} from "../../../src/subsystems/host-proxy/transport.ts";
import { makeHostProxyRunLandoHandler } from "../../../src/subsystems/host-proxy/transport-handler.ts";
import type { HostProxyInFlightRequest } from "../../../src/subsystems/host-proxy/transport-handler-options.ts";
import {
  closeListeningServer,
  listenHostProxyServer,
} from "../../../src/subsystems/host-proxy/transport-listener.ts";
import { bodyText } from "../../../src/subsystems/host-proxy/transport-request.ts";
import { requestPathname } from "../../../src/subsystems/host-proxy/transport-response.ts";
import type { HostProxyCallDiagnostic } from "../../../src/subsystems/host-proxy/transport-session.ts";
import { sessionPaths } from "../../../src/subsystems/host-proxy/transport-session.ts";
import { HOST_PROXY_WORKER_PROTOCOL_VERSION } from "../../../src/subsystems/host-proxy/worker-records.ts";

const tempDirs: string[] = [];
const repoRoot = resolve(import.meta.dirname, "../../../..");

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const tempRoot = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-host-proxy-"));
  tempDirs.push(dir);
  // On POSIX, the win32 path cases create `<root>\\run\\...` beside the root, so nest the root.
  const root = join(dir, "r");
  await mkdir(root);
  return root;
};

const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make("/srv/apps/demo") };
const mount = { containerRoot: "/app", hostRoot: "/srv/apps/demo" };

test("a gateway selects TCP without changing host run-directory or shim coordinates", () => {
  const options = {
    app,
    mountInfo: mount,
    allowlist: [],
    callerService: "web",
    executor: () => Effect.die("unused"),
    paths: { userDataRoot: "/host/data", platform: "linux" },
  };
  const unix = sessionPaths(options);
  const tcp = sessionPaths({ ...options, hostGatewayName: "host.containers.internal" });
  expect(unix.transport).toBe("unix-socket");
  expect(tcp.transport).toBe("tcp-host-gateway");
  expect(tcp.stateDir).toBe(unix.stateDir);
  expect(tcp.shimPath).toBe(join(unix.stateDir, "lando"));
  expect(tcp.socketPath).toBeUndefined();
});

const envelope: CommandResultEnvelope = {
  apiVersion: "v4",
  command: "app:open",
  ok: true,
  result: { app: "demo", targets: [], launch: "printed" },
  warnings: [],
  deprecations: [],
};

const redactionLayer = Layer.succeed(
  RedactionService,
  RedactionService.of({
    ...makeRedactionService(),
  }),
);

type CapturedEvent = {
  readonly _tag: string;
  readonly outcome?: string;
  readonly failureDetail?: string;
  readonly callerService?: string;
};

const eventLayerFor = (events: CapturedEvent[] = []) =>
  Layer.succeed(
    EventService,
    EventService.of({
      publish: (event: CapturedEvent) =>
        Effect.sync(() => {
          events.push(event);
        }),
      subscribe: () => Stream.die("unused"),
      subscribeQueue: Effect.die("unused"),
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.die("unused"),
      query: () => Effect.die("unused"),
      waitFor: () => Effect.die("unused"),
    }),
  );

const runWithEvents = <Value, Error>(
  program: Effect.Effect<Value, Error, EventService | RedactionService>,
  events: CapturedEvent[],
) => Effect.runPromise(program.pipe(Effect.provide(Layer.mergeAll(redactionLayer, eventLayerFor(events)))));

const runExitWithEvents = <Value, Error>(
  program: Effect.Effect<Value, Error, EventService | RedactionService>,
  events: CapturedEvent[],
) =>
  Effect.runPromiseExit(program.pipe(Effect.provide(Layer.mergeAll(redactionLayer, eventLayerFor(events)))));

const unusedEventLayer = Layer.succeed(
  EventService,
  EventService.of({
    publish: () => Effect.void,
    subscribe: () => Stream.die("unused"),
    subscribeQueue: Effect.die("unused"),
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.die("unused"),
    query: () => Effect.die("unused"),
    waitFor: () => Effect.die("unused"),
  }),
);

const run = <Value, Error>(program: Effect.Effect<Value, Error, EventService | RedactionService>) =>
  Effect.runPromise(program.pipe(Effect.provide(Layer.mergeAll(redactionLayer, unusedEventLayer))));

const runExit = <Value, Error>(program: Effect.Effect<Value, Error, EventService | RedactionService>) =>
  Effect.runPromiseExit(program.pipe(Effect.provide(Layer.mergeAll(redactionLayer, unusedEventLayer))));

const sessionFor = async (
  executor: HostProxyRunLandoExecutor,
  overrides: {
    readonly concurrency?: number;
    readonly bodyReadTimeoutMs?: number;
    readonly shimArtifactPath?: string;
    readonly configDigest?: string;
    readonly configure?: (body: unknown) => Promise<void>;
    readonly diagnostic?: (entry: HostProxyCallDiagnostic) => void;
    readonly bridgeState?: () => "none" | "alive" | "dead";
  } = {},
) => {
  const shimArtifactPath = overrides.shimArtifactPath ?? (await fakeExecutable());
  return run(
    createHostProxyRunLandoSession({
      app,
      mountInfo: mount,
      allowlist: ["app:open"],
      callerService: "web",
      executor,
      paths: { userCacheRoot: await tempRoot(), userDataRoot: await tempRoot() },
      ...(overrides.concurrency === undefined ? {} : { concurrency: overrides.concurrency }),
      ...(overrides.bodyReadTimeoutMs === undefined
        ? {}
        : { bodyReadTimeoutMs: overrides.bodyReadTimeoutMs }),
      shimArtifactPath,
      ...(overrides.configDigest === undefined ? {} : { configDigest: overrides.configDigest }),
      ...(overrides.configure === undefined ? {} : { configure: overrides.configure }),
      providerId: "lando",
      ...(overrides.diagnostic === undefined ? {} : { diagnostic: overrides.diagnostic }),
      ...(overrides.bridgeState === undefined ? {} : { bridgeState: overrides.bridgeState }),
    }),
  );
};

const startUnderDeepDataRoot = async (root: string) =>
  runExit(
    createHostProxyRunLandoSession({
      app,
      mountInfo: mount,
      allowlist: [],
      callerService: "web",
      executor: () => Effect.die("unused"),
      // Deep enough that the socket path does not fit in sockaddr_un.
      paths: { userCacheRoot: await tempRoot(), userDataRoot: join(root, "a".repeat(120)) },
      shimArtifactPath: await fakeExecutable(),
    }),
  );

test.skipIf(process.platform !== "linux")(
  "a socket path longer than sockaddr_un still serves on Linux",
  async () => {
    const exit = await startUnderDeepDataRoot(await tempRoot());
    if (!Exit.isSuccess(exit))
      throw new TypeError(`Expected the session to start: ${Cause.pretty(exit.cause)}`);
    const session = exit.value;
    try {
      expect(Buffer.byteLength(session.socketPath ?? "")).toBeGreaterThan(107);
      expect((await stat(session.socketPath ?? "")).isSocket()).toBe(true);
    } finally {
      await session.close();
    }
  },
);

test.skipIf(process.platform === "linux" || process.platform === "win32")(
  "a socket path over the Unix limit fails with its remediation before the session writes anything",
  async () => {
    const root = await tempRoot();
    const exit = await startUnderDeepDataRoot(root);
    // Then it fails with the tagged, actionable reason and creates no run directory, credentials, or shim.
    if (!Exit.isFailure(exit)) throw new TypeError("Expected the session to fail");
    const failure = Cause.squash(exit.cause);
    expect(failure).toBeInstanceOf(HostProxyTransportUnavailableError);
    expect(failure).toMatchObject({ remediation: expect.stringContaining("shorter app name") });
    expect(await readdir(root)).toEqual([]);
  },
);

const fakeExecutable = async (): Promise<string> => {
  const path = join(await tempRoot(), "lando-shim");
  await writeFile(path, "#!/usr/bin/env sh\nexit 0\n");
  await chmod(path, 0o755);
  return path;
};

/** The compiled binary embeds a helper per arch; these tests never run it in a container. */
const stubContainerHelperDir = async (): Promise<string> => {
  const root = await tempRoot();
  for (const arch of ["x64", "arm64"]) {
    await mkdir(join(root, `linux-${arch}`), { recursive: true });
    await writeFile(join(root, `linux-${arch}`, "lando-container-helper"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
  }
  // Compile refuses helpers that arrive without their Go license notices.
  await mkdir(join(root, "licenses/go"), { recursive: true });
  await writeFile(join(root, "licenses/go/LICENSE"), "fixture Go license\n");
  await writeFile(join(root, "licenses/go/files.json"), '["licenses/go/LICENSE"]\n');
  return root;
};

const compiledReleaseBinary = async (): Promise<string> => {
  const output = join(await tempRoot(), "lando");
  const helperDir = await stubContainerHelperDir();
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      "run",
      "scripts/build-compiled-binary.ts",
      "--target",
      "linux-x64",
      "--outfile",
      output,
    ],
    env: { ...process.env, LANDO_CONTAINER_HELPER_DIR: helperDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exitCode !== 0) throw new Error(stderr);
  return output;
};

const expectMissingPath = async (path: string): Promise<void> => {
  try {
    await stat(path);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
    throw cause;
  }
  throw new Error(`Expected ${path} to be removed.`);
};

/** A closed session leaves only what containers bind: the shim, and their directory with its generation. */
const expectOnlyContainerBinds = async (shimPath: string): Promise<void> => {
  const stateDir = dirname(shimPath);
  expect((await stat(shimPath)).isFile()).toBe(true);
  expect((await readdir(stateDir)).sort()).toEqual(["container", basename(shimPath)]);
  expect(await readdir(join(stateDir, "container"))).toEqual([".generation"]);
};

const waitForMissingPath = async (path: string): Promise<void> => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await expectMissingPath(path);
      return;
    } catch (cause) {
      if (attempt === 19) throw cause;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
};

/** Every way a request body can end, and what the caller and the call diagnostic see. */
const BODY_ENDINGS: ReadonlyArray<{
  readonly name: string;
  readonly send: (
    socket: ReturnType<typeof createConnection>,
    headers: Readonly<Record<string, string>>,
  ) => void;
  readonly outcome: "success" | "cancelled" | "invalid";
  /** Undefined when the client is gone before a response. */
  readonly status?: number;
  readonly bodyReadTimeoutMs?: number;
}> = [
  {
    name: "a complete body runs the call",
    send: (socket, headers) => {
      const payload = JSON.stringify({ _tag: "runLando", argv: ["open"], cwd: "/app", tty: false });
      socket.write(
        requestHead({ ...headers, connection: "close", "content-length": `${payload.length}` }) + payload,
      );
    },
    outcome: "success",
    status: 200,
  },
  {
    name: "a hangup inside a sized body is cancelled",
    send: (socket, headers) => {
      socket.write(`${requestHead({ ...headers, "content-length": "100" })}{`);
      setTimeout(() => socket.destroy(), 30);
    },
    outcome: "cancelled",
  },
  {
    name: "a hangup between chunks is cancelled",
    send: (socket, headers) => {
      socket.write(`${requestHead({ ...headers, "transfer-encoding": "chunked" })}1\r\n{\r\n`);
      setTimeout(() => socket.destroy(), 30);
    },
    outcome: "cancelled",
  },
  {
    name: "a body that never completes times out with a 400 and a closed connection",
    send: (socket, headers) => {
      socket.write(`${requestHead({ ...headers, "content-length": "100" })}{`);
    },
    outcome: "invalid",
    status: 400,
    bodyReadTimeoutMs: 200,
  },
  {
    name: "an oversized body is invalid",
    send: (socket, headers) => {
      socket.write(requestHead({ ...headers, "content-length": "999999999" }));
      socket.write("x".repeat(1024 * 1024 + 1));
    },
    outcome: "invalid",
    status: 400,
  },
  {
    name: "malformed chunked framing is invalid",
    send: (socket, headers) => {
      socket.write(`${requestHead({ ...headers, "transfer-encoding": "chunked" })}1\r\n{\r\n`);
      setTimeout(() => socket.write("ZZ\r\n"), 30);
    },
    outcome: "invalid",
    status: 400,
  },
];

const requestHead = (headers: Readonly<Record<string, string>>): string =>
  [
    "POST /runLando HTTP/1.1",
    "Host: localhost",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    "",
    "",
  ].join("\r\n");

describe("host-proxy runLando physical transport", () => {
  test("invalid call routes produce one bounded diagnostic without execution", async () => {
    const diagnostics: HostProxyCallDiagnostic[] = [];
    const session = await sessionFor(() => Effect.die("must not execute"), {
      diagnostic: (entry) => {
        diagnostics.push(entry);
      },
    });
    try {
      const response = await controlHttpExchange(socketPathOf(session), "GET", "/runLando", {});
      expect(response.statusCode).toBe(405);
      expect(diagnostics).toEqual([expect.objectContaining({ operation: "runLando", outcome: "invalid" })]);
      expect(Object.keys(diagnostics[0] ?? {}).sort()).toEqual([
        "callId",
        "durationMs",
        "operation",
        "outcome",
      ]);
    } finally {
      await session.close();
    }
  });
  test("treats malformed request URLs as an empty route pathname", () => {
    expect(requestPathname({ url: "http://[" } as IncomingMessage)).toBe("");
  });

  test("happy authenticated physical round trip preserves envelope and remapped cwd", async () => {
    let capturedCwd = "";
    const session = await sessionFor((input) => {
      capturedCwd = input.cwd;
      return Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 });
    });

    const result = await run(
      sendHostProxyRunLando(session, { argv: ["open", "--print"], cwd: "/app/web", tty: false }),
    );

    expect(result).toEqual({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 });
    expect(capturedCwd).toBe("/srv/apps/demo/web");
    await session.close();
  });

  test("serves authenticated identify and rejects unknown control-plane routes", async () => {
    const session = await sessionFor(() =>
      Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
    );

    const identify = await controlHttpExchange(socketPathOf(session), "GET", "/_lando/host-proxy/identify", {
      "x-lando-host-proxy-control": session.controlToken,
    });
    const denied = await controlHttpExchange(socketPathOf(session), "GET", "/_lando/host-proxy/identify", {
      "x-lando-host-proxy-control": "wrong",
    });
    const missingRoute = await controlHttpExchange(
      socketPathOf(session),
      "GET",
      "/_lando/host-proxy/missing",
      {
        "x-lando-host-proxy-control": session.controlToken,
      },
    );
    const wrongMethod = await controlHttpExchange(socketPathOf(session), "GET", "/runLando", {
      "x-lando-host-proxy-control": session.controlToken,
    });

    expect(identify.statusCode).toBe(200);
    expect(JSON.parse(identify.body)).toMatchObject({
      appId: "demo",
      sessionId: session.sessionId,
      transport: "unix-socket",
      protocolVersion: 4,
      configDigest: "",
      appRoot: app.root,
      providerId: "lando",
      bridge: "none",
    });
    expect(denied.statusCode).toBe(401);
    expect(missingRoute.statusCode).toBe(404);
    expect(wrongMethod.statusCode).toBe(405);
    await session.close();
  });

  test.each(["none", "alive", "dead"] as const)(
    "identify reports bridge state %s from the session callback",
    async (bridge) => {
      // Given: a session whose control plane reads a mutable bridge liveness ref.
      const bridgeState = { current: bridge };
      const session = await sessionFor(
        () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        { bridgeState: () => bridgeState.current },
      );
      try {
        // When: identify is polled while the ref stays put, then flips to dead.
        const first = await controlHttpExchange(socketPathOf(session), "GET", "/_lando/host-proxy/identify", {
          "x-lando-host-proxy-control": session.controlToken,
        });
        expect(first.statusCode).toBe(200);
        expect(JSON.parse(first.body)).toMatchObject({ bridge });
        bridgeState.current = "dead";
        const second = await controlHttpExchange(
          socketPathOf(session),
          "GET",
          "/_lando/host-proxy/identify",
          { "x-lando-host-proxy-control": session.controlToken },
        );
        // Then: later identifies observe the updated liveness without restarting the session.
        expect(JSON.parse(second.body)).toMatchObject({ bridge: "dead" });
      } finally {
        await session.close();
      }
    },
  );

  test.each(["token", "session", "app"] as const)(
    "identify rejects a wrong session %s even with the control credential",
    async (field) => {
      const session = await sessionFor(
        () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        {
          configDigest: "worker-config",
        },
      );
      try {
        const headers = {
          "x-lando-host-proxy-control": session.controlToken,
          authorization: `Bearer ${field === "token" ? "wrong" : session.token}`,
          "x-lando-host-proxy-session": field === "session" ? "wrong" : session.sessionId,
          "x-lando-host-proxy-app": field === "app" ? "wrong" : session.appId,
        };
        const denied = await controlHttpExchange(
          socketPathOf(session),
          "GET",
          "/_lando/host-proxy/identify",
          headers,
        );
        expect(denied.statusCode).toBe(401);
        const accepted = await controlHttpExchange(
          socketPathOf(session),
          "GET",
          "/_lando/host-proxy/identify",
          {
            ...headers,
            authorization: `Bearer ${session.token}`,
            "x-lando-host-proxy-session": session.sessionId,
            "x-lando-host-proxy-app": session.appId,
          },
        );
        expect(accepted.statusCode).toBe(200);
        expect(JSON.parse(accepted.body)).toMatchObject({
          configDigest: "worker-config",
          protocolVersion: 4,
          sessionId: session.sessionId,
        });
        expect(accepted.body).not.toContain(session.token);
        expect(denied.body).not.toContain(session.controlToken);
      } finally {
        await session.close();
      }
    },
  );

  test("configure requires every credential and changes state only for valid bounded JSON", async () => {
    let current: unknown = "initial";
    const configure = async (body: unknown) => {
      current = body;
    };
    const session = await sessionFor(
      () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
      { configure },
    );
    // The stalled-body check needs a short read timeout. It gets its own session so the 16 MiB body
    // below is rejected for its size instead of racing that timeout while it is still being written.
    const stalledSession = await sessionFor(
      () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
      {
        configure,
        bodyReadTimeoutMs: 200,
      },
    );
    const credentials = (target: typeof session) => ({
      "x-lando-host-proxy-control": target.controlToken,
      authorization: `Bearer ${target.token}`,
      "x-lando-host-proxy-session": target.sessionId,
      "x-lando-host-proxy-app": target.appId,
    });
    const headers = credentials(session);
    try {
      for (const key of Object.keys(headers)) {
        const denied = await controlHttpExchange(
          socketPathOf(session),
          "POST",
          "/_lando/host-proxy/configure",
          { ...headers, [key]: "wrong" },
          "{}",
        );
        expect(denied.statusCode).toBe(401);
        expect(current).toBe("initial");
      }
      const missing = await controlHttpExchange(
        socketPathOf(session),
        "POST",
        "/_lando/host-proxy/configure",
        { "x-lando-host-proxy-control": session.controlToken },
        "{}",
      );
      expect(missing.statusCode).toBe(401);
      for (const body of ["{broken", JSON.stringify("x".repeat(16 * 1024 * 1024))]) {
        const invalid = await controlHttpExchange(
          socketPathOf(session),
          "POST",
          "/_lando/host-proxy/configure",
          headers,
          body,
        );
        expect(invalid.statusCode).toBe(400);
        expect(current).toBe("initial");
      }
      const stalled = await new Promise<number | undefined>((resolve, reject) => {
        const request = httpRequest(
          {
            socketPath: socketPathOf(stalledSession),
            method: "POST",
            path: "/_lando/host-proxy/configure",
            headers: { ...credentials(stalledSession), "content-length": "100" },
          },
          (response) => {
            response.resume();
            response.on("end", () => {
              request.destroy();
              resolve(response.statusCode);
            });
          },
        );
        request.on("error", reject);
        request.write("{");
      });
      expect(stalled).toBe(400);
      expect(current).toBe("initial");
      const configured = await controlHttpExchange(
        socketPathOf(session),
        "POST",
        "/_lando/host-proxy/configure",
        headers,
        '{"routes":[]}',
      );
      expect(configured.statusCode).toBe(200);
      expect(current).toEqual({ routes: [] });
    } finally {
      await session.close();
      await stalledSession.close();
    }
  });

  test("shutdown control endpoint accepts then closes the session", async () => {
    const session = await sessionFor(() =>
      Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
    );

    const shutdown = await controlHttpExchange(socketPathOf(session), "POST", "/_lando/host-proxy/shutdown", {
      "x-lando-host-proxy-control": session.controlToken,
    });
    await waitForMissingPath(join(dirname(session.shimPath), "container", "credentials"));
    await expectOnlyContainerBinds(session.shimPath);

    expect(shutdown.statusCode).toBe(202);
  });

  test("tcp host-gateway sessions use the URL client path and close their listener state", async () => {
    let capturedCwd = "";
    const cacheRoot = await tempRoot();
    const dataRoot = await tempRoot();
    const session = await run(
      createHostProxyRunLandoSession({
        app,
        mountInfo: mount,
        allowlist: ["app:open"],
        callerService: "web",
        executor: (input) => {
          capturedCwd = input.cwd;
          return Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 });
        },
        paths: { platform: "win32", userCacheRoot: cacheRoot, userDataRoot: dataRoot },
        hostGatewayName: "host.containers.internal",
        shimArtifactPath: await fakeExecutable(),
      }),
    );

    expect(session.transport).toBe("tcp-host-gateway");
    expect(session.socketPath).toBeUndefined();
    expect(session.url).toStartWith("http://127.0.0.1:");
    expect(session.url).not.toContain("0.0.0.0");
    expect(session.containerUrl).toStartWith("http://host.containers.internal:");
    expect(
      await run(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app/web", tty: false })),
    ).toEqual({
      stdout: JSON.stringify(envelope),
      stderr: "",
      exitCode: 0,
    });
    expect(capturedCwd).toBe("/srv/apps/demo/web");

    await session.close();
    await expectOnlyContainerBinds(session.shimPath);
  });

  test("rejects missing, stale, and cross-app tokens with tagged failures", async () => {
    const session = await sessionFor(() =>
      Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
    );

    const missing = await runExit(
      sendHostProxyRunLando({ ...session, token: "" }, { argv: ["open"], cwd: "/app", tty: false }),
    );
    const stale = await runExit(
      sendHostProxyRunLando({ ...session, token: "stale" }, { argv: ["open"], cwd: "/app", tty: false }),
    );
    const crossApp = await runExit(
      sendHostProxyRunLando({ ...session, appId: "other" }, { argv: ["open"], cwd: "/app", tty: false }),
    );

    expect(Exit.isFailure(missing)).toBe(true);
    expect(Exit.isFailure(stale)).toBe(true);
    expect(Exit.isFailure(crossApp)).toBe(true);
    if (Exit.isFailure(missing)) {
      const error = Option.getOrThrow(Cause.findErrorOption(missing.cause));
      expect(error).toBeInstanceOf(HostProxyAuthenticationError);
      if (error instanceof HostProxyAuthenticationError) expect(error.reason).toBe("missing");
    }
    if (Exit.isFailure(stale)) {
      const error = Option.getOrThrow(Cause.findErrorOption(stale.cause));
      expect(error).toBeInstanceOf(HostProxyAuthenticationError);
      if (error instanceof HostProxyAuthenticationError) expect(error.reason).toBe("stale");
    }
    if (Exit.isFailure(crossApp)) {
      const error = Option.getOrThrow(Cause.findErrorOption(crossApp.cause));
      expect(error).toBeInstanceOf(HostProxyAuthenticationError);
      if (error instanceof HostProxyAuthenticationError) expect(error.reason).toBe("cross-app");
    }
    await session.close();
  });

  test("records authentication rejections without execution hooks", async () => {
    const events: CapturedEvent[] = [];
    const session = await runWithEvents(
      createHostProxyRunLandoSession({
        app,
        mountInfo: mount,
        allowlist: ["app:open"],
        callerService: "web",
        executor: () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        paths: { userCacheRoot: await tempRoot(), userDataRoot: await tempRoot() },
        shimArtifactPath: await fakeExecutable(),
      }),
      events,
    );

    await rawHttpExchange(
      socketPathOf(session),
      JSON.stringify({ _tag: "runLando", argv: ["open"], cwd: "/app", tty: false }),
      { ...authHeaders(session), authorization: "Bearer wrong", "x-lando-host-proxy-caller": "spoofed" },
    );

    expect(events).toEqual([]);
    await session.close();
  });

  test("rejects recursion and immediate saturation", async () => {
    let release: (() => void) | undefined;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = await sessionFor(
      () =>
        Effect.promise(() => blocker).pipe(
          Effect.as({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        ),
      {
        concurrency: 1,
      },
    );

    const recursion = await runExit(
      sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }, { depth: 3 }),
    );
    const first = run(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));
    const saturated = await runExit(
      sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }),
    );

    expect(Exit.isFailure(recursion)).toBe(true);
    if (Exit.isFailure(recursion)) {
      expect(Option.getOrThrow(Cause.findErrorOption(recursion.cause))).toBeInstanceOf(
        HostProxyRecursionError,
      );
    }
    expect(Exit.isFailure(saturated)).toBe(true);
    if (Exit.isFailure(saturated)) {
      expect(Option.getOrThrow(Cause.findErrorOption(saturated.cause))).toBeInstanceOf(
        HostProxyBackpressureError,
      );
    }
    release?.();
    await first;
    await session.close();
  });

  test("a call refused before it starts leaves nothing in flight", async () => {
    const slots = { count: 0 };
    const inFlight = new Set<HostProxyInFlightRequest>();
    const session = { appId: "demo", sessionId: "session", token: "token", controlToken: "control" };
    const server = createServer(
      makeHostProxyRunLandoHandler({
        app,
        mountInfo: mount,
        allowlist: ["app:open"],
        callerService: "web",
        executor: () => Effect.die("unused"),
        maxDepth: 3,
        concurrency: 1,
        bodyReadTimeoutMs: 5_000,
        slots,
        inFlight,
        session,
        control: {
          token: session.controlToken,
          transport: "unix-socket",
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          configDigest: "",
          pid: process.pid,
          bridgeState: () => "none",
          shutdown: async () => {},
        },
        runtimeContext: Context.make(RedactionService, RedactionService.of(makeRedactionService())),
      }),
    );
    const socketPath = join(await tempRoot(), "refused.sock");
    await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
    try {
      const refused = await rawHttpExchange(socketPath, "{}", {
        ...authHeaders(session),
        "x-lando-host-proxy-depth": "3",
      });
      expect(refused.body).toContain("HostProxyRecursionError");
      expect({ slots: slots.count, inFlight: inFlight.size }).toEqual({ slots: 0, inFlight: 0 });
    } finally {
      await closeListeningServer(server);
    }
  });

  test("decodes command-not-allowed as HostProxyCommandNotAllowedError", async () => {
    const session = await run(
      createHostProxyRunLandoSession({
        app,
        mountInfo: mount,
        allowlist: [],
        callerService: "web",
        executor: () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        paths: { userCacheRoot: await tempRoot(), userDataRoot: await tempRoot() },
        shimArtifactPath: await fakeExecutable(),
      }),
    );

    const exit = await runExit(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
        HostProxyCommandNotAllowedError,
      );
    }
    await session.close();
  });

  test("serves authenticated requests over a scoped Windows TCP bridge endpoint", async () => {
    const session = await run(
      createHostProxyRunLandoSession({
        app,
        mountInfo: mount,
        allowlist: ["app:open"],
        callerService: "web",
        executor: () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        paths: { userCacheRoot: await tempRoot(), userDataRoot: await tempRoot(), platform: "win32" },
        hostGatewayName: "host.containers.internal",
        shimArtifactPath: await fakeExecutable(),
      }),
    );

    const result = await run(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));

    expect(session.socketPath).toBeUndefined();
    expect(session.url).toStartWith("http://127.0.0.1:");
    expect(session.containerUrl).toStartWith("http://host.containers.internal:");
    expect(result).toEqual({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 });
    await session.close();
  });

  test("fails closed when a stale socket path already exists", async () => {
    const paths = { userCacheRoot: await tempRoot(), userDataRoot: await tempRoot() };
    const stateDir = hostProxyRunLandoStateDir(app, paths);
    await mkdir(join(stateDir, "container"), { recursive: true, mode: 0o700 });
    await chmod(join(stateDir, "container"), 0o711);
    await writeFile(join(stateDir, "container", "sock"), "stale");

    const exit = await runExit(
      createHostProxyRunLandoSession({
        app,
        mountInfo: mount,
        allowlist: ["app:open"],
        callerService: "web",
        executor: () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        paths,
        shimArtifactPath: await fakeExecutable(),
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(HostProxySocketStaleError);
    }
  });

  test("rejects malformed and oversized socket input without crashing the session", async () => {
    const events: CapturedEvent[] = [];
    const session = await runWithEvents(
      createHostProxyRunLandoSession({
        app,
        mountInfo: mount,
        allowlist: ["app:open"],
        callerService: "web",
        executor: () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        paths: { userCacheRoot: await tempRoot(), userDataRoot: await tempRoot() },
        shimArtifactPath: await fakeExecutable(),
      }),
      events,
    );
    const socketMode = (await stat(socketPathOf(session))).mode & 0o777;
    expect(socketMode).toBe(0o666);
    const headers = authHeaders(session);
    const malformed = await rawSocketExchange(socketPathOf(session), "{not-json}\n", headers);
    const oversized = await rawSocketExchange(
      socketPathOf(session),
      `${"x".repeat(1024 * 1024 + 1)}\n`,
      headers,
    );

    expect(malformed).toContain("HostProxyTransportUnavailableError");
    expect(oversized).toContain("HostProxyTransportUnavailableError");
    expect(events).toEqual([]);

    const healthy = await run(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));
    expect(healthy.exitCode).toBe(0);
    await session.close();
  });

  test("rejects an oversized request once and ignores bytes written after the limit", async () => {
    const events: CapturedEvent[] = [];
    let executions = 0;
    const session = await runWithEvents(
      createHostProxyRunLandoSession({
        app,
        mountInfo: mount,
        allowlist: ["app:open"],
        callerService: "web",
        executor: () => {
          executions += 1;
          return Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 });
        },
        paths: { userCacheRoot: await tempRoot(), userDataRoot: await tempRoot() },
        shimArtifactPath: await fakeExecutable(),
      }),
      events,
    );

    const rejected = await oversizedWriteThenContinue(socketPathOf(session), authHeaders(session));

    expect(rejected.body).toContain("HostProxyTransportUnavailableError");
    expect(rejected.body).not.toContain("app:open");
    expect(rejected.responseCount).toBe(1);
    expect(rejected.connectionClosed).toBe(true);
    expect(rejected.raw.toLowerCase()).toContain("connection: close");
    expect(executions).toBe(0);
    expect(events).toEqual([]);
    const healthy = await run(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));
    expect(healthy.exitCode).toBe(0);
    expect(executions).toBe(1);
    await session.close();
  });

  test("does not oversubscribe a simultaneous burst beyond the configured concurrency", async () => {
    let running = 0;
    let maxRunning = 0;
    let accept: (() => void) | undefined;
    let release: (() => void) | undefined;
    const accepted = new Promise<void>((resolve) => {
      accept = resolve;
    });
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = await sessionFor(
      () =>
        Effect.sync(() => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          accept?.();
        }).pipe(
          Effect.andThen(Effect.promise(() => blocker)),
          Effect.ensuring(
            Effect.sync(() => {
              running -= 1;
            }),
          ),
          Effect.as({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        ),
      { concurrency: 1 },
    );

    const first = runExit(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));
    await accepted;
    const saturatedRequests = Array.from({ length: 7 }, () =>
      runExit(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false })),
    );
    const saturatedBurst = await Promise.allSettled(saturatedRequests);
    release?.();
    const burst = [
      await Promise.resolve(first).then((value) => ({ status: "fulfilled" as const, value })),
      ...saturatedBurst,
    ];

    const exits = burst.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const saturated = exits.filter(
      (exit) =>
        Exit.isFailure(exit) &&
        Option.getOrUndefined(Cause.findErrorOption(exit.cause)) instanceof HostProxyBackpressureError,
    );
    expect(maxRunning).toBe(1);
    expect(saturated.length).toBeGreaterThan(0);
    await session.close();
  });

  test("rejects unauthenticated malformed input before parsing the body", async () => {
    const session = await sessionFor(
      () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
      {
        shimArtifactPath: await fakeExecutable(),
      },
    );

    const rejected = await rawHttpExchange(socketPathOf(session), "{not-json}\n");

    expect(rejected.statusCode).toBe(401);
    expect(rejected.body).toContain("HostProxyAuthenticationError");
    expect(rejected.body).not.toContain("Invalid host-proxy request");
    expect(rejected.body).toContain("missing");
    await session.close();
  });

  test("counts an authenticated slow body against concurrency before parsing completes", async () => {
    const reaped = Promise.withResolvers<void>();
    const session = await sessionFor(
      () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
      {
        concurrency: 1,
        diagnostic: (entry) => {
          if (entry.outcome === "cancelled") reaped.resolve();
        },
        shimArtifactPath: await fakeExecutable(),
      },
    );
    const slow = await openSlowAuthenticatedRequest(socketPathOf(session), authHeaders(session));

    const saturated = await rawHttpExchange(
      socketPathOf(session),
      JSON.stringify({ _tag: "runLando", argv: ["open"], cwd: "/app", tty: false }),
      authHeaders(session),
    );

    expect(saturated.statusCode).toBe(429);
    expect(saturated.body).toContain("HostProxyBackpressureError");
    slow.destroy();
    await reaped.promise;
    const healthy = await run(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));
    expect(healthy.exitCode).toBe(0);
    await session.close();
  });

  test.each(BODY_ENDINGS)("$name", async ({ send, bodyReadTimeoutMs, outcome, status }) => {
    const diagnosed = Promise.withResolvers<string>();
    const session = await sessionFor(
      () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
      {
        concurrency: 1,
        diagnostic: (entry) => diagnosed.resolve(entry.outcome),
        shimArtifactPath: await fakeExecutable(),
        ...(bodyReadTimeoutMs === undefined ? {} : { bodyReadTimeoutMs }),
      },
    );
    try {
      const socket = createConnection({ path: socketPathOf(session) });
      const received = readUntilClose(socket);
      send(socket, authHeaders(session));

      expect(await diagnosed.promise).toBe(outcome);
      const raw = await received;
      if (status === undefined) expect(raw).toBe("");
      else {
        expect(raw).toStartWith(`HTTP/1.1 ${status} `);
        expect(raw.toLowerCase()).toContain("connection: close");
      }
      // The only slot is free again.
      const healthy = await run(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));
      expect(healthy.exitCode).toBe(0);
    } finally {
      await session.close();
    }
  });

  test.each(BODY_ENDINGS)(
    "leaves no listeners behind: $name",
    async ({ send, bodyReadTimeoutMs, outcome }) => {
      const settled = Promise.withResolvers<void>();
      const server = createServer(async (request, response) => {
        const listeners = () =>
          [request, request.socket].flatMap((emitter) =>
            ["data", "end", "error", "close", "aborted"].map((event) => emitter.listenerCount(event)),
          );
        const before = listeners();
        const body = await bodyText(request, bodyReadTimeoutMs ?? 5_000);
        try {
          expect(body.outcome).toBe(outcome === "success" ? "complete" : outcome);
          expect(listeners()).toEqual(before);
          settled.resolve();
        } catch (cause) {
          settled.reject(cause);
        }
        response.destroy();
      });
      const socketPath = join(await tempRoot(), "body.sock");
      await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
      try {
        const socket = createConnection({ path: socketPath });
        const received = readUntilClose(socket);
        send(socket, {});
        await settled.promise;
        await received;
      } finally {
        await closeListeningServer(server);
      }
    },
  );

  test("closing the session while a body is still arriving is cancelled", async () => {
    const outcomes: string[] = [];
    const session = await sessionFor(() => Effect.die("unused"), {
      concurrency: 1,
      diagnostic: (entry) => outcomes.push(entry.outcome),
    });
    const slow = await openSlowAuthenticatedRequest(socketPathOf(session), authHeaders(session));
    const closed = readUntilClose(slow);
    // A 429 proves the slow request holds the only slot.
    const saturated = await rawHttpExchange(socketPathOf(session), "{}", authHeaders(session));
    expect(saturated.statusCode).toBe(429);

    await session.close();
    await closed;

    expect(outcomes).toEqual(["HostProxyBackpressureError", "cancelled"]);
  });

  test("answers a client that stalls in its request headers and closes the connection", async () => {
    const session = await sessionFor(() => Effect.die("unused"), { bodyReadTimeoutMs: 100 });
    try {
      const socket = createConnection({ path: socketPathOf(session) });
      const received = readUntilClose(socket);
      socket.write("POST /runLando HTTP/1.1\r\nHost: localhost\r\n");

      const raw = await received;
      expect(raw).toStartWith("HTTP/1.1 408 ");
      expect(raw.toLowerCase()).toContain("connection: close");
    } finally {
      await session.close();
    }
  });

  test("reaps a dead in-flight socket by interrupting the fiber and freeing the slot", async () => {
    let running = 0;
    let maxRunning = 0;
    let interrupted = false;
    let calls = 0;
    let accepted: (() => void) | undefined;
    const acceptedRequest = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    const session = await sessionFor(
      () => {
        calls += 1;
        if (calls === 1) {
          return Effect.sync(() => {
            running += 1;
            maxRunning = Math.max(maxRunning, running);
            accepted?.();
          }).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                running -= 1;
                interrupted = true;
              }),
            ),
            Effect.as({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
          );
        }
        return Effect.sync(() => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              running -= 1;
            }),
          ),
          Effect.as({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        );
      },
      { concurrency: 1, shimArtifactPath: await fakeExecutable() },
    );

    const inflight = await openAuthenticatedRunLando(socketPathOf(session), authHeaders(session));
    await acceptedRequest;
    inflight.destroy();
    const healthy = await run(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));
    await waitUntil(() => interrupted, "expected the reaped dispatch fiber to be interrupted");

    expect(healthy.exitCode).toBe(0);
    expect(interrupted).toBe(true);
    expect(maxRunning).toBe(1);
    expect(running).toBe(0);
    await session.close();
  });

  test("close interrupts in-flight requests before unlinking artifacts", async () => {
    let accepted: (() => void) | undefined;
    let interrupted = false;
    const acceptedRequest = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    const session = await sessionFor(
      () =>
        Effect.sync(() => accepted?.()).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(
            Effect.sync(() => {
              interrupted = true;
            }),
          ),
          Effect.as({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        ),
      { shimArtifactPath: await fakeExecutable() },
    );

    const inFlight = runExit(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));
    await acceptedRequest;
    await session.close();
    const closed = await runExit(sendHostProxyRunLando(session, { argv: ["open"], cwd: "/app", tty: false }));

    expect(interrupted).toBe(true);
    await expectMissingPath(socketPathOf(session));
    expect(Exit.isFailure(closed)).toBe(true);
    const interruptedExit = await inFlight;
    expect(Exit.isFailure(interruptedExit)).toBe(true);
    if (Exit.isFailure(interruptedExit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(interruptedExit.cause));
      expect(error).toBeInstanceOf(HostProxyTransportUnavailableError);
      if (error instanceof HostProxyTransportUnavailableError)
        expect(error.socketPath).toBe(socketPathOf(session));
    }
  });

  test("removes the socket but not the shim on close, and both on failed setup", async () => {
    const session = await sessionFor(() =>
      Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
    );
    await stat(socketPathOf(session));
    await stat(session.shimPath);
    await session.close();

    await expectMissingPath(socketPathOf(session));
    expect((await stat(session.shimPath)).isFile()).toBe(true);

    const failedRoot = await tempRoot();
    const failedPaths = { userCacheRoot: await tempRoot(), userDataRoot: failedRoot };
    const failedStateDir = hostProxyRunLandoStateDir(app, failedPaths);
    await mkdir(failedStateDir, { recursive: true });
    await writeFile(join(failedStateDir, "host-proxy.sock"), "stale");
    const failed = await runExitWithEvents(
      createHostProxyRunLandoSession({
        app,
        mountInfo: mount,
        allowlist: ["app:open"],
        callerService: "web",
        executor: () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
        paths: failedPaths,
        shimArtifactPath: await fakeExecutable(),
      }),
      [],
    );
    expect(Exit.isFailure(failed)).toBe(true);
    await expectMissingPath(join(failedStateDir, "lando"));
  });

  test.skipIf(process.platform === "win32")("closes the listener when chmod fails after bind", async () => {
    const stateDir = join(await tempRoot(), "state");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const socketPath = join(stateDir, "container", "sock");
    const server = createServer();
    let chmodCalled = false;

    const failed = await runExit(
      listenHostProxyServer(
        server,
        {
          stateDir,
          containerDir: join(stateDir, "container"),
          socketPath,
          shimPath: join(stateDir, "lando"),
          platform: "linux",
          transport: "unix-socket",
        },
        {},
        async (path) => {
          chmodCalled = true;
          expect(path).toBe(socketPath);
          expect((await stat(path)).isSocket()).toBe(true);
          throw new Error("injected chmod failure");
        },
      ),
    );

    expect(chmodCalled).toBe(true);
    expect(Exit.isFailure(failed)).toBe(true);
    if (Exit.isFailure(failed))
      expect(Option.getOrThrow(Cause.findErrorOption(failed.cause))).toBeInstanceOf(
        HostProxyTransportUnavailableError,
      );
    expect(server.listening).toBe(false);
    await expectMissingPath(socketPath);
  });

  test("removes the socket but not the shim on Effect scope close", async () => {
    let socketPath = "";
    let shimPath = "";
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* scopedHostProxyRunLandoSession({
            app,
            mountInfo: mount,
            allowlist: ["app:open"],
            callerService: "web",
            executor: () => Effect.succeed({ stdout: JSON.stringify(envelope), stderr: "", exitCode: 0 }),
            paths: {
              userCacheRoot: yield* Effect.promise(() => tempRoot()),
              userDataRoot: yield* Effect.promise(() => tempRoot()),
            },
            shimArtifactPath: yield* Effect.promise(() => fakeExecutable()),
          });
          socketPath = socketPathOf(session);
          shimPath = session.shimPath;
          yield* Effect.promise(() => stat(socketPathOf(session)));
          yield* Effect.promise(() => stat(session.shimPath));
        }),
      ),
    );

    await expectMissingPath(socketPath);
    expect((await stat(shimPath)).isFile()).toBe(true);
  });

  test("release-shaped compiled host CLI ignores leaked host-proxy shim env", async () => {
    const artifactPath = await compiledReleaseBinary();

    const proc = Bun.spawn({
      cmd: [artifactPath, "--version"],
      env: {
        LANDO_HOST_PROXY_URL: "http://127.0.0.1:9",
        LANDO_HOST_PROXY_SOCKET: "/run/lando/leaked.sock",
        LANDO_HOST_PROXY_TOKEN: "leaked-token",
        LANDO_HOST_PROXY_SESSION: "leaked-session",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe(resolveCompiledBinaryVersion({ cwd: repoRoot }));
    expect(stderr).toBe("");
  }, 120_000);
});

const rawHttpExchange = (
  socketPath: string,
  payload: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ readonly statusCode: number | undefined; readonly body: string }> =>
  new Promise((resolveResponse, reject) => {
    let body = "";
    const req = httpRequest({ socketPath, method: "POST", path: "/runLando", headers }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolveResponse({ statusCode: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end(payload);
  });

const controlHttpExchange = (
  socketPath: string | undefined,
  method: "GET" | "POST",
  path: string,
  headers: Readonly<Record<string, string>> = {},
  payload?: string,
): Promise<{ readonly statusCode: number | undefined; readonly body: string }> =>
  new Promise((resolveResponse, reject) => {
    let body = "";
    const req = httpRequest({ socketPath, method, path, headers }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolveResponse({ statusCode: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end(payload);
  });

const rawSocketExchange = async (
  socketPath: string,
  payload: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<string> => (await rawHttpExchange(socketPath, payload, headers)).body;

const waitUntil = async (predicate: () => boolean, message: string): Promise<void> => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
};

const openAuthenticatedRunLando = (
  socketPath: string,
  headers: Readonly<Record<string, string>>,
): Promise<ReturnType<typeof createConnection>> =>
  new Promise((resolveSocket, reject) => {
    const payload = JSON.stringify({ _tag: "runLando", argv: ["open"], cwd: "/app", tty: false });
    const socket = createConnection({ path: socketPath });
    const headerLines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
    const request = [
      "POST /runLando HTTP/1.1",
      "Host: localhost",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(payload)}`,
      ...headerLines,
      "",
      payload,
    ].join("\r\n");
    socket.once("connect", () => {
      socket.write(request);
      resolveSocket(socket);
    });
    socket.once("error", reject);
  });

const openSlowAuthenticatedRequest = (
  socketPath: string,
  headers: Readonly<Record<string, string>>,
): Promise<ReturnType<typeof createConnection>> =>
  new Promise((resolveSocket, reject) => {
    const socket = createConnection({ path: socketPath });
    const headerLines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
    const requestHead = [
      "POST /runLando HTTP/1.1",
      "Host: localhost",
      "Content-Type: application/json",
      "Content-Length: 999999999",
      ...headerLines,
      "",
      "",
    ].join("\r\n");
    socket.once("connect", () => {
      socket.write(requestHead);
      resolveSocket(socket);
    });
    socket.once("error", reject);
  });

/** Everything the server sent, once the connection is closed. */
const readUntilClose = (socket: ReturnType<typeof createConnection>): Promise<string> =>
  new Promise((resolveClose, reject) => {
    let raw = "";
    const timeout = setTimeout(() => {
      reject(new Error("Timed out waiting for host-proxy socket close."));
      socket.destroy();
    }, 2000);
    // A socket without a reader stays paused and never reports the server's close.
    socket.on("data", (chunk) => {
      raw += chunk.toString();
    });
    socket.on("error", () => undefined);
    socket.once("close", () => {
      clearTimeout(timeout);
      resolveClose(raw);
    });
  });

const oversizedWriteThenContinue = (
  socketPath: string,
  headers: Readonly<Record<string, string>>,
): Promise<{
  readonly body: string;
  readonly raw: string;
  readonly responseCount: number;
  readonly connectionClosed: boolean;
}> =>
  new Promise((resolveResponse, reject) => {
    let raw = "";
    let settled = false;
    const resolveOnce = (): void => {
      if (settled) return;
      settled = true;
      resolveResponse({
        raw,
        body: raw.includes("\r\n\r\n") ? raw.slice(raw.indexOf("\r\n\r\n") + 4) : "",
        responseCount: raw.split("HTTP/1.1 ").length - 1,
        connectionClosed: socket.closed,
      });
    };
    // Half-open: the client writes once more after the server has answered and closed.
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    const headerLines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
    const payloadAfterLimit = JSON.stringify({ _tag: "runLando", argv: ["open"], cwd: "/app", tty: false });
    const requestHead = [
      "POST /runLando HTTP/1.1",
      "Host: localhost",
      "Content-Type: application/json",
      "Content-Length: 999999999",
      ...headerLines,
      "",
      "",
    ].join("\r\n");
    socket.setEncoding("utf8");
    socket.setTimeout(1500, () => {
      socket.destroy();
      resolveOnce();
    });
    socket.on("connect", () => {
      // One write: a separate one can fail with EPIPE first, and Bun then drops the unread response.
      socket.write(`${requestHead}${"x".repeat(1024 * 1024 + 1)}${payloadAfterLimit}`);
    });
    socket.on("data", (chunk) => {
      raw += chunk;
    });
    let ended = false;
    socket.on("end", () => {
      ended = true;
      socket.end("more-bytes-after-limit");
    });
    socket.on("error", (cause) => {
      if (!ended) reject(cause);
    });
    socket.on("close", resolveOnce);
  });

const socketPathOf = (session: { readonly socketPath?: string }): string => {
  if (session.socketPath === undefined) throw new Error("Expected a unix-socket host-proxy session.");
  return session.socketPath;
};

const authHeaders = (session: {
  readonly appId: string;
  readonly sessionId: string;
  readonly token: string;
}): Readonly<Record<string, string>> => ({
  authorization: `Bearer ${session.token}`,
  "x-lando-host-proxy-app": session.appId,
  "x-lando-host-proxy-session": session.sessionId,
  "x-lando-host-proxy-caller": "web",
  "x-lando-host-proxy-depth": "0",
});
