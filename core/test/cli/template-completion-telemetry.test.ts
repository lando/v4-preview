import { expect, spyOn, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { listBundledTemplates } from "@lando/scaffold/bundled-templates";
import { EventError } from "@lando/sdk/errors";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { BUNDLED_TELEMETRY_TEMPLATE_IDS } from "@lando/telemetry/inventory";
import * as TelemetryLayer from "@lando/telemetry/service";
import { type TelemetryRecord, TelemetrySinks } from "@lando/telemetry/service";
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { runCli } from "../../src/cli/index";
import { observeTemplatePublication } from "../../src/cli/templates/lifecycle";
import { makeTestEventService } from "../../src/testing/test-runtime-events";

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

// A local template can use a packaged ID, but that does not make it bundled.
const LOCAL_METADATA =
  "id: drupal-module\ntitle: Synthetic local title\ndescription: Synthetic local description\nversion: 1.0.0\n";

const withCliTelemetryFixture = async (
  body: (fixture: {
    readonly root: string;
    readonly manifest: string;
    readonly records: TelemetryRecord[];
    readonly transport: ReturnType<typeof spyOn<typeof TelemetryLayer, "layer">>;
    readonly invoke: (
      enabled: boolean,
      ...argv: string[]
    ) => Promise<{ readonly exit: number; readonly io: ReturnType<typeof createBufferedRendererIO> }>;
    readonly run: (enabled: boolean, ...argv: string[]) => Promise<void>;
  }) => Promise<void>,
  events?: typeof EventService.Service,
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-template-telemetry-"));
  const conf = join(root, "conf");
  const manifest = join(root, "fixture", "template.yml");
  const { records, sinks } = captureSink();
  const makeTransport = TelemetryLayer.layer;
  // Supply only the sink dependency. CLI bootstrap still chooses the effective policy.
  const transport = spyOn(TelemetryLayer, "layer").mockImplementation((enabled, options) =>
    makeTransport(enabled, options).pipe(Layer.provide(sinks)),
  );
  try {
    await mkdir(conf);
    await mkdir(join(root, "fixture", "files"), { recursive: true });
    await writeFile(manifest, LOCAL_METADATA);
    await writeFile(join(root, "fixture", "files", "private-seed.txt"), "synthetic fixture content");
    const invoke = async (enabled: boolean, ...argv: string[]) => {
      await writeFile(join(conf, "config.yml"), `telemetry:\n  enabled: ${enabled}\n`);
      const io = createBufferedRendererIO({ stdin: "" });
      let exit = 0;
      await runCli({
        argv: [...argv, "--format=json"],
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context: {
          cwd: root,
          ...(events ? { serviceLayers: [Layer.succeed(EventService, events)] } : {}),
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
      return { exit, io };
    };
    const run = async (enabled: boolean, ...argv: string[]) => {
      const { exit, io } = await invoke(enabled, ...argv);
      expect(exit, io.stdout() + io.stderr()).toBe(0);
    };
    await body({ root, manifest, records, transport, invoke, run });
  } finally {
    transport.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
};

test("read-only template commands and local policy refusal emit no completion telemetry", async () => {
  await withCliTelemetryFixture(async ({ root, manifest, records, invoke, run }) => {
    await run(true, "create", "./fixture", "--describe");
    await run(true, "create", "./fixture", "preview", "--dry-run");
    await run(true, "templates:validate", "./fixture", "validated");
    await expect(lstat(join(root, "preview"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(root, "validated"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(records).toEqual([]);

    await writeFile(
      manifest,
      `${LOCAL_METADATA}lando:\n  fragment:\n    toolingDefaults:\n      service: ":host"\n`,
    );
    const refused = await invoke(true, "create", "./fixture", "refused-result");
    expect(refused.exit, refused.io.stdout() + refused.io.stderr()).toBe(1);
    expect(JSON.parse(refused.io.stdout())).toMatchObject({
      error: { _tag: "TemplatePolicyError" },
    });
    await expect(lstat(join(root, "refused-result"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(records).toEqual([]);
  });
});

test("a run veto skips publication telemetry and a post-run failure preserves committed output", async () => {
  const recorded: LandoEvent[] = [];
  const service = makeTestEventService(recorded);
  let veto = true;
  await withCliTelemetryFixture(
    async ({ root, records, invoke, run }) => {
      const blocked = await invoke(true, "create", "./fixture", "blocked");
      expect(blocked.exit).toBe(1);
      expect(JSON.parse(blocked.io.stdout()).error).toMatchObject({
        _tag: "EventError",
        event: "pre-template-run",
      });
      await expect(lstat(join(root, "blocked"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(records).toEqual([]);
      veto = false;
      await run(true, "create", "./fixture", "committed");
      expect(await readFile(join(root, "committed", "private-seed.txt"), "utf8")).toBe(
        "synthetic fixture content",
      );
      expect(records).toEqual([
        {
          event: "template-completion",
          data: { sourceKind: "local", stepKinds: ["files"], outcome: "success" },
        },
      ]);
      expect(
        recorded.filter((event) => event._tag === "post-template-run").map((event) => event.outcome),
      ).toEqual(["failure", "success"]);
    },
    {
      ...service,
      publish: (event) => {
        const delivered = service.publish(event);
        if (event._tag !== "post-template-run" && !(veto && event._tag === "pre-template-run"))
          return delivered;
        return delivered.pipe(
          Effect.andThen(
            Effect.fail(
              new EventError({
                event: event._tag,
                message: "Fixture rejection.",
                remediation: "Disable the fixture subscriber.",
              }),
            ),
          ),
        );
      },
    },
  );
});

test("native create sends only coarse completion data through the opted-in transport", async () => {
  await withCliTelemetryFixture(async ({ root, manifest, records, run }) => {
    await run(true, "create", "./fixture", "local-result");
    expect(await readFile(join(root, "local-result", "private-seed.txt"), "utf8")).toBe(
      "synthetic fixture content",
    );
    await run(true, "create", "drupal-module", "bundled-result", "--answer", "project=synthetic_answer");
    await run(true, "create", "rails", "rails-result");
    expect(await Bun.file(join(root, "rails-result", "Gemfile")).exists()).toBe(true);
    expect(await Bun.file(join(root, "rails-result", ".lando.yml")).exists()).toBe(true);

    await writeFile(manifest, `${LOCAL_METADATA}lando:\n  fragment:\n    agentEnv:\n      enabled: false\n`);
    await run(true, "create", "./fixture", "composed-result");
    expect(await readFile(join(root, "composed-result", ".lando", "composed-result.yml"), "utf8")).toBe(
      "agentEnv:\n  enabled: false\n",
    );
    expect(await readFile(join(root, "composed-result", "private-seed.txt"), "utf8")).toBe(
      "synthetic fixture content",
    );

    const skippedFiles = 'steps:\n  - files: {}\n    when: "{{ false }}"\n';
    await writeFile(
      manifest,
      `${LOCAL_METADATA}${skippedFiles}lando:\n  fragment:\n    agentEnv:\n      enabled: false\n`,
    );
    await run(true, "create", "./fixture", "fragment-result");
    expect(await readFile(join(root, "fragment-result", ".lando", "fragment-result.yml"), "utf8")).toBe(
      "agentEnv:\n  enabled: false\n",
    );
    expect(await Bun.file(join(root, "fragment-result", "private-seed.txt")).exists()).toBe(false);

    await writeFile(
      manifest,
      `${LOCAL_METADATA}${skippedFiles}lando:\n  recipe: node-api\n  options:\n    framework: fastify\n    database: none\n`,
    );
    await run(true, "create", "./fixture", "recipe-result");
    expect(await readFile(join(root, "recipe-result", ".lando.yml"), "utf8")).toContain("recipeId: node-api");
    expect(await Bun.file(join(root, "recipe-result", "private-seed.txt")).exists()).toBe(false);

    await writeFile(manifest, `${LOCAL_METADATA}${skippedFiles}`);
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
        data: {
          sourceKind: "bundled",
          stepKinds: ["files", "lando"],
          outcome: "success",
          templateId: "rails",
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
      {
        event: "template-completion",
        data: { sourceKind: "local", stepKinds: ["lando"], outcome: "success" },
      },
      { event: "template-completion", data: { sourceKind: "local", stepKinds: [], outcome: "success" } },
    ]);
  });
});

test("disabled telemetry writes files without recording completion events", async () => {
  await withCliTelemetryFixture(async ({ root, records, transport, run }) => {
    await run(false, "create", "./fixture", "disabled-result");
    expect(transport.mock.calls).toContainEqual([false]);
    expect(await readFile(join(root, "disabled-result", "private-seed.txt"), "utf8")).toBe(
      "synthetic fixture content",
    );
    expect(records).toEqual([]);
  });
});

test("a failed publication retains its error and records only the coarse outcome", async () => {
  const { records, sinks } = captureSink();
  const error = new Error("synthetic path and content details");
  const exit = await Effect.runPromise(
    observeTemplatePublication({ sourceKind: "git" }, Effect.fail(error)).pipe(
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
      const fiber = yield* Effect.forkChild(observeTemplatePublication({ sourceKind: "index" }, publish));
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
          Effect.succeed(["files"] as const),
        );
        expect(result).toEqual(["files"]);
        yield* Deferred.await(started);
        expect(yield* Deferred.isDone(release)).toBe(false);
        yield* Deferred.succeed(release, undefined);
      }).pipe(Effect.timeout("1 second"), Effect.provide(transport));
    }),
  );
});

test("bundled template telemetry allowlist covers every packaged template", () => {
  expect(
    listBundledTemplates()
      .map(({ id }) => id)
      .sort(),
  ).toEqual([...BUNDLED_TELEMETRY_TEMPLATE_IDS].sort());
});
