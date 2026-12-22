import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { makePlainRenderer } from "@lando/renderer/runtime";
import { InteractionService, PathsService, Renderer, StateStore } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { acquire, locate, plan } from "../../src/cli/templates/pipeline.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";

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
