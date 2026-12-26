import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { makePluginTrustStore } from "@lando/engine/plugins/trust-store";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  ConfigService,
  InteractionService,
  PluginTrustStore,
  ProcessRunner,
  Renderer,
} from "@lando/sdk/services";
import type { NpmRegistryTransport } from "@lando/source-acquisition";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Fiber, type Scope } from "effect";
import { initApp } from "../../src/cli/commands/init";
import { pluginAdd } from "../../src/cli/commands/plugin-add";
import { withRunOutput } from "../../src/cli/run-output";
import { type InteractionServiceDeps, makeInteractionService } from "../../src/interaction/service";
import { PromptCancelledError } from "../../src/recipes/prompts/driver";
import { recipeTsConsent } from "../../src/recipes/ts-consent";
import { CliInvocation } from "../../src/runtime/invocation-context";
import { ownerOnlyFileAccess } from "../_support/private-file-access";
import { processRunnerFor } from "../_support/process-runner";
import { recordingRenderer } from "../cli/run-output-fixture";

const question = { name: "name", type: "text", message: "Name" } as const;
const interactive = { interactive: true } as const;
const ttyInput = () => Object.assign(new PassThrough(), { isTTY: true });
const ttyOutput = () => Object.assign(new PassThrough(), { isTTY: true });
const invocation = {
  cwd: "/tmp",
  env: {},
  io: createBufferedRendererIO(),
  setExitCode: () => undefined,
};
type Reader = "driver" | "session" | "editor";

const readerDeps = (
  reader: Reader,
  read: (signal?: AbortSignal) => Promise<void>,
  close: () => Promise<void> = async () => {},
): InteractionServiceDeps => ({
  stdin: ttyInput(),
  stderr: ttyOutput(),
  ...(reader === "editor"
    ? {
        editorRunner: async ({ signal }) => {
          await read(signal);
          return { kind: "edited", content: "typed" };
        },
      }
    : {
        resolveDriver: async () => ({
          readRaw: async (_, signal) => {
            if (reader === "session") throw new Error("Expected the session to read the answer.");
            await read(signal);
            return "typed";
          },
          ...(reader === "session"
            ? {
                openSession: async (signal) => ({
                  readRaw: async () => {
                    await read(signal);
                    return "typed";
                  },
                  close,
                }),
              }
            : {}),
        }),
      }),
});

const fixture = (recording = recordingRenderer()) => {
  const renderer = Renderer.of({ ...recording.renderer, id: "lando" });
  const redaction = makeRedactionService();
  return {
    redaction,
    text: () => recording.transcript.map(({ chunk }) => String(chunk)).join(""),
    run: <A, E>(body: Effect.Effect<A, E, Renderer | Scope.Scope>) =>
      Effect.runPromise(
        withRunOutput(body).pipe(
          Effect.provideService(Renderer, renderer),
          Effect.provideService(RedactionService, redaction),
          Effect.provideService(CliInvocation, invocation),
        ),
      ),
  };
};

const canary = "prompt-boundary-token-value";
test.each(["line", "driver", "session", "editor"] as const)(
  "a whole-token value after a %s prompt is masked despite the preceding partial word",
  async (mode) => {
    const view = fixture();
    const service = makeInteractionService(
      mode === "line" ? { stdin: Readable.from(["typed\n"]) } : readerDeps(mode, async () => {}),
    );
    await view.run(
      Effect.gen(function* () {
        yield* view.redaction.registerValues([canary], { match: "whole-token" });
        const { output } = yield* Renderer;
        yield* output.stderr("prefix");
        yield* service.promptAll([{ ...question, type: mode === "editor" ? "editor" : "text" }], interactive);
        yield* output.stderr(canary);
      }),
    );
    expect(view.text()).toBe(mode === "line" ? "prefixName: [redacted]" : "prefix[redacted]");
  },
);

test("a batch resolved from answers makes no mark in the payload stream", async () => {
  const view = fixture();
  const service = makeInteractionService({ stdin: ttyInput() });
  await view.run(
    Effect.gen(function* () {
      yield* view.redaction.registerValues([canary, "incomplete-secret"], { match: "whole-token" });
      const { output } = yield* Renderer;
      yield* output.stderr("incomplete");
      yield* service.promptAll([question], { ...interactive, answers: { name: "supplied" } });
      yield* output.stderr(canary);
    }),
  );
  expect(view.text()).toBe(`incomplete${canary}`);
});

test("a sibling can submit output as a question appears, but paints only after the answer", async () => {
  const shown = Promise.withResolvers<void>();
  const recording = recordingRenderer({
    waitForWrite: (chunk) =>
      Effect.sync(() => {
        if (chunk === "Name: ") shown.resolve();
      }),
  });
  const view = fixture(recording);
  const stdin = ttyInput();
  const service = makeInteractionService({ stdin, stderr: ttyOutput() });
  const during = await view.run(
    Effect.gen(function* () {
      yield* view.redaction.registerValues([canary], { match: "whole-token" });
      const { output } = yield* Renderer;
      yield* output.stderr("prefix");
      const prompt = yield* Effect.forkChild(service.promptAll([question], interactive));
      yield* Effect.promise(() => shown.promise);
      yield* output.stderr(`${canary} `);
      yield* output.stderr("second\n");
      yield* Effect.yieldNow;
      const visible = view.text();
      stdin.write("typed\n");
      yield* Fiber.join(prompt);
      return visible;
    }),
  );
  expect(during).toBe("prefixName: ");
  expect(view.text()).toBe("prefixName: [redacted] second\n");
});

test.each(["driver", "session", "editor"] as const)(
  "an awaited run write and message from a %s callback do not block or paint during the read",
  async (reader) => {
    const view = fixture();
    const seen: string[] = [];
    await view.run(
      Effect.gen(function* () {
        const renderer = yield* Renderer;
        const service = makeInteractionService(
          readerDeps(reader, async () => {
            await Effect.runPromise(renderer.output.stderr("inside\n"));
            await Effect.runPromise(renderer.message.info("note"));
            seen.push(view.text());
          }),
        );
        yield* service.promptAll(
          [{ ...question, type: reader === "editor" ? "editor" : "text" }],
          interactive,
        );
      }),
    );
    expect(seen).toEqual([""]);
    expect(view.text()).toBe("inside\nnote");
  },
);

test("chrome bypasses a run matcher holding the end of the question", async () => {
  const stdin = ttyInput();
  const view = fixture(
    recordingRenderer({
      waitForWrite: (chunk) =>
        Effect.sync(() => {
          if (chunk === "Name: ") stdin.write("typed\n");
        }),
    }),
  );
  await Effect.runPromise(view.redaction.registerValues([": held-chrome-secret"]));
  const answers = await view.run(
    Effect.gen(function* () {
      const answers = yield* makeInteractionService({ stdin }).promptAll([question], interactive);
      yield* (yield* Renderer).output.stderr("held-chrome-secret");
      return answers;
    }).pipe(Effect.timeout("2 seconds")),
  );
  expect(answers).toEqual({ name: "typed" });
  expect(view.text()).toBe("Name: held-chrome-secret");
});

test.each(["driver", "session", "editor"] as const)(
  "cancellation joins a %s reader before delivering deferred run output",
  async (reader) => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    const events: string[] = [];
    const view = fixture(
      recordingRenderer({
        waitForWrite: () =>
          Effect.sync(() => {
            events.push("paint");
          }),
      }),
    );
    const service = makeInteractionService(
      readerDeps(
        reader,
        async (signal) => {
          signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
          started.resolve();
          await settle.promise;
          events.push(signal?.aborted === true ? "reader aborted" : "reader not aborted");
          throw new PromptCancelledError("Reader cancelled.");
        },
        async () => {
          events.push("session closed");
        },
      ),
    );

    await view.run(
      Effect.gen(function* () {
        const { output } = yield* Renderer;
        const prompt = yield* Effect.forkChild(
          service.promptAll([{ ...question, type: reader === "editor" ? "editor" : "text" }], interactive),
        );
        yield* Effect.promise(() => started.promise);
        yield* output.stderr("deferred\n");
        const cancel = yield* Effect.forkChild(Fiber.interrupt(prompt));
        try {
          yield* Effect.promise(() => aborted.promise).pipe(Effect.timeout("1 second"));
        } finally {
          settle.resolve();
        }
        yield* Fiber.join(cancel);
      }),
    );
    expect(events).toEqual(
      reader === "session" ? ["reader aborted", "session closed", "paint"] : ["reader aborted", "paint"],
    );
  },
);

test.each(["fiber-interrupt", "abort-signal"] as const)(
  "apps:init prompts share the invocation output barrier, redaction context, and join %s cancellation",
  async (cancelMode) => {
    const dir = await mkdtemp(join(tmpdir(), "lando-init-prompt-barrier-"));
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    const events: string[] = [];
    const controller = new AbortController();
    const view = fixture(
      recordingRenderer({
        waitForWrite: () =>
          Effect.sync(() => {
            events.push("paint");
          }),
      }),
    );
    const service = makeInteractionService(
      readerDeps("driver", async (signal) => {
        signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        await settle.promise;
        events.push(signal?.aborted === true ? "reader aborted" : "reader not aborted");
        throw new PromptCancelledError("Init prompt cancelled.");
      }),
    );

    try {
      await view.run(
        Effect.gen(function* () {
          yield* view.redaction.registerValues([canary], { match: "whole-token" });
          const { output } = yield* Renderer;
          const initFiber = yield* Effect.forkChild(
            initApp({
              cwd: dir,
              userDataRoot: join(dir, "data"),
              recipe: "lamp",
              nonInteractive: false,
              ...(cancelMode === "abort-signal" ? { signal: controller.signal } : {}),
              recipeTsConsent: recipeTsConsent.refuse("non-interactive"),
              privateFileAccess: ownerOnlyFileAccess,
            }).pipe(
              Effect.provideService(InteractionService, service),
              Effect.provideService(
                ProcessRunner,
                processRunnerFor(() => Effect.succeed({ exitCode: 0 })),
              ),
              Effect.provide(makeTestStateStore().layer),
            ),
          );
          yield* Effect.promise(() => started.promise);
          // Submit deferred narration containing a registered secret while the init prompt holds the barrier.
          yield* output.stderr(`${canary}\n`);
          yield* Effect.yieldNow;
          expect(events).toEqual([]);
          const cancel =
            cancelMode === "abort-signal"
              ? yield* Effect.sync(() => controller.abort()).pipe(
                  Effect.andThen(Effect.forkChild(Fiber.await(initFiber).pipe(Effect.asVoid))),
                )
              : yield* Effect.forkChild(Fiber.interrupt(initFiber));
          try {
            yield* Effect.promise(() => aborted.promise).pipe(Effect.timeout("1 second"));
          } finally {
            settle.resolve();
          }
          yield* Fiber.join(cancel);
        }),
      );
      expect(events).toEqual(["reader aborted", "paint"]);
      expect(view.text()).toBe("[redacted]\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("plugin:add trust prompt shares the invocation output barrier, redaction context, and joins cancellation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lando-plugin-prompt-barrier-"));
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const settle = Promise.withResolvers<void>();
  const events: string[] = [];
  const view = fixture(
    recordingRenderer({
      waitForWrite: () =>
        Effect.sync(() => {
          events.push("paint");
        }),
    }),
  );
  const service = makeInteractionService(
    readerDeps("driver", async (signal) => {
      signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
      started.resolve();
      await settle.promise;
      events.push(signal?.aborted === true ? "reader aborted" : "reader not aborted");
      throw new PromptCancelledError("Plugin trust prompt cancelled.");
    }),
  );

  try {
    const bytes = await new Bun.Archive(
      {
        "package/package.json": JSON.stringify({
          name: "@scope/barrier-plugin",
          version: "1.0.0",
          scripts: { postinstall: "true" },
          landoPlugin: { name: "@scope/barrier-plugin", version: "1.0.0", api: 4, entry: "index.js" },
        }),
        "package/index.js": "export {};\n",
      },
      { compress: "gzip" },
    ).bytes();
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const npmRegistry: NpmRegistryTransport = {
      registryFor: () => "https://registry.example/",
      packument: async () => ({
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": { dist: { tarball: "https://registry.example/pkg.tgz", integrity } },
        },
      }),
      tarball: async () => bytes,
    };

    await view.run(
      Effect.gen(function* () {
        yield* view.redaction.registerValues([canary], { match: "whole-token" });
        const { output } = yield* Renderer;
        const addFiber = yield* Effect.forkChild(
          pluginAdd({
            spec: "@scope/barrier-plugin",
            npmRegistry,
            userDataRoot: join(dir, "data"),
          }).pipe(
            Effect.provideService(InteractionService, service),
            Effect.provideService(
              ConfigService,
              ConfigService.of({
                get: () => Effect.succeed(undefined as never),
                getEffective: () => Effect.succeed({} as never),
                load: Effect.succeed({} as never),
              } as never),
            ),
            Effect.provideService(PluginTrustStore, makePluginTrustStore(join(dir, "trust.yml"))),
            Effect.provideService(
              ProcessRunner,
              processRunnerFor(() => Effect.succeed({ exitCode: 0 })),
            ),
            Effect.provide(makeTestStateStore().layer),
          ),
        );
        yield* Effect.promise(() => started.promise);
        yield* output.stderr(`${canary}\n`);
        yield* Effect.yieldNow;
        expect(events).toEqual([]);
        const cancel = yield* Effect.forkChild(Fiber.interrupt(addFiber));
        try {
          yield* Effect.promise(() => aborted.promise).pipe(Effect.timeout("1 second"));
        } finally {
          settle.resolve();
        }
        yield* Fiber.join(cancel);
      }),
    );
    expect(events).toEqual(["reader aborted", "paint"]);
    expect(view.text()).toBe("[redacted]\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
