import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoRuntime } from "@lando/core";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { makePlainRenderer } from "@lando/renderer/runtime";
import { InteractionService, PathsService, Renderer, StateStore } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import * as TelemetryLayer from "@lando/telemetry/service";
import { type TelemetryRecord, TelemetrySinks } from "@lando/telemetry/service";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type { TemplateCaller } from "../../src/cli/templates/capabilities.ts";
import { acquire, locate, plan } from "../../src/cli/templates/pipeline.ts";
import { planPluginFiles, publishPluginFiles } from "../../src/cli/templates/plugin.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context.ts";
import { makeTestSecretStore } from "../../src/testing/secret-store.ts";
import { createSourceKit } from "../plugins/fixtures/authoring-kit-fixture.ts";

const roots: string[] = [];

const fixture = async (manifest: string, files: Record<string, string> = { "readme.md": "hello\n" }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-template-pipeline-")));
  roots.push(root);
  const starter = join(root, "starter");
  await mkdir(join(starter, "files"), { recursive: true });
  await Bun.write(join(starter, "template.yml"), manifest);
  for (const [path, content] of Object.entries(files)) await Bun.write(join(starter, "files", path), content);
  return { root, starter };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const planLocal = (root: string, ref: string) => {
  const paths = makeLandoPaths({ userDataRoot: join(root, "data") });
  const client = HttpClient.make(() =>
    Effect.die(new Error("Unexpected HTTP request during a local template plan.")),
  );
  return Effect.gen(function* () {
    const access = yield* PrivateFileAccessService;
    const stateStore = makeStateStore({ privateFileAccess: access, roots: paths.roots });
    return yield* Effect.gen(function* () {
      const located = yield* locate({
        operation: "create",
        commandId: "apps:create",
        caller: "native-cli",
        ref,
        indexUrl: undefined,
        exportCheckpoint: false,
      });
      const acquired = yield* acquire(located, { cwd: root, home: root, describing: false });
      const input = {
        mode: "new" as const,
        destination: "site",
        name: undefined,
        picked: false,
        answers: {},
        interaction: { noPrompt: true, mode: "non-interactive" as const, yes: true },
        approval: { yes: true, trust: false },
        dryRun: false,
      };
      return yield* plan(acquired, input);
    }).pipe(
      Effect.provideService(PathsService, paths),
      Effect.provideService(StateStore, stateStore),
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(InteractionService, makeInteractionService()),
      Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
      Effect.provideService(Renderer, makePlainRenderer(createBufferedRendererIO())),
    );
  }).pipe(Effect.provide(PrivateFileAccessService.layer), Effect.scoped);
};

const manifest = (id: string, extra = "") =>
  `id: ${id}\ntitle: ${id}\ndescription: ${id} template\nversion: 1.0.0\n${extra}`;

test("drives locate, acquire and plan for a local template without CLI input", async () => {
  const { root, starter } = await fixture(manifest("demo"));
  const run = await Effect.runPromise(planLocal(root, starter));
  expect(run.dryRun).toBe(false);
  expect(run.planned).toMatchObject({
    status: "planned",
    template: { id: "demo" },
    source: { kind: "local" },
    mode: "new",
  });
  expect(run.planned.files.map(({ path }) => path)).toEqual(["readme.md"]);
  expect(run.planned.destination).toBe(join(root, "site"));
});

test("refuses remote create for an embedded caller at locate", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      locate({
        operation: "create",
        commandId: "apps:create",
        caller: "embedded",
        ref: "https://example.test/starter.git",
        indexUrl: undefined,
        exportCheckpoint: false,
      }),
    ).pipe(Effect.provide(layerAt(makeLandoPaths().roots))),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplateConsentRequiredError", reason: "caller-not-authorized" },
  });
});

test("a local template named plugin uses ordinary file publication", async () => {
  const { root, starter } = await fixture(manifest("plugin"));
  const run = await Effect.runPromise(planLocal(root, starter));
  expect(run.planned.files.map(({ path }) => path)).toEqual(["readme.md"]);
  expect(run.planned.messages).toEqual([]);
});

test("a local template extending a plugin-named parent uses ordinary file publication", async () => {
  const { root } = await fixture(manifest("unused"));
  const child = join(root, "child");
  const parent = join(child, "plugin");
  await mkdir(join(child, "files"), { recursive: true });
  await mkdir(join(parent, "files"), { recursive: true });
  await Bun.write(join(parent, "template.yml"), manifest("plugin"));
  await Bun.write(join(parent, "files", "parent.md"), "parent\n");
  await Bun.write(join(child, "template.yml"), manifest("child", "extends: ./plugin\n"));
  await Bun.write(join(child, "files", "readme.md"), "hello\n");
  const run = await Effect.runPromise(planLocal(root, child));
  expect(run.planned.template.id).toBe("child");
  expect(run.planned.files.map(({ path }) => path)).toContain("readme.md");
  expect(run.planned.messages).toEqual([]);
});

const applyWithTelemetry = (input: {
  readonly root: string;
  readonly ref: string;
  readonly destination: string;
  readonly caller: TemplateCaller;
  readonly answers?: Readonly<Record<string, string>>;
  readonly pluginAuthoringKit?: ReturnType<typeof createSourceKit>["source"];
}) => {
  const records: TelemetryRecord[] = [];
  const telemetry = TelemetryLayer.layer(true).pipe(
    Layer.provide(
      Layer.succeed(TelemetrySinks, [
        {
          id: "capture",
          record: (event, data) =>
            Effect.sync(() => {
              records.push({ event, data });
            }),
        },
      ]),
    ),
  );
  const client = HttpClient.make(() =>
    Effect.die(new Error("Unexpected HTTP request during a local/bundled template apply.")),
  );
  const runtime = Layer.mergeAll(
    makeLandoRuntime({
      bootstrap: "plugins",
      cwd: input.root,
      plugins: { policy: "bundled-only" },
      telemetry: true,
    }),
    telemetry,
    Layer.succeed(HttpClient.HttpClient, client),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const located = yield* locate({
        operation: "create",
        commandId: "apps:create",
        caller: input.caller,
        ref: input.ref,
        indexUrl: undefined,
        exportCheckpoint: false,
      });
      const acquired = yield* acquire(located, { cwd: input.root, home: input.root, describing: false });
      const run = yield* plan(acquired, {
        mode: "new",
        destination: input.destination,
        name: undefined,
        picked: false,
        answers: input.answers ?? {},
        interaction: { noPrompt: true, mode: "non-interactive", yes: true },
        approval: { yes: true, trust: false },
        dryRun: false,
        ...(input.pluginAuthoringKit === undefined ? {} : { pluginAuthoringKit: input.pluginAuthoringKit }),
      });
      const created = yield* run.apply;
      return { created, records };
    }).pipe(
      Effect.provide(runtime),
      Effect.provideService(CliInvocation, {
        ...processInvocationContext(),
        cwd: input.root,
        env: {
          PATH: process.env.PATH,
          LANDO_PROVIDER: "no-such-provider",
          LANDO_USER_CONF_ROOT: join(input.root, "conf"),
          LANDO_USER_CACHE_ROOT: join(input.root, "cache"),
          LANDO_USER_DATA_ROOT: join(input.root, "data"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(input.root, "system"),
        },
      }),
      Effect.scoped,
    ),
  );
};

test("pipeline records files stepKind for fresh bundled plugin create and empty stepKinds on recovery", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-template-pipeline-")));
  roots.push(root);
  const kit = createSourceKit();
  const answers = {
    package: "@acme/lando-plugin-telemetry",
    variant: "bare",
    cspace: "acme",
    description: "Telemetry plugin",
  };

  const fresh = await applyWithTelemetry({
    root,
    ref: "plugin",
    destination: "fresh-plugin",
    caller: "native-cli",
    answers,
    pluginAuthoringKit: kit.source,
  });
  expect(fresh.created.status).toBe("created");
  expect(fresh.records).toEqual([
    {
      event: "template-completion",
      data: { sourceKind: "bundled", stepKinds: ["files"], outcome: "success", templateId: "plugin" },
    },
  ]);

  const gitignore = await readFile(join(root, "fresh-plugin", ".gitignore"));
  const interrupted = join(root, "recovered-plugin");
  const paths = makeLandoPaths({ userDataRoot: join(root, "data") });
  const planned = await Effect.runPromise(
    planPluginFiles(
      {
        template: { id: "plugin", version: "0.1.0" },
        destination: { path: interrupted, name: "recovered-plugin" },
        host: { os: process.platform, arch: process.arch },
        instance: "recovered-plugin",
        mode: "new",
        project: {},
        values: {},
        answers,
      },
      [{ path: ".gitignore", content: new Uint8Array(gitignore), action: "copy" }],
      kit.source,
    ),
  );
  const stopped = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      return yield* publishPluginFiles(interrupted, planned, (point, index) =>
        point === "after-mutation" && index === planned.outputs.length
          ? Effect.fail("inert process-stop checkpoint")
          : Effect.void,
      ).pipe(
        Effect.provideService(PathsService, paths),
        Effect.provideService(StateStore, makeStateStore({ privateFileAccess: access, roots: paths.roots })),
      );
    }).pipe(Effect.provide(PrivateFileAccessService.layer)),
  );
  expect(stopped._tag).toBe("Failure");

  const recovered = await applyWithTelemetry({
    root,
    ref: "plugin",
    destination: "recovered-plugin",
    caller: "native-cli",
    answers,
    pluginAuthoringKit: kit.source,
  });
  expect(recovered.created.status).toBe("created");
  expect(recovered.records).toEqual([
    {
      event: "template-completion",
      data: { sourceKind: "bundled", stepKinds: [], outcome: "success", templateId: "plugin" },
    },
  ]);
}, 30_000);

test("embedded caller emits no template completion telemetry even when telemetry is enabled", async () => {
  const { root, starter } = await fixture(manifest("demo"));
  const result = await applyWithTelemetry({
    root,
    ref: starter,
    destination: "embedded-site",
    caller: "embedded",
  });
  expect(result.created.status).toBe("created");
  expect(result.records).toEqual([]);
});
