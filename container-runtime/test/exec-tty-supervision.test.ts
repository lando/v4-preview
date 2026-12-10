import { expect, test } from "bun:test";
import { FailureRoleAnnotation } from "@lando/sdk/command-result";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { CommandSpec } from "@lando/sdk/services";
import { Cause, Context, DateTime, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { HELPER_SOURCE_LABEL } from "../src/labels.ts";
import { serviceContainerName } from "../src/plan.ts";
import { execStream } from "../src/podman/exec.ts";
import { fixtureHelperMount, fixtureHelperOptions } from "./support/exec-supervision.ts";

const ctx = { providerId: "podman", remediation: "Reconnect the provider.", env: {} };
const service = ServiceName.make("web");
const provider = ProviderId.make("podman");
const containerId = "container-id";
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-12-09T00:00:00Z"),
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

interface FixtureOptions {
  readonly mounted?: boolean;
  readonly holdPayload?: boolean;
  readonly stallControlStart?: boolean;
  readonly firstControlSignalMissing?: boolean;
  /** The plan whose service container this engine hosts, for apps other than the fixture's own. */
  readonly plan?: typeof plan;
  /** Report a proxy-rewritten bind source, as Docker Desktop's WSL integration does. */
  readonly rewrittenSource?: boolean;
  /** Override the create-time helper-source label the container carries. */
  readonly labelSource?: string;
}

/** An engine whose payload is a pty: output is raw bytes, and a control exec stops it. */
const fixture = (options: FixtureOptions = {}) => {
  const name = serviceContainerName(options.plan ?? plan, String(service));
  const requests: EngineHttpRequest[] = [];
  const resizes: string[] = [];
  const controls: ReadonlyArray<string>[] = [];
  const payloadStarted = Deferred.makeUnsafe<void>();
  const execs = new Map<string, { readonly kind: "payload" | "control"; readonly signal?: string }>();
  let payloadId: string | undefined;
  let payloadDone = false;
  let signalled = false;
  let controlAttempts = 0;
  let next = 1;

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
              Config: {
                Labels: {
                  [HELPER_SOURCE_LABEL]: options.labelSource ?? fixtureHelperMount.source,
                },
              },
            }),
          };
        if (request.method === "POST" && request.path === `/containers/${containerId}/exec`) {
          const command = (request.body as { Cmd?: ReadonlyArray<string> }).Cmd ?? [];
          const id = `exec-${next}`;
          next += 1;
          if (command[1] === "exec-signal") {
            controlAttempts += 1;
            if (controlAttempts > 1 || options.firstControlSignalMissing !== true) signalled = true;
            controls.push(command);
            execs.set(id, { kind: "control", signal: String(command.at(-1)) });
          } else {
            payloadId = id;
            execs.set(id, { kind: "payload" });
          }
          return { status: 201, body: JSON.stringify({ Id: id }) };
        }
        if (
          request.method === "POST" &&
          request.path.startsWith("/exec/") &&
          request.path.includes("/resize?")
        ) {
          resizes.push(request.path);
          return { status: 200, body: "" };
        }
        const inspected = /^\/exec\/([^/]+)\/json$/u.exec(request.path);
        if (request.method === "GET" && inspected?.[1] !== undefined) {
          const id = decodeURIComponent(inspected[1]);
          const entry = execs.get(id);
          if (entry === undefined) return { status: 404, body: "" };
          if (entry.kind === "control")
            return {
              status: 200,
              body: JSON.stringify({
                Running: false,
                ExitCode: id === "exec-2" && options.firstControlSignalMissing === true ? 3 : 0,
              }),
            };
          // The supervisor stops the payload once it receives the signal.
          return {
            status: 200,
            body: JSON.stringify({ Running: !signalled && !payloadDone, ExitCode: signalled ? 130 : 0 }),
          };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
    stream: (request) =>
      Stream.suspend(() => {
        requests.push(request);
        request.onResponseHead?.();
        const started = /^\/exec\/([^/]+)\/start$/u.exec(request.path);
        const entry = started?.[1] === undefined ? undefined : execs.get(decodeURIComponent(started[1]));
        if (entry?.kind === "control")
          return options.stallControlStart === true ? Stream.never : Stream.empty;
        if (entry?.kind === "payload") {
          Deferred.doneUnsafe(payloadStarted, Effect.void);
          if (options.holdPayload === true) return Stream.never;
          return Stream.fromIterable([textEncoder.encode("raw-tty\n")]).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                payloadDone = true;
              }),
            ),
          );
        }
        return Stream.empty;
      }),
  };
  return {
    api,
    requests,
    resizes,
    controls,
    payloadId: () => payloadId,
    payloadStarted,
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
  expect(argv.slice(5, 8)).toEqual(["--umask-if-zero", "0022", "--"]);
  return argv.slice(8);
};

test("a TTY command runs under the supervisor with the terminal attached", async () => {
  const f = fixture();
  const stdinStream = (async function* () {
    yield textEncoder.encode("typed\n");
  })();
  const chunks = await Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(
        execStream(
          plan,
          target,
          ttyCommand({
            terminalSize: { columns: 132, rows: 43 },
            terminalResize: Stream.fromIterable([{ columns: 100, rows: 20 }]),
            stdinStream,
          }),
          f.options,
        ),
      ),
    ),
  );
  expect(chunks).toEqual([{ kind: "stdout", chunk: textEncoder.encode("raw-tty\n") }, { exitCode: 0 }]);
  const create = f.requests.find(
    (request) => request.method === "POST" && request.path === `/containers/${containerId}/exec`,
  );
  expect(create?.body).toMatchObject({ Tty: true, AttachStdin: true });
  if (create === undefined) throw new TypeError("Expected a supervised exec create request");
  const command = (create.body as { readonly Cmd: ReadonlyArray<string> }).Cmd;
  expect(supervisorArgv(command)).toEqual(["htop"]);
  const start = f.requests.find((request) => request.path.endsWith("/start"));
  expect(start?.stdin).toBe(stdinStream);
  expect(start?.body).toMatchObject({ Tty: true, h: 43, w: 132 });
  expect(f.resizes).toEqual([
    expect.stringContaining("/resize?h=43&w=132"),
    expect.stringContaining("/resize?h=20&w=100"),
  ]);
  expect(f.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
    `GET /containers/${containerName}/json`,
    `POST /containers/${containerId}/exec`,
    "POST /exec/exec-1/start",
    "POST /exec/exec-1/resize?h=43&w=132",
    "POST /exec/exec-1/resize?h=20&w=100",
    "GET /exec/exec-1/json",
  ]);
});

test("a proxy-rewritten helper bind source is accepted when the create-time label proves it", async () => {
  const f = fixture({ rewrittenSource: true });
  await Effect.runPromise(
    Effect.scoped(Stream.runCollect(execStream(plan, target, ttyCommand(), f.options))),
  );
  const create = f.requests.find(
    (request) => request.method === "POST" && request.path === `/containers/${containerId}/exec`,
  );
  expect(create?.body).toMatchObject({ Tty: true });
  if (create === undefined) throw new TypeError("Expected a supervised exec create request");
  const command = (create.body as { readonly Cmd: ReadonlyArray<string> }).Cmd;
  expect(supervisorArgv(command)).toEqual(["htop"]);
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

test.each(["INT", "TERM"] as const)(
  "cancelling a TTY command signals the supervisor %s and joins it",
  async (signal) => {
    const f = fixture({ holdPayload: true });
    const controller = new AbortController();
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const child = yield* Effect.scoped(
          Stream.runCollect(execStream(plan, target, ttyCommand({ signal: controller.signal }), f.options)),
        ).pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(f.payloadStarted);
        controller.abort(signal === "INT" ? "SIGINT" : "SIGTERM");
        return yield* Fiber.join(child);
      }),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(f.controls).toHaveLength(1);
    expect(f.controls[0]?.slice(1, 4)).toEqual(["exec-signal", "--nonce", expect.any(String)]);
    expect(f.controls[0]?.at(-1)).toBe(signal);
  },
);

test("cancellation during the start signals again once the supervisor answers", async () => {
  const f = fixture({ holdPayload: true, firstControlSignalMissing: true });
  const controller = new AbortController();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const child = yield* Effect.scoped(
        Stream.runCollect(execStream(plan, target, ttyCommand({ signal: controller.signal }), f.options)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(f.payloadStarted);
      controller.abort("SIGINT");
      return yield* Fiber.join(child);
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.controls).toHaveLength(2);
  expect(f.controls.every((command) => command.at(-1) === "INT")).toBe(true);
});

test("a control exec that never answers fails cleanup at the deadline", async () => {
  const f = fixture({ holdPayload: true, stallControlStart: true });
  const controller = new AbortController();
  const begin = performance.now();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const child = yield* Effect.scoped(
        Stream.runCollect(execStream(plan, target, ttyCommand({ signal: controller.signal }), f.options)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(f.payloadStarted);
      controller.abort("SIGINT");
      return yield* Fiber.join(child);
    }),
  );
  expect(performance.now() - begin).toBeLessThanOrEqual(7_000);
  expect(Exit.isFailure(result)).toBe(true);
  if (Exit.isSuccess(result)) return;
  const cleanup = result.cause.reasons.flatMap((reason) =>
    Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation) === "cleanup"
      ? Cause.isDieReason(reason)
        ? [reason.defect]
        : Cause.isFailReason(reason)
          ? [reason.error]
          : []
      : [],
  );
  expect(cleanup).toEqual([
    expect.objectContaining({
      _tag: "ServiceExecError",
      message: expect.stringContaining("cleanup-unconfirmed"),
    }),
  ]);
}, 15_000);

test("a fiber interruption without an abort signal cancels with TERM", async () => {
  const f = fixture({ holdPayload: true });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const child = yield* Effect.scoped(
        Stream.runCollect(execStream(plan, target, ttyCommand(), f.options)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(f.payloadStarted);
      yield* Fiber.interrupt(child);
      const awaited = yield* Fiber.await(child);
      const settled: Exit.Exit<ReadonlyArray<unknown>, unknown> = Exit.isSuccess(awaited)
        ? awaited.value
        : Exit.failCause(awaited.cause);
      return settled;
    }),
  );
  expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
  expect(f.controls).toHaveLength(1);
  expect(f.controls[0]?.at(-1)).toBe("TERM");
});

test("a non-user app's command is supervised the same way", async () => {
  // Global and scratch apps share the provider path; a command there must not fall back to an
  // unsupervised transport exec.
  const globalPlan = { ...plan, id: AppId.make("global"), name: "Global", slug: "global" };
  const f = fixture({ plan: globalPlan });
  await Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(execStream(globalPlan, { app: globalPlan.id, service }, ttyCommand(), f.options)),
    ),
  );
  const create = f.requests.find(
    (request) => request.method === "POST" && request.path === `/containers/${containerId}/exec`,
  );
  expect(create?.body).toMatchObject({ Tty: true });
  if (create === undefined) throw new TypeError("Expected a supervised exec create request");
  const command = (create.body as { readonly Cmd: ReadonlyArray<string> }).Cmd;
  expect(supervisorArgv(command)).toEqual(["htop"]);
});
