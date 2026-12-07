import { beforeEach, describe, expect, test } from "bun:test";
import { makeRedactionService } from "@lando/redaction/service";
import { ProviderUnavailableError, ServiceExecError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { CommandSpec, ExecTarget } from "@lando/sdk/services";
import { DateTime, Duration, Effect, Stream } from "effect";

import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { exec, execStream } from "../src/podman/exec-transport.ts";
import { ContainerTransportError } from "../src/transport.ts";
import { installNonCompensatingExecUmask } from "./support/exec-umask.ts";

const ctx = {
  providerId: "podman",
  remediation: "Run `lando setup` and retry.",
  env: {},
  get redactor() {
    return Effect.runSync(fixtureRedaction.forProfile("secrets"));
  },
} as const;

let fixtureRedaction = makeRedactionService();
beforeEach(() => {
  fixtureRedaction = makeRedactionService();
});
const providerId = ProviderId.make("lando");
const appId = AppId.make("exec-stdin-app");
const serviceName = ServiceName.make("web");
const containerName = "lando-exec-stdin-app--web";
const createPath = `/containers/${containerName}/exec` as const;
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-08-22T00:00:00Z"),
  source: "container-runtime/exec-stdin.test.ts",
  runtime: 4 as const,
};

const service: ServicePlan = {
  name: serviceName,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const plan: AppPlan = {
  id: appId,
  name: "Exec Stdin App",
  slug: "exec-stdin-app",
  root: AbsolutePath.make("/tmp/exec-stdin-app"),
  provider: providerId,
  services: { [serviceName]: service },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

const target = { app: appId, service: serviceName };

const makeFakeApi = () => {
  const calls: EngineHttpRequest[] = [];
  const api: EngineHttpApi = {
    request: (input) =>
      Effect.sync((): EngineHttpResponse => {
        calls.push(input);
        if (input.method === "POST" && input.path === createPath) {
          return { status: 201, body: JSON.stringify({ Id: "exec-1" }) };
        }
        if (input.method === "GET" && input.path === "/exec/exec-1/json") {
          return { status: 200, body: JSON.stringify({ ExitCode: 0 }) };
        }
        return { status: 500, body: `unexpected ${input.method} ${input.path}` };
      }),
    stream: (input) => {
      calls.push(input);
      return Stream.empty;
    },
  };
  installNonCompensatingExecUmask(api);
  return { api, calls };
};

const oneChunkStdin = async function* (): AsyncIterable<Uint8Array> {
  yield new Uint8Array([0x61]);
};

const runExec = (api: EngineHttpApi, command: CommandSpec, execTarget: ExecTarget = target) =>
  Effect.runPromise(exec(plan, execTarget, command, { api, ctx }));

const createBody = (calls: ReadonlyArray<EngineHttpRequest>) =>
  calls.find((call) => call.method === "POST" && call.path === createPath)?.body;

const attachFrame = (kind: 1 | 2, value: string): Uint8Array => {
  const payload = new TextEncoder().encode(value);
  const frame = new Uint8Array(8 + payload.length);
  frame[0] = kind;
  new DataView(frame.buffer).setUint32(4, payload.length);
  frame.set(payload, 8);
  return frame;
};

describe("podman exec user", () => {
  test.each(["www-data", "1000:1000"])("forwards %s to the exec create request", async (user) => {
    const fake = makeFakeApi();

    await runExec(fake.api, { command: ["id"] }, { ...target, user });

    expect(createBody(fake.calls)).toMatchObject({ User: user });
  });

  test("omits User when the target does not specify one", async () => {
    const fake = makeFakeApi();

    await runExec(fake.api, { command: ["id"] });

    expect(createBody(fake.calls)).not.toHaveProperty("User");
  });
});

describe("podman exec terminal validation", () => {
  test.each([1.5, -1, 256, "Infinity", null])("rejects malformed inspect exit %s", async (exitCode) => {
    const fake = makeFakeApi();
    const original = fake.api.request;
    const api: EngineHttpApi = {
      ...fake.api,
      request: (request) =>
        request.path === "/exec/exec-1/json"
          ? Effect.succeed({ status: 200, body: JSON.stringify({ Running: false, ExitCode: exitCode }) })
          : original === undefined
            ? Effect.succeed({ status: 500, body: "missing fixture request" })
            : original(request),
    };
    const failure = await Effect.runPromise(
      exec(plan, target, { command: ["id"], tty: true }, { api, ctx }).pipe(Effect.flip),
    );
    expect(failure).toBeInstanceOf(ServiceExecError);
    expect(failure.message).toContain("exit code");
  });
});

describe("podman exec start errors", () => {
  test("redacts runtime-registered values in a failed exec create response", async () => {
    // Given
    const canary = "opaque-exec-canary-1261";
    Effect.runSync(fixtureRedaction.registerValues([canary]));
    const api: EngineHttpApi = {
      request: () =>
        Effect.succeed({ status: 500, body: JSON.stringify({ message: `engine said ${canary}` }) }),
    };
    // When
    const failure = await Effect.runPromise(
      exec(plan, target, { command: ["id"] }, { api, ctx }).pipe(Effect.flip),
    );
    // Then
    if (!(failure instanceof ServiceExecError)) throw new TypeError("Expected ServiceExecError");
    expect(failure.details).toEqual({ status: 500, body: '{"message":"engine said [redacted]"}' });
    expect(failure.message).not.toContain(canary);
    expect(failure.service).toBe(serviceName);
    expect(failure.operation).toBe("exec");
    expect(failure.providerId).toBe(ctx.providerId);
  });

  const apiFailingStartWith = (error: ProviderUnavailableError): EngineHttpApi => ({
    request: (input) =>
      input.method === "POST" && input.path === createPath
        ? Effect.succeed({ status: 201, body: JSON.stringify({ Id: "exec-1" }) })
        : Effect.succeed({ status: 500, body: "unexpected request" }),
    stream: () => Stream.fail(error),
  });

  test("classifies an HTTP rejection for a requested user as an execution error", async () => {
    const transportError = new ProviderUnavailableError({
      providerId: "lando",
      operation: "engine.stream",
      message: "Container runtime stream request failed with HTTP 500.",
      details: { method: "POST", path: "/exec/exec-1/start", status: 500 },
      remediation: "Run lando doctor.",
    });

    const error = await Effect.runPromise(
      exec(
        plan,
        { ...target, user: "missing-user" },
        { command: ["id"] },
        {
          api: apiFailingStartWith(transportError),
          ctx,
        },
      ).pipe(Effect.flip),
    );

    expect(error).toBeInstanceOf(ServiceExecError);
    if (!(error instanceof ServiceExecError)) throw new Error("Expected ServiceExecError");
    expect(error.service).toBe(serviceName);
    expect(error.message).toContain("requested user");
    expect(error.details).toEqual({ status: 500, requestedUser: "missing-user" });
    expect(error.remediation).toContain("exists");
    expect(error.remediation).toContain("--user");
  });

  test("classifies an HTTP rejection without a user as an execution error", async () => {
    const transportError = new ProviderUnavailableError({
      providerId: "lando",
      operation: "engine.stream",
      message: "Container runtime stream request failed with HTTP 409.",
      details: { status: 409 },
      remediation: "Run lando doctor.",
    });

    const error = await Effect.runPromise(
      exec(plan, target, { command: ["id"] }, { api: apiFailingStartWith(transportError), ctx }).pipe(
        Effect.flip,
      ),
    );

    expect(error).toBeInstanceOf(ServiceExecError);
    if (!(error instanceof ServiceExecError)) throw new Error("Expected ServiceExecError");
    expect(error.details).toEqual({ status: 409 });
  });

  test("preserves a statusless transport availability error", async () => {
    const transportError = new ProviderUnavailableError({
      providerId: "lando",
      operation: "engine.stream",
      message: "Named pipe is unavailable.",
      remediation: "Run lando setup.",
    });

    const error = await Effect.runPromise(
      exec(
        plan,
        { ...target, user: "www-data" },
        { command: ["id"] },
        {
          api: apiFailingStartWith(transportError),
          ctx,
        },
      ).pipe(Effect.flip),
    );

    expect(error).toBe(transportError);
  });
});

describe("podman exec early stdin exit", () => {
  const diagnostic = "Error: read unixpacket @->/proc/self/fd/15/attach: read: connection reset by peer\n";
  const failure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "podman-api",
    message: "attach reset",
    cause: new ContainerTransportError({
      kind: "read",
      operation: "podman-api",
      message: "attach reset",
      systemCode: "ECONNRESET",
    }),
    remediation: "Install or start the `lando` provider and confirm it can perform `podman-api`.",
  });
  const makeResetApi = (options: {
    readonly head?: boolean;
    readonly inspect?: "finished" | "running" | "failed";
    readonly frames?: readonly Uint8Array[];
    readonly reset?: boolean;
    readonly error?: ProviderUnavailableError;
    readonly exitCode?: number;
  }): EngineHttpApi => ({
    request: (input) =>
      input.path === createPath
        ? Effect.succeed({ status: 201, body: JSON.stringify({ Id: "exec-1" }) })
        : options.inspect === "failed"
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: "lando",
                operation: "exec",
                message: "inspect failed",
                remediation: "Install or start the `lando` provider and confirm it can perform `exec`.",
              }),
            )
          : Effect.succeed({
              status: 200,
              body: JSON.stringify({
                Running: options.inspect === "running",
                ExitCode: options.exitCode ?? 1,
              }),
            }),
    stream: (input) =>
      Stream.suspend(() => {
        if (options.head !== false) input.onResponseHead?.();
        return Stream.fromIterable(
          options.frames ?? [attachFrame(1, "1\n"), attachFrame(2, diagnostic)],
        ).pipe(Stream.concat(options.reset === false ? Stream.empty : Stream.fail(options.error ?? failure)));
      }),
  });

  test.each(["ECONNRESET", "EPIPE"] as const)(
    "returns the command exit and drops the final diagnostic after %s",
    async (systemCode) => {
      // Given
      const error = new ProviderUnavailableError({
        providerId: "lando",
        operation: "podman-api",
        message: "attach closed",
        cause: new ContainerTransportError({
          kind: "read",
          operation: "podman-api",
          message: "attach closed",
          systemCode,
        }),
        remediation: "Install or start the `lando` provider and confirm it can perform `podman-api`.",
      });
      const api = makeResetApi({ error });
      // When
      const result = await runExec(api, { command: ["head"], stdinStream: oneChunkStdin() });
      // Then
      expect(result).toEqual({ stdout: "1\n", stderr: "", exitCode: 1 });
    },
  );

  test.each([0, 1])("returns exit %s after a trailing write/broken-pipe diagnostic", async (exitCode) => {
    // Given
    const api = makeResetApi({
      exitCode,
      frames: [attachFrame(2, "Error: write unixpacket @->/proc/self/fd/15/attach: write: broken pipe\n")],
    });
    // When
    const result = await runExec(api, { command: ["head"], stdinStream: oneChunkStdin() });
    // Then
    expect(result).toEqual({ stdout: "", stderr: "", exitCode });
  });

  test.each([{ inspect: "running" as const }, { inspect: "failed" as const }, { head: false }])(
    "preserves the original error and diagnostic when completion is unproven: %j",
    async (options) => {
      // Given
      const output: string[] = [];
      const attached = execStream(
        plan,
        target,
        { command: ["head"], stdinStream: oneChunkStdin() },
        { api: makeResetApi(options), ctx },
      );
      // When
      const error = await Effect.runPromise(
        Stream.runForEach(attached, (chunk) =>
          Effect.sync(() => {
            if ("kind" in chunk) output.push(new TextDecoder().decode(chunk.chunk));
          }),
        ).pipe(Effect.scoped, Effect.flip),
      );
      // Then
      expect(error).toBe(failure);
      expect(output).toEqual(["1\n", diagnostic]);
    },
  );

  test("preserves resets without attached stdin", async () => {
    // Given
    const api = makeResetApi({});
    // When
    const error = await Effect.runPromise(
      exec(plan, target, { command: ["head"] }, { api, ctx }).pipe(Effect.flip),
    );
    // Then
    expect(error).toBe(failure);
  });

  test.each([
    {
      frames: [attachFrame(2, "mysql: SQL syntax error\n")],
      stderr: "mysql: SQL syntax error\n",
      stdout: "",
    },
    { frames: [attachFrame(2, diagnostic), attachFrame(1, "later")], stderr: diagnostic, stdout: "later" },
    { frames: [attachFrame(2, `${diagnostic}\n`)], stderr: `${diagnostic}\n`, stdout: "" },
    { frames: [attachFrame(2, diagnostic)], stderr: diagnostic, stdout: "", reset: false },
  ])(
    "preserves stderr outside the proven trailing diagnostic case: %j",
    async ({ frames, stderr, stdout, ...options }) => {
      // Given
      const api = makeResetApi({ frames, ...options });
      // When
      const result = await runExec(api, { command: ["head"], stdinStream: oneChunkStdin() });
      // Then
      expect(result).toEqual({ stdout, stderr, exitCode: 1 });
    },
  );
});

describe("podman exec AttachStdin", () => {
  test("sets AttachStdin true when only stdinStream is provided", async () => {
    // Given
    const fake = makeFakeApi();

    // When
    await runExec(fake.api, { command: ["cat"], stdinStream: oneChunkStdin() });

    // Then
    expect(createBody(fake.calls)).toMatchObject({ AttachStdin: true });
  });

  test("sets AttachStdin true when stdin is inherit", async () => {
    // Given
    const fake = makeFakeApi();

    // When
    await runExec(fake.api, { command: ["cat"], stdin: "inherit" });

    // Then
    expect(createBody(fake.calls)).toMatchObject({ AttachStdin: true });
  });

  test("sets AttachStdin false when command has no stdin source", async () => {
    // Given
    const fake = makeFakeApi();

    // When
    await runExec(fake.api, { command: ["true"] });

    // Then
    expect(createBody(fake.calls)).toMatchObject({ AttachStdin: false });
  });
});

describe("podman exec error context", () => {
  test("tags a missing-api failure with the caller provider id and remediation", async () => {
    // Given a caller context for the podman provider and no engine API client
    // When
    const error = await Effect.runPromise(
      exec(plan, target, { command: ["true"] }, { ctx }).pipe(Effect.flip),
    );

    // Then
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", providerId: "podman" });
    expect(error.message).toContain("provider-podman");
    expect(error.remediation).toBe(ctx.remediation);
  });
});

describe("podman exec completion", () => {
  test("returns output and exit code when the attach pipe stays open after exit", async () => {
    let inspections = 0;
    const api: EngineHttpApi = {
      execAttachNeedsInspectCompletion: true,
      request: (input) =>
        Effect.sync(() => {
          if (input.path === createPath) return { status: 201, body: JSON.stringify({ Id: "exec-1" }) };
          if (input.path === "/exec/exec-1/json") {
            inspections += 1;
            return {
              status: 200,
              body: JSON.stringify(
                inspections === 1 ? { Running: true, ExitCode: null } : { Running: false, ExitCode: 37 },
              ),
            };
          }
          return { status: 500, body: "unexpected request" };
        }),
      stream: (input) =>
        Stream.suspend(() => {
          input.onResponseHead?.();
          return Stream.fromIterable([attachFrame(1, "probe-out"), attachFrame(2, "probe-err")]).pipe(
            Stream.concat(Stream.never),
          );
        }),
    };

    const result = await runExec(api, { command: ["probe"] });

    expect(result).toEqual({ stdout: "probe-out", stderr: "probe-err", exitCode: 37 });
    expect(inspections).toBeGreaterThanOrEqual(2);
  }, 5_000);
});

describe("podman exec stdin completion", () => {
  test("waits for a still-running exec after stdin half-closes the attach stream", async () => {
    let inspections = 0;
    const api: EngineHttpApi = {
      execAttachNeedsInspectCompletion: true,
      request: (input) =>
        Effect.sync(() => {
          if (input.path === createPath) return { status: 201, body: JSON.stringify({ Id: "exec-1" }) };
          if (input.path === "/exec/exec-1/json") {
            inspections += 1;
            return {
              status: 200,
              body: JSON.stringify(
                inspections < 3 ? { Running: true, ExitCode: 0 } : { Running: false, ExitCode: 23 },
              ),
            };
          }
          return { status: 500, body: "unexpected request" };
        }),
      stream: (input) =>
        Stream.suspend(() => {
          input.onResponseHead?.();
          return Stream.make(attachFrame(1, "stdin-consumed"));
        }),
    };

    const result = await runExec(api, { command: ["cat"], stdinStream: oneChunkStdin() });

    expect(result).toEqual({ stdout: "stdin-consumed", stderr: "", exitCode: 23 });
    expect(inspections).toBeGreaterThanOrEqual(3);
  }, 5_000);
});

describe("podman exec delayed output", () => {
  const apiWithStream = (attached: Stream.Stream<Uint8Array, ProviderUnavailableError>): EngineHttpApi => ({
    execAttachNeedsInspectCompletion: true,
    request: (input) =>
      Effect.sync(() => {
        if (input.path === createPath) return { status: 201, body: JSON.stringify({ Id: "exec-1" }) };
        if (input.path === "/exec/exec-1/json") {
          return { status: 200, body: JSON.stringify({ Running: false, ExitCode: 19 }) };
        }
        return { status: 500, body: "unexpected request" };
      }),
    stream: (input) =>
      Stream.suspend(() => {
        input.onResponseHead?.();
        return attached;
      }),
  });

  test("retains a final frame arriving 250 ms after Podman reports exit", async () => {
    const attached = Stream.make(attachFrame(1, "first")).pipe(
      Stream.concat(
        Stream.fromEffect(Effect.sleep(Duration.millis(250)).pipe(Effect.as(attachFrame(2, "last")))),
      ),
      Stream.concat(Stream.never),
    );

    const result = await runExec(apiWithStream(attached), { command: ["probe"] });

    expect(result).toEqual({ stdout: "first", stderr: "last", exitCode: 19 });
  }, 5_000);

  test("propagates a real stream error after Podman reports exit", async () => {
    const failure = new ProviderUnavailableError({
      providerId: "podman",
      operation: "exec",
      message: "attach stream failed",
      remediation: "Install or start the `podman` provider and confirm it can perform `exec`.",
    });
    const attached = Stream.make(attachFrame(1, "first")).pipe(
      Stream.concat(
        Stream.fromEffect(Effect.sleep(Duration.millis(200))).pipe(
          Stream.flatMap(() => Stream.fail(failure)),
        ),
      ),
    );

    await expect(runExec(apiWithStream(attached), { command: ["probe"] })).rejects.toMatchObject({
      message: "attach stream failed",
    });
  }, 5_000);
});

describe("podman exec terminal size", () => {
  const makeSizingApi = (resizeStatus: (started: boolean) => number) => {
    const calls: EngineHttpRequest[] = [];
    let started = false;
    const api: EngineHttpApi = {
      request: (input) =>
        Effect.sync((): EngineHttpResponse => {
          calls.push(input);
          if (input.path === createPath) return { status: 201, body: JSON.stringify({ Id: "exec-1" }) };
          if (input.path === "/exec/exec-1/json")
            return { status: 200, body: JSON.stringify({ ExitCode: 0 }) };
          if (input.path.startsWith("/exec/exec-1/resize?"))
            return { status: resizeStatus(started), body: "" };
          return { status: 500, body: `unexpected ${input.method} ${input.path}` };
        }),
      stream: (input) =>
        Stream.suspend(() => {
          calls.push(input);
          started = true;
          input.onResponseHead?.();
          return Stream.fromEffect(Effect.sleep(Duration.millis(20)).pipe(Effect.as(new Uint8Array([0x6f]))));
        }),
    };
    installNonCompensatingExecUmask(api);
    return { api, calls };
  };

  const ttyCommand: CommandSpec = {
    command: ["stty", "size"],
    tty: true,
    terminalSize: { columns: 160, rows: 40 },
  };

  test("sends the initial size on the start request and resizes only after the start head", async () => {
    // Given: a runtime that rejects resize before /start, like Podman.
    const fake = makeSizingApi((started) => (started ? 200 : 409));

    // When
    const result = await runExec(fake.api, ttyCommand);

    // Then
    expect(result.exitCode).toBe(0);
    const paths = fake.calls.map((call) => call.path);
    const startIndex = paths.indexOf("/exec/exec-1/start");
    const resizeIndex = paths.indexOf("/exec/exec-1/resize?h=40&w=160");
    expect(fake.calls[startIndex]?.body).toMatchObject({ h: 40, w: 160, ConsoleSize: [40, 160] });
    expect(resizeIndex).toBeGreaterThan(startIndex);
  });

  test("a rejected initial resize does not fail the session", async () => {
    // Given
    const fake = makeSizingApi(() => 500);

    // When
    const result = await runExec(fake.api, ttyCommand);

    // Then
    expect(result).toEqual({ exitCode: 0, stdout: "o", stderr: "" });
    expect(fake.calls.some((call) => call.path === "/exec/exec-1/resize?h=40&w=160")).toBe(true);
  });

  test("a non-TTY exec start carries no console size", async () => {
    const fake = makeFakeApi();

    await runExec(fake.api, { command: ["true"], terminalSize: { columns: 160, rows: 40 } });

    const start = fake.calls.find((call) => call.path === "/exec/exec-1/start");
    expect(start?.body).toEqual({ Detach: false, Tty: false });
  });
});
