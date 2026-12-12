import { describe, expect, test } from "bun:test";
import { supervisedExecFixtureOptions } from "@lando/container-runtime/testing/exec-supervision";
import { exec, execStream } from "@lando/provider-lando";
import { Cause, Effect, Exit, Fiber, Stream } from "effect";
import { appId, decodeChunks, makeFakeApi, node, plan, textEncoder } from "./support/exec-fixture.ts";

describe("provider-lando exec", () => {
  test("streams stdout chunks and completes with exit code", async () => {
    const fake = makeFakeApi(0, "hi\n");

    const chunks = await Effect.runPromise(
      execStream(
        plan,
        { app: appId, service: node.name },
        { command: ["node", "-e", "console.log('hi')"] },
        { api: fake.api, ...supervisedExecFixtureOptions(fake.api) },
      ).pipe(Stream.runCollect, Effect.scoped),
    );
    const decoded = decodeChunks(chunks);

    expect(decoded).toEqual({ exitCode: 0, stdout: "hi\n", stderr: "" });
    expect(fake.calls.some((call) => call.path === "/exec/exec-1/start" && call.method === "POST")).toBe(
      true,
    );
  });

  test("sends a terminal command as one piped exec with its initial size in the supervisor argv", async () => {
    const fake = makeFakeApi(0, "");
    const creates: NonNullable<import("@lando/container-runtime/engine-api").EngineHttpRequest>[] = [];
    const baseRequest = fake.api.request;
    if (baseRequest === undefined) throw new TypeError("fixture requires a request transport");
    (fake.api as { request: NonNullable<typeof fake.api.request> }).request = (request) => {
      if (request.method === "POST" && request.path.endsWith("/exec")) creates.push(request);
      return baseRequest(request);
    };

    await Effect.runPromise(
      execStream(
        plan,
        { app: appId, service: node.name },
        {
          command: ["sh", "-l"],
          stdin: "inherit",
          tty: true,
          terminalSize: { columns: 132, rows: 43 },
        },
        { api: fake.api, ...supervisedExecFixtureOptions(fake.api) },
      ).pipe(Stream.runCollect, Effect.scoped),
    );

    const body = creates[0]?.body as { Cmd: ReadonlyArray<string>; Tty: boolean; AttachStdin: boolean };
    expect(body.Tty).toBe(false);
    expect(body.AttachStdin).toBe(true);
    expect(body.Cmd.slice(0, 2)).toEqual(["/run/lando/helper/lando-container-helper", "exec-run"]);
    expect(body.Cmd.slice(4, 6)).toEqual(["--tty", "132x43"]);
    const start = fake.calls.find((call) => call.path === "/exec/exec-1/start");
    expect(start?.body).toEqual({ Detach: false, Tty: false });
  });

  test("streams a terminal payload's output and carries resizes as frames, never as engine requests", async () => {
    const fake = makeFakeApi(0, "ignored");
    const frames: Uint8Array[] = [];
    const baseStream = fake.api.stream;
    (fake.api as { stream: NonNullable<typeof fake.api.stream> }).stream = (request) => {
      if (request.path.endsWith("/start") && request.stdin !== undefined) {
        const stdin = request.stdin;
        const payload = textEncoder.encode("raw-tty\n");
        const output = new Uint8Array(8 + payload.length);
        output[0] = 1;
        new DataView(output.buffer).setUint32(4, payload.length);
        output.set(payload, 8);
        return Stream.unwrap(
          Effect.gen(function* () {
            // The helper owns the framed channel; this test's drainer is the only reader.
            yield* Effect.promise(async () => {
              for await (const chunk of stdin) frames.push(chunk);
            }).pipe(Effect.forkScoped);
            return Stream.fromIterable([output]);
          }),
        );
      }
      return baseStream?.(request) ?? Stream.empty;
    };
    const stdinStream = (async function* () {
      yield textEncoder.encode("typed\n");
    })();

    const chunks = await Effect.runPromise(
      execStream(
        plan,
        { app: appId, service: node.name },
        {
          command: ["sh", "-l"],
          stdin: "inherit",
          stdinStream,
          tty: true,
          terminalSize: { columns: 132, rows: 43 },
          terminalResize: Stream.fromIterable([{ columns: 100, rows: 20 }]),
        },
        { api: fake.api, ...supervisedExecFixtureOptions(fake.api) },
      ).pipe(Stream.runCollect, Effect.scoped),
    );

    expect(decodeChunks(chunks)).toEqual({ exitCode: 0, stdout: "raw-tty\n", stderr: "" });
    expect(fake.calls.some((call) => call.path.includes("/resize?"))).toBe(false);
    const resizes = frames
      .filter((frame) => frame[0] === 3)
      .map((frame) => {
        const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
        return [view.getUint16(5), view.getUint16(7)];
      });
    expect(resizes).toEqual([[100, 20]]);
    expect(frames.map((frame) => frame[0])).toContain(0);
    expect(frames.map((frame) => frame[0])).toContain(1);
  });

  test("an aborted TTY exec interrupts the run after stopping the supervisor", async () => {
    const started = Promise.withResolvers<void>();
    const fake = makeFakeApi(0, "ignored", "", (request) => {
      if (request.path === "/exec/exec-1/start") started.resolve();
      return Stream.never;
    });
    const baseRequest = fake.api.request;
    if (baseRequest === undefined) throw new TypeError("fixture requires a request transport");
    // The engine answers the control exec by stopping the payload, and its inspection shows that.
    let stopRequested = false;
    let stopConfirmed = false;
    (fake.api as { request: NonNullable<typeof fake.api.request> }).request = (request) => {
      const command = (request.body as { Cmd?: ReadonlyArray<string> } | undefined)?.Cmd;
      if (request.method === "POST" && command?.[1] === "exec-signal") stopRequested = true;
      if (stopRequested && request.path === "/exec/exec-1/json")
        return Effect.sync(() => {
          stopConfirmed = true;
          return { status: 200, body: JSON.stringify({ Running: false, ExitCode: 137, Pid: 7 }) };
        });
      return baseRequest(request);
    };
    const controller = new AbortController();

    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* execStream(
            plan,
            { app: appId, service: node.name },
            { command: ["sh", "-l"], stdin: "inherit", tty: true, signal: controller.signal },
            { api: fake.api, ...supervisedExecFixtureOptions(fake.api) },
          ).pipe(Stream.runCollect, Effect.forkChild);
          yield* Effect.promise(() => started.promise).pipe(Effect.timeout("2 seconds"));
          controller.abort();
          return yield* Fiber.await(fiber);
        }),
      ),
    );

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(stopConfirmed).toBe(true);
    const attachSignal = fake.calls.find((call) => call.path === "/exec/exec-1/start")?.signal;
    expect(attachSignal).toBeInstanceOf(AbortSignal);
    expect(attachSignal?.aborted).toBe(true);
  });

  test("resolves nonzero exit as an exit code without stderr", async () => {
    const fake = makeFakeApi(1, "");

    const result = await Effect.runPromise(
      exec(
        plan,
        { app: appId, service: node.name },
        { command: ["false"] },
        { api: fake.api, ...supervisedExecFixtureOptions(fake.api) },
      ),
    );

    expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "" });
  });
});
