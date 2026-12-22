import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import * as TelemetryLayer from "@lando/telemetry/service";
import { type TelemetryRecord, TelemetrySinks } from "@lando/telemetry/service";
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { runCli } from "../../src/cli/index";
import { observeTemplatePublication } from "../../src/cli/templates/lifecycle";

const captureSink = () => {
  const records: TelemetryRecord[] = [];
  const sinks = Layer.succeed(TelemetrySinks, [
    {
      id: "capture",
      record: (event, data) =>
        Effect.sync(() => {
          records.push({ event, data });
        }),
    },
  ]);
  return { records, sinks };
};

test("native create sends only coarse completion data through the opted-in transport", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-template-telemetry-"));
  const conf = join(root, "conf");
  const { records, sinks } = captureSink();
  const makeTransport = TelemetryLayer.layer;
  // Supply only the sink dependency. CLI bootstrap still chooses the effective policy.
  const transport = spyOn(TelemetryLayer, "layer").mockImplementation((enabled, options) =>
    makeTransport(enabled, options).pipe(Layer.provide(sinks)),
  );
  try {
    await mkdir(conf);
    await mkdir(join(root, "fixture", "files"), { recursive: true });
    // A local template can use a packaged ID, but that does not make it bundled.
    const manifest = join(root, "fixture", "template.yml");
    const metadata =
      "id: drupal-module\ntitle: Synthetic local title\ndescription: Synthetic local description\nversion: 1.0.0\n";
    await writeFile(manifest, metadata);
    await writeFile(join(root, "fixture", "files", "private-seed.txt"), "synthetic fixture content");
    const run = async (enabled: boolean, ...argv: string[]) => {
      await writeFile(join(conf, "config.yml"), `telemetry:\n  enabled: ${enabled}\n`);
      const io = createBufferedRendererIO({ stdin: "" });
      let exit = 0;
      await runCli({
        argv: [...argv, "--format=json"],
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context: {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            LANDO_PROVIDER: "no-such-provider",
            LANDO_USER_CONF_ROOT: conf,
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_USER_DATA_ROOT: join(root, "data"),
            LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
          },
          io,
          setExitCode: (code) => {
            exit = code;
          },
        },
      });
      expect(exit, io.stdout() + io.stderr()).toBe(0);
    };

    await run(true, "create", "./fixture", "preview", "--dry-run");
    expect(records).toEqual([]);
    await run(true, "create", "./fixture", "local-result");
    expect(await readFile(join(root, "local-result", "private-seed.txt"), "utf8")).toBe(
      "synthetic fixture content",
    );
    await run(true, "create", "drupal-module", "bundled-result", "--answer", "project=synthetic_answer");
    await writeFile(manifest, `${metadata}lando:\n  fragment:\n    agentEnv: false\n`);
    await run(true, "create", "./fixture", "composed-result");
    expect(await readFile(join(root, "composed-result", ".lando", "composed-result.yml"), "utf8")).toBe(
      "agentEnv: false\n",
    );
    expect(await readFile(join(root, "composed-result", "private-seed.txt"), "utf8")).toBe(
      "synthetic fixture content",
    );
    const skippedFiles = 'steps:\n  - files: {}\n    when: "{{ false }}"\n';
    await writeFile(manifest, `${metadata}${skippedFiles}lando:\n  fragment:\n    agentEnv: false\n`);
    await run(true, "create", "./fixture", "fragment-result");
    expect(await readFile(join(root, "fragment-result", ".lando", "fragment-result.yml"), "utf8")).toBe(
      "agentEnv: false\n",
    );
    expect(await Bun.file(join(root, "fragment-result", "private-seed.txt")).exists()).toBe(false);
    await writeFile(manifest, `${metadata}${skippedFiles}`);
    await run(true, "create", "./fixture", "no-op-result");
    expect(await Bun.file(join(root, "no-op-result", "private-seed.txt")).exists()).toBe(false);
    expect(records).toEqual([
      {
        event: "template-completion",
        data: { sourceKind: "local", stepKinds: ["files"], outcome: "success" },
      },
      {
        event: "template-completion",
        data: {
          sourceKind: "bundled",
          stepKinds: ["files"],
          outcome: "success",
          templateId: "drupal-module",
        },
      },
      {
        event: "template-completion",
        data: { sourceKind: "local", stepKinds: ["files", "lando"], outcome: "success" },
      },
      {
        event: "template-completion",
        data: { sourceKind: "local", stepKinds: ["lando"], outcome: "success" },
      },
      { event: "template-completion", data: { sourceKind: "local", stepKinds: [], outcome: "success" } },
    ]);
    await writeFile(manifest, metadata);
    records.length = 0;
    transport.mockClear();
    await run(false, "create", "./fixture", "disabled-result");
    expect(transport.mock.calls).toContainEqual([false]);
    expect(await readFile(join(root, "disabled-result", "private-seed.txt"), "utf8")).toBe(
      "synthetic fixture content",
    );
    expect(records).toEqual([]);
  } finally {
    transport.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed publication retains its error and records only the coarse outcome", async () => {
  const { records, sinks } = captureSink();
  const error = new Error("synthetic path and content details");
  const exit = await Effect.runPromise(
    observeTemplatePublication({ sourceKind: "git" }, Effect.fail(error), ["files"]).pipe(
      Effect.provide(TelemetryLayer.layer(true).pipe(Layer.provide(sinks))),
      Effect.exit,
    ),
  );
  expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBe(error);
  expect(records).toEqual([
    { event: "template-completion", data: { sourceKind: "git", stepKinds: [], outcome: "failure" } },
  ]);
});

test("an interrupted publication preserves interruption and reports one terminal outcome", async () => {
  const { records, sinks } = captureSink();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const publish = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
      const fiber = yield* Effect.forkChild(
        observeTemplatePublication({ sourceKind: "index" }, publish, ["files"]),
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }).pipe(
      Effect.timeout("2 seconds"),
      Effect.provide(TelemetryLayer.layer(true).pipe(Layer.provide(sinks))),
    ),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(records).toEqual([
    { event: "template-completion", data: { sourceKind: "index", stepKinds: [], outcome: "interrupted" } },
  ]);
});

test("publication returns before a captured sink is released", async () => {
  const publication = { committed: true };
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const sinks = Layer.succeed(TelemetrySinks, [
        {
          id: "blocked-capture",
          record: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        },
      ]);
      const transport = TelemetryLayer.layer(true).pipe(Layer.provide(sinks));
      yield* Effect.gen(function* () {
        const result = yield* observeTemplatePublication(
          { sourceKind: "local" },
          Effect.succeed(publication),
          ["files"],
        );
        expect(result).toBe(publication);
        yield* Deferred.await(started);
        expect(yield* Deferred.isDone(release)).toBe(false);
        yield* Deferred.succeed(release, undefined);
      }).pipe(Effect.timeout("1 second"), Effect.provide(transport));
    }),
  );
});
