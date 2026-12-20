import { expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { RendererHost, createBufferedRendererIO } from "@lando/renderer/io";
import { Renderer } from "@lando/sdk/services";
import { Cause, Deferred, Effect, Exit, Fiber, Option } from "effect";
import { makeInteractionService } from "../../src/interaction/service";
import { recordingRenderer } from "../cli/run-output-fixture";

const question = { name: "name", type: "text", message: "Name" } as const;
const interactive = { interactive: true } as const;

test.each(["host", "renderer fallback", "raw fallback"] as const)(
  "cancellation joins submitted chrome on the %s path before returning",
  async (path) => {
    const submitted = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const seen: string[] = [];
    const paint = async () => {
      submitted.resolve();
      await finish.promise;
      seen.push("paint");
    };
    const stderr = new Writable({
      write(_chunk, _encoding, callback) {
        void paint().then(() => callback());
      },
    });
    const renderer = recordingRenderer().renderer;
    const prompt = Effect.scoped(
      makeInteractionService({ stdin: new PassThrough(), stderr }).promptAll([question], interactive),
    );
    const run =
      path === "host"
        ? prompt.pipe(
            Effect.provideService(RendererHost, {
              env: {},
              io: {
                ...createBufferedRendererIO(),
                async writePrompt() {
                  await paint();
                  return true;
                },
              },
            }),
          )
        : path === "renderer fallback"
          ? prompt.pipe(
              Effect.provideService(Renderer, {
                ...renderer,
                output: { ...renderer.output, stderr: () => Effect.promise(paint) },
              }),
            )
          : prompt;
    const controller = new AbortController();
    const exit = Effect.runPromiseExit(run, { signal: controller.signal }).then((result) => {
      seen.push("cancelled");
      return result;
    });
    await submitted.promise;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    finish.resolve();
    expect(Exit.isFailure(await exit)).toBe(true);
    expect(seen).toEqual(["paint", "cancelled"]);
  },
);

test("an awaited nested prompt fails immediately without entering the reader again", async () => {
  const entered: string[] = [];
  const service = makeInteractionService({
    stdin: Object.assign(new PassThrough(), { isTTY: true }),
    stderr: Object.assign(new PassThrough(), { isTTY: true }),
    resolveDriver: async () => ({
      readRaw: async ({ prompt }, signal) => {
        entered.push(prompt.name);
        if (prompt.name === "inner") return "unexpected";
        const inner = await Effect.runPromiseExit(
          Effect.scoped(service.promptAll([{ ...question, name: "inner" }], interactive)),
          { signal },
        );
        if (!Exit.isFailure(inner)) return "inner succeeded";
        const error = Cause.findErrorOption(inner.cause);
        return Option.isSome(error) ? error.value._tag : "no tagged error";
      },
    }),
  });
  const answers = await Effect.runPromise(
    Effect.scoped(service.promptAll([question], interactive)).pipe(Effect.timeout("1 second")),
  );
  expect(entered).toEqual(["name"]);
  expect(answers).toEqual({ name: "InteractionUnavailableError" });
});

test.each(["caller", "driver callback"] as const)(
  "sibling batches serialize when the %s resumes the second batch",
  async (resumer) => {
    const events: string[] = [];
    const answers = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resumeSibling = yield* Deferred.make<void>();
          const siblingAttempted = yield* Deferred.make<void>();
          const firstReading = Promise.withResolvers<void>();
          const answerFirst = Promise.withResolvers<void>();
          const service = makeInteractionService({
            stdin: Object.assign(new PassThrough(), { isTTY: true }),
            stderr: Object.assign(new PassThrough(), { isTTY: true }),
            resolveDriver: async () => ({
              readRaw: async ({ prompt }) => {
                events.push(`read ${prompt.name}`);
                if (prompt.name === "first") {
                  firstReading.resolve();
                  if (resumer === "driver callback")
                    await Effect.runPromise(Deferred.succeed(resumeSibling, undefined));
                  await answerFirst.promise;
                  events.push("answered first");
                }
                return `${prompt.name} answer`;
              },
            }),
          });
          const batch = (name: string) => service.promptAll([{ ...question, name }], interactive);
          const sibling = yield* Effect.forkChild(
            Deferred.await(resumeSibling).pipe(
              Effect.andThen(Deferred.succeed(siblingAttempted, undefined)),
              Effect.andThen(batch("second")),
            ),
            { startImmediately: true },
          );
          const first = yield* Effect.forkChild(batch("first"));
          try {
            yield* Effect.promise(() => firstReading.promise);
            if (resumer === "caller") yield* Deferred.succeed(resumeSibling, undefined);
            yield* Deferred.await(siblingAttempted);
            yield* Effect.yieldNow;
          } finally {
            answerFirst.resolve();
          }
          return [yield* Fiber.join(first), yield* Fiber.join(sibling)];
        }).pipe(Effect.timeout("2 seconds")),
      ),
    );
    expect(answers).toEqual([{ first: "first answer" }, { second: "second answer" }]);
    expect(events).toEqual(["read first", "answered first", "read second"]);
  },
);
