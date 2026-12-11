import { expect, test } from "bun:test";
import { FailureRoleAnnotation } from "@lando/sdk/command-result";
import { ProviderInternalError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { CommandSpec } from "@lando/sdk/services";
import { Cause, Context, DateTime, Effect, Exit, Fiber, Stream } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { HELPER_SOURCE_LABEL } from "../src/labels.ts";
import { serviceContainerName } from "../src/plan.ts";
import { exec, execStream } from "../src/podman/exec.ts";
import { fixtureHelperMount, fixtureHelperOptions } from "./support/exec-supervision.ts";

const ctx = { providerId: "podman", remediation: "Reconnect the provider.", env: {} };
const service = ServiceName.make("web");
const provider = ProviderId.make("podman");
const containerId = "container-id";
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
  source: "exec-tty-supervision.test.ts",
  runtime: 4 as const,
};
const plan = {
  id: AppId.make("tty-exec"),
  name: "TTY Exec",
  slug: "tty-exec",
  root: AbsolutePath.make("/tmp/tty-exec"),
  provider,
  services: {
    [service]: {
      name: service,
      type: "node",
      provider,
      artifact: { kind: "ref" as const, ref: "node:22" },
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata,
      extensions: {},
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};
const target = { app: plan.id, service };
const containerName = serviceContainerName(plan, String(service));
const textEncoder = new TextEncoder();
const helperMount = {
  Type: "bind",
  Source: fixtureHelperMount.source,
  Destination: fixtureHelperMount.target,
  RW: false,
};
// What Docker Desktop's proxy reports for a bind it rewrote on the way in.
const rewrittenHelperSource = "/run/desktop/mnt/host/wsl/helpers/linux-x64";

interface Frame {
  readonly type: number;
  readonly payload: Uint8Array;
}

/** One multiplexed stdout frame, as a `Tty: false` engine attach delivers it. */
const outputFrame = (text: string): Uint8Array => {
  const payload = textEncoder.encode(text);
  const frame = new Uint8Array(8 + payload.length);
  frame[0] = 1;
  new DataView(frame.buffer).setUint32(4, payload.length);
  frame.set(payload, 8);
  return frame;
};

const decodeFrame = (bytes: Uint8Array): Frame => {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1);
  return { type: bytes[0] ?? -1, payload: bytes.subarray(5, 5 + length) };
};

const resizePayload = (frame: Frame): readonly number[] => {
  const view = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
  return [view.getUint16(0), view.getUint16(2)];
};

interface FixtureOptions {
  readonly mounted?: boolean;
  /** The plan whose service container this engine hosts, for apps other than the fixture's own. */
  readonly plan?: typeof plan;
  /** Report a proxy-rewritten bind source, as Docker Desktop's WSL integration does. */
  readonly rewrittenSource?: boolean;
  /** Override the create-time helper-source label the container carries. */
  readonly labelSource?: string;
  /** The payload sleeps until a SIGNAL frame or control exec stops it. */
  readonly holdPayload?: boolean;
  /** The payload start never reports a response head (the request is only settled by the abort). */
  readonly noStartHead?: boolean;
  /** The payload reads its framed stdin; off simulates a wedged write. */
  readonly readStdin?: boolean;
  /** The engine started the payload even though no response head arrived. */
  readonly lateStart?: boolean;
  /** Finish the payload when it sees the logical EOF frame (a keyboard-less PTY would keep running). */
  readonly exitOnEof?: boolean;
  /** The supervisor never accepts the control exec's signal. */
  readonly ignoreControl?: boolean;
}

/** An engine whose payload is a terminal: framed stdin, multiplexed output, and a control exec. */
const fixture = (options: FixtureOptions = {}) => {
  const name = serviceContainerName(options.plan ?? plan, String(service));
  const requests: EngineHttpRequest[] = [];
  const frames: Frame[] = [];
  // Resolvers waiting for the payload to read a given number of frames, so nobody polls a clock.
  const frameWaiters: Array<() => void> = [];
  const pushFrame = (frame: Frame): void => {
    frames.push(frame);
    for (const resume of frameWaiters.splice(0)) resume();
  };
  const framesAtLeast = (count: number): Promise<void> =>
    new Promise((resolve) => {
      const check = () => (frames.length >= count ? resolve() : frameWaiters.push(check));
      check();
    });
  const controls: ReadonlyArray<string>[] = [];
  const execs = new Map<string, { readonly kind: "payload" | "control"; readonly signal?: string }>();
  const payloadStarted = Promise.withResolvers<void>();
  const payloadFinished = Promise.withResolvers<void>();
  // A real attach drops the stream when the host disconnects; the fake must too.
  const aborted = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted === true) resolve();
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  let signalled = false;
  let payloadDone = false;
  let next = 1;

  const inspectPayload = () => {
    // A payload the engine started without ever reporting a response head is still running.
    if (options.lateStart === true)
      return signalled ? { Running: false, ExitCode: 130, Pid: 7 } : { Running: true, ExitCode: 0, Pid: 7 };
    // A start the engine never accepted reports `Running: false` with no `Pid`.
    if (options.noStartHead === true) return { Running: false, ExitCode: 0 };
    return { Running: !signalled && !payloadDone, ExitCode: signalled ? 130 : 0, Pid: 7 };
  };

  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        if (request.method === "GET" && request.path === `/containers/${name}/json`)
          return {
            status: 200,
            body: JSON.stringify({
              Id: containerId,
              State: { Running: true },
              Mounts:
                options.mounted === false
                  ? []
                  : [
                      {
                        ...helperMount,
                        Source: options.rewrittenSource === true ? rewrittenHelperSource : helperMount.Source,
                      },
                    ],
              Config: { Labels: { [HELPER_SOURCE_LABEL]: options.labelSource ?? fixtureHelperMount.source } },
            }),
          };
        if (
          request.method === "POST" &&
          (request.path === `/containers/${containerId}/exec` || request.path === `/containers/${name}/exec`)
        ) {
          const command = (request.body as { Cmd?: ReadonlyArray<string> }).Cmd ?? [];
          const id = `exec-${next}`;
          next += 1;
          if (command[1] === "exec-signal") {
            if (options.ignoreControl !== true) signalled = true;
            controls.push(command);
            execs.set(id, { kind: "control", signal: String(command.at(-1)) });
          } else {
            execs.set(id, { kind: "payload" });
          }
          return { status: 201, body: JSON.stringify({ Id: id }) };
        }
        const inspected = /^\/exec\/([^/]+)\/json$/u.exec(request.path);
        if (request.method === "GET" && inspected?.[1] !== undefined) {
          const id = decodeURIComponent(inspected[1]);
          const entry = execs.get(id);
          if (entry === undefined) return { status: 404, body: "" };
          return {
            status: 200,
            body: JSON.stringify(
              entry.kind === "control" ? { Running: false, ExitCode: 0 } : inspectPayload(),
            ),
          };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
    stream: (request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          requests.push(request);
          const started = /^\/exec\/([^/]+)\/start$/u.exec(request.path);
          const entry = started?.[1] === undefined ? undefined : execs.get(decodeURIComponent(started[1]));
          if (entry?.kind === "control") {
            request.onResponseHead?.();
            return Stream.empty;
          }
          if (entry?.kind !== "payload") return Stream.empty;
          const stdin = options.readStdin === false ? undefined : request.stdin;
          if (stdin !== undefined) {
            // Consume the framed stdin beside the output, as the helper does.
            yield* Effect.promise(async () => {
              for await (const chunk of stdin) {
                const frame = decodeFrame(chunk);
                pushFrame(frame);
                if (frame.type === 2) {
                  signalled = true;
                  payloadFinished.resolve();
                }
                if (frame.type === 1 && options.exitOnEof === true) payloadFinished.resolve();
              }
            }).pipe(Effect.forkScoped);
          }
          payloadStarted.resolve();
          if (request.stdin === undefined)
            // A raw exec attaches no framed stdin and its workload answers at once.
            return Stream.fromIterable([outputFrame("out\n")]).pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  payloadDone = true;
                }),
              ),
            );
          if (options.noStartHead !== true) request.onResponseHead?.();
          if (options.noStartHead === true)
            // A start the engine never accepted settles when the host drops the connection.
            return Stream.fromEffect(Effect.promise(() => aborted(request.signal))).pipe(Stream.drain);
          if (options.holdPayload === true)
            return Stream.fromEffect(
              Effect.raceFirst(
                Effect.promise(() => payloadFinished.promise),
                Effect.promise(() => aborted(request.signal)),
              ),
            ).pipe(Stream.drain);
          return Stream.fromEffect(Effect.promise(() => payloadFinished.promise)).pipe(
            Stream.flatMap(() =>
              Stream.fromIterable([outputFrame("raw-tty\n")]).pipe(
                Stream.ensuring(
                  Effect.sync(() => {
                    payloadDone = true;
                  }),
                ),
              ),
            ),
          );
        }),
      ),
  };
  return {
    api,
    requests,
    frames,
    framesAtLeast,
    controls,
    payloadStarted: payloadStarted.promise,
    options: {
      api,
      ctx,
      resolveContainerHelper: fixtureHelperOptions.resolveContainerHelper,
      helperTarget: fixtureHelperOptions.helperTarget,
    },
  };
};

const ttyCommand = (overrides: Partial<CommandSpec> = {}): CommandSpec => ({
  command: ["htop"],
  stdin: "inherit",
  tty: true,
  ...overrides,
});

const supervisorArgv = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  expect(argv[0]).toBe("/run/lando/helper/lando-container-helper");
  expect(argv[1]).toBe("exec-run");
  expect(argv[2]).toBe("--nonce");
  expect(argv[3]).toMatch(/^[a-f0-9]{32}$/u);
  expect(argv[4]).toBe("--tty");
  expect(argv[5]).toMatch(/^\d{1,5}x\d{1,5}$/u);
  expect(argv.slice(6, 9)).toEqual(["--umask-if-zero", "0022", "--"]);
  return argv.slice(9);
};

const createBodyOf = (f: ReturnType<typeof fixture>): Record<string, unknown> => {
  const create = f.requests.find(
    (request) =>
      request.method === "POST" && request.path.startsWith("/containers/") && request.path.endsWith("/exec"),
  );
  if (create === undefined) throw new TypeError("Expected a supervised exec create request");
  return create.body as Record<string, unknown>;
};

const awaitFrames = (f: ReturnType<typeof fixture>, count: number): Promise<void> =>
  Effect.runPromise(
    Effect.timeout(
      Effect.promise(() => f.framesAtLeast(count)),
      "2 seconds",
    ),
  );

test("a TTY command is one piped exec with its initial size in the supervisor argv", async () => {
  const f = fixture({ exitOnEof: true });
  const stdinStream = (async function* () {
    yield textEncoder.encode("typed\n");
  })();
  const chunks = await Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(
        execStream(
          plan,
          target,
          ttyCommand({ terminalSize: { columns: 132, rows: 43 }, stdinStream }),
          f.options,
        ),
      ),
    ),
  );
  expect(chunks).toEqual([{ kind: "stdout", chunk: textEncoder.encode("raw-tty\n") }, { exitCode: 0 }]);
  const body = createBodyOf(f);
  expect(body).toMatchObject({ Tty: false, AttachStdin: true });
  expect(supervisorArgv(body.Cmd as ReadonlyArray<string>)).toEqual(["htop"]);
  expect((body.Cmd as ReadonlyArray<string>)[5]).toBe("132x43");
  const start = f.requests.find((request) => request.path.endsWith("/start"));
  expect(start?.body).toEqual({ Detach: false, Tty: false });
  expect(f.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
    `GET /containers/${containerName}/json`,
    `POST /containers/${containerId}/exec`,
    "POST /exec/exec-1/start",
    "GET /exec/exec-1/json",
  ]);
  expect(f.frames.map((frame) => frame.type)).toEqual([0, 1]);
  expect(new TextDecoder().decode(f.frames[0]?.payload ?? new Uint8Array())).toBe("typed\n");
});

test("an unknown terminal size reports the conventional 80x24", async () => {
  const f = fixture({ exitOnEof: true });
  await Effect.runPromise(
    Effect.scoped(Stream.runCollect(execStream(plan, target, ttyCommand(), f.options))),
  );
  expect((createBodyOf(f).Cmd as ReadonlyArray<string>)[5]).toBe("80x24");
});

test("keyboard bytes, resize events, and detach share one serialized frame channel", async () => {
  const f = fixture({ exitOnEof: true });
  const resize = Promise.withResolvers<void>();
  const keyboard = Promise.withResolvers<void>();
  const stdinStream = (async function* () {
    yield textEncoder.encode("typed");
    await keyboard.promise;
  })();
  const running = Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(
        execStream(
          plan,
          target,
          ttyCommand({
            stdinStream,
            terminalResize: Stream.fromEffect(Effect.promise(() => resize.promise)).pipe(
              Stream.map(() => ({ columns: 121, rows: 43 })),
            ),
          }),
          f.options,
        ),
      ),
    ),
  );
  await awaitFrames(f, 1);
  expect(f.frames.map((frame) => frame.type)).toEqual([0]);
  resize.resolve();
  await awaitFrames(f, 2);
  expect(f.frames.map((frame) => frame.type)).toEqual([0, 3]);
  const resized = f.frames[1];
  if (resized === undefined) throw new TypeError("Expected a RESIZE frame");
  expect(resizePayload(resized)).toEqual([121, 43]);
  keyboard.resolve();
  await awaitFrames(f, 3);
  expect(f.frames.map((frame) => frame.type)).toEqual([0, 3, 1]);
  await running;
});

test.each(["INT", "TERM"] as const)(
  "cancelling a TTY command writes SIGNAL %s and joins without a control exec",
  async (signal) => {
    const f = fixture({ holdPayload: true });
    const controller = new AbortController();
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const child = yield* Effect.scoped(
          Stream.runCollect(execStream(plan, target, ttyCommand({ signal: controller.signal }), f.options)),
        ).pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => f.payloadStarted);
        controller.abort(signal === "INT" ? "SIGINT" : "SIGTERM");
        return yield* Fiber.join(child);
      }),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(f.controls).toEqual([]);
    expect(f.frames.filter((frame) => frame.type === 2)).toEqual([
      { type: 2, payload: Uint8Array.of(signal === "INT" ? 2 : 15) },
    ]);
  },
);

test("a wedged SIGNAL write falls back to one control exec after an accepted start", async () => {
  const f = fixture({ holdPayload: true, readStdin: false });
  const controller = new AbortController();
  const begin = performance.now();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const child = yield* Effect.scoped(
        Stream.runCollect(execStream(plan, target, ttyCommand({ signal: controller.signal }), f.options)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Effect.promise(() => f.payloadStarted);
      controller.abort("SIGINT");
      return yield* Fiber.join(child);
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(performance.now() - begin).toBeLessThanOrEqual(6_000);
  expect(f.controls).toHaveLength(1);
  expect(f.controls[0]?.slice(1, 4)).toEqual(["exec-signal", "--nonce", expect.any(String)]);
  expect(f.controls[0]?.at(-1)).toBe("INT");
});

test("a start the engine never accepted is proven never-started without a control exec", async () => {
  const f = fixture({ holdPayload: true, readStdin: false, noStartHead: true });
  const controller = new AbortController();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const child = yield* Effect.scoped(
        Stream.runCollect(execStream(plan, target, ttyCommand({ signal: controller.signal }), f.options)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Effect.promise(() => f.payloadStarted);
      controller.abort("SIGTERM");
      return yield* Fiber.join(child);
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.controls).toEqual([]);
  expect(f.requests.map((request) => request.path)).toContain("/exec/exec-1/json");
});

test("a start the engine accepted without a response head is signalled by the fallback", async () => {
  const f = fixture({ holdPayload: true, readStdin: false, noStartHead: true, lateStart: true });
  const controller = new AbortController();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const child = yield* Effect.scoped(
        Stream.runCollect(execStream(plan, target, ttyCommand({ signal: controller.signal }), f.options)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Effect.promise(() => f.payloadStarted);
      controller.abort("SIGINT");
      return yield* Fiber.join(child);
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.controls).toHaveLength(1);
  expect(f.controls[0]?.at(-1)).toBe("INT");
});

test("raw exec commands cannot request an engine terminal", async () => {
  const f = fixture();
  const error = await Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(execStream(plan, target, { command: ["sh"], raw: true, tty: true }, f.options)),
    ).pipe(Effect.flip),
  );
  expect(error).toBeInstanceOf(ProviderInternalError);
  expect(error.message).toContain("raw exec command cannot request an engine terminal");
  expect(f.requests).toEqual([]);
});

test("raw execs still run unsupervised", async () => {
  const f = fixture();
  const result = await Effect.runPromise(exec(plan, target, { command: ["id"], raw: true }, f.options));
  expect(result.exitCode).toBe(0);
  expect(createBodyOf(f).Cmd as ReadonlyArray<string>).toEqual(["id"]);
});

test("a proxy-rewritten helper bind source is accepted when the create-time label proves it", async () => {
  const f = fixture({ exitOnEof: true, rewrittenSource: true });
  await Effect.runPromise(
    Effect.scoped(Stream.runCollect(execStream(plan, target, ttyCommand(), f.options))),
  );
  expect(supervisorArgv(createBodyOf(f).Cmd as ReadonlyArray<string>)).toEqual(["htop"]);
});

test("a rewritten helper bind source whose label names another directory is refused", async () => {
  const f = fixture({ rewrittenSource: true, labelSource: "/elsewhere/linux-x64" });
  const error = await Effect.runPromise(
    Effect.scoped(Stream.runCollect(execStream(plan, target, ttyCommand(), f.options))).pipe(Effect.flip),
  );
  expect(error).toMatchObject({
    _tag: "ServiceExecError",
    message: "Container command supervision failed (helper-mount-missing).",
  });
  expect(f.requests.map((request) => request.method)).toEqual(["GET"]);
});

test("a TTY command with no proven helper mount fails before creating anything", async () => {
  const f = fixture({ mounted: false });
  const error = await Effect.runPromise(
    Effect.scoped(Stream.runCollect(execStream(plan, target, ttyCommand(), f.options))).pipe(Effect.flip),
  );
  expect(error).toMatchObject({
    _tag: "ServiceExecError",
    message: "Container command supervision failed (helper-mount-missing).",
  });
  expect(f.requests.map((request) => request.method)).toEqual(["GET"]);
});

test("a TTY command is refused when the observed container is not the pinned one", async () => {
  const f = fixture();
  const error = await Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(
        execStream(plan, { ...target, expectedContainerId: "previous-container" }, ttyCommand(), f.options),
      ),
    ).pipe(Effect.flip),
  );
  expect(error).toMatchObject({
    _tag: "ServiceExecError",
    message: "Container command supervision failed (container-identity-changed).",
  });
  expect(f.requests.map((request) => request.method)).toEqual(["GET"]);
});

test("a non-user app's command is supervised the same way", async () => {
  // Global and scratch apps share the provider path; a command there must not fall back to an
  // unsupervised transport exec.
  const globalPlan = { ...plan, id: AppId.make("global"), name: "Global", slug: "global" };
  const f = fixture({ exitOnEof: true, plan: globalPlan });
  await Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(execStream(globalPlan, { app: globalPlan.id, service }, ttyCommand(), f.options)),
    ),
  );
  expect(supervisorArgv(createBodyOf(f).Cmd as ReadonlyArray<string>)).toEqual(["htop"]);
});

test("a cleanup failure keeps its cleanup role", async () => {
  // The in-band SIGNAL write stalls and the fallback cannot prove the payload stopped.
  const f = fixture({
    holdPayload: true,
    readStdin: false,
    noStartHead: true,
    lateStart: true,
    ignoreControl: true,
  });
  const controller = new AbortController();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const child = yield* Effect.scoped(
        Stream.runCollect(execStream(plan, target, ttyCommand({ signal: controller.signal }), f.options)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Effect.promise(() => f.payloadStarted);
      controller.abort("SIGINT");
      return yield* Fiber.join(child);
    }),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) return;
  const cleanup = exit.cause.reasons.flatMap((reason) =>
    Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation) === "cleanup"
      ? Cause.isDieReason(reason)
        ? [reason.defect]
        : Cause.isFailReason(reason)
          ? [reason.error]
          : []
      : [],
  );
  expect(cleanup).toEqual([expect.objectContaining({ _tag: "ServiceExecError" })]);
});
