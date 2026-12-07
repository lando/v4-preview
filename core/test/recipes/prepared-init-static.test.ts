import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installEngineComposition } from "@lando/engine/composition";
import { plugin } from "@lando/lando4";
import type { RecipeFile } from "@lando/sdk/schema";
import { landoTemplateEngine } from "@lando/sdk/template";
import { Effect, Result } from "effect";
import { prepareRecipeInit } from "../../src/recipes/prepared-init.ts";
import { baseEngineCompositionInputs } from "../../src/runtime/engine-composition.ts";
import { compileTestSource, testSource } from "./fixtures/prepared-source.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const fixture = async (content: Uint8Array) => {
  const root = await mkdtemp(join(tmpdir(), "prepared-static-"));
  roots.push(root);
  await Bun.write(join(root, "asset"), content);
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: {
        required: { type: { kind: "string" } },
        enabled: { type: { kind: "boolean" }, default: false },
      },
      files: [{ src: "asset", dest: "asset" }],
    },
    root,
  );
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  return {
    root,
    request: { compiled, appRoot: join(root, "app"), appName: "café", answers: {}, encoder: await loader() },
  };
};

const invalidFiles = [
  [{ src: "asset", dest: "../escape" }],
  [{ src: "asset", dest: ".lando.yml" }],
  [{ src: "asset", dest: ".lando.ts" }],
  [{ src: "asset", dest: ".lando.yml/child" }],
  [{ src: "asset", dest: ".lando.ts/child" }],
  [
    { src: "asset", dest: "dir" },
    { src: "asset", dest: "nested/../dir/file" },
  ],
  [
    { src: "asset", dest: "dir/file" },
    { src: "asset", dest: "dir" },
  ],
  [{ src: "asset", dest: "asset", mode: "08" }],
  [{ src: "asset", dest: "asset", mode: "1777" }],
  [
    { src: "asset", dest: "asset" },
    { src: "asset", dest: "nested/../asset" },
  ],
] satisfies readonly (readonly RecipeFile[])[];

test("rejects an output symlink beneath the canonical app root", async () => {
  const f = await fixture(new Uint8Array([1]));
  const outside = join(f.root, "outside");
  await mkdir(outside);
  await mkdir(f.request.appRoot);
  await symlink(outside, join(f.request.appRoot, "linked"), "junction");
  const observed = f.request.compiled.files[0];
  if (observed === undefined) throw new Error("Missing observed fixture file");
  const result = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        ...f.request,
        answers: { required: "ok" },
        compiled: {
          ...f.request.compiled,
          files: [{ ...observed, value: { src: "asset", dest: "linked/file" } }],
        },
      }),
    ),
  );
  expect(Result.isFailure(result) && result.failure).toMatchObject({ stage: "validate" });
  expect(await readdir(outside)).toEqual([]);
  expect(await readdir(f.request.appRoot)).toEqual(["linked"]);
});

test.each(invalidFiles)(
  "rejects invalid static files before returning missing answers: %j",
  async (...files) => {
    // Given a compiled observation and an unanswered required option.
    const f = await fixture(new Uint8Array([0xff]));
    const observed = f.request.compiled.files[0];
    if (observed === undefined) throw new Error("Missing observed fixture file");
    // When preparation receives an invalid static declaration.
    const result = await Effect.runPromise(
      Effect.result(
        prepareRecipeInit({
          ...f.request,
          compiled: { ...f.request.compiled, files: files.map((value) => ({ ...observed, value })) },
        }),
      ),
    );
    // Then static validation fails rather than reporting readiness or creating output.
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "RecipeInitBlockedError",
      stage: "validate",
    });
    expect(await readdir(f.root)).toEqual(["asset"]);
  },
);

test.each([{ enabled: "false" }, { unknown: "answer" }])(
  "rejects invalid supplied answers while another answer is missing: %j",
  async (answers) => {
    // Given
    const f = await fixture(new Uint8Array([0xff]));
    // When
    const result = await Effect.runPromise(Effect.result(prepareRecipeInit({ ...f.request, answers })));
    // Then
    expect(Result.isFailure(result) && result.failure).toMatchObject({ stage: "validate" });
  },
);

test("previews rendered byte lengths while keeping prepared and observed bytes isolated", async () => {
  // Given
  const original = new TextEncoder().encode("\uFEFF{{ app.name }}\r\n");
  const f = await fixture(original);
  await Bun.write(join(f.root, "asset.tmpl"), original);
  const compiled = await compileTestSource(
    { ...testSource, files: [{ src: "asset.tmpl", dest: "bin/run", mode: "0755" }] },
    f.root,
  );
  // When
  const prepared = await Effect.runPromise(prepareRecipeInit({ ...f.request, compiled }));
  if (prepared.status !== "ready") throw new Error("Unexpected missing answers");
  const output = prepared.outputs[1];
  if (output === undefined) throw new Error("Missing prepared fixture file");
  output.content.fill(0);
  compiled.files[0]?.content.fill(0);
  // Then
  expect(output.content).toEqual(new TextEncoder().encode("\uFEFFcafé\r\n"));
  expect(prepared.preview.outputs[1]).toMatchObject({ destination: "bin/run", mode: 0o755, bytes: 10 });
  expect(compiled.files[0]?.content).toEqual(original);
  expect((await readdir(f.root)).sort()).toEqual(["asset", "asset.tmpl"]);
});

test.each([
  [new Uint8Array([0xff]), "not valid UTF-8"],
  [new TextEncoder().encode("{{ if options.required }}"), "compilation failed"],
] as const)("validates unconditional template bytes before asking for answers", async (bytes, reason) => {
  const f = await fixture(bytes);
  await Bun.write(join(f.root, "asset.tmpl"), bytes);
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: { required: { type: { kind: "string" } } },
      files: [{ src: "asset.tmpl", dest: "asset" }],
    },
    f.root,
  );
  const result = await Effect.runPromise(Effect.result(prepareRecipeInit({ ...f.request, compiled })));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure.message).toContain(reason);
});

test("does not compile an inactive marked support template", async () => {
  const f = await fixture(new Uint8Array([0xff]));
  await Bun.write(join(f.root, "asset.tmpl"), new Uint8Array([0xff]));
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: { enabled: { type: { kind: "boolean" }, default: false } },
      files: [{ src: "asset.tmpl", dest: "asset", when: "options.enabled" }],
    },
    f.root,
  );
  const prepared = await Effect.runPromise(prepareRecipeInit({ ...f.request, compiled }));
  expect(prepared.status).toBe("ready");
  if (prepared.status === "ready")
    expect(prepared.outputs.map((file) => file.destination)).toEqual([".lando.yml"]);
  const active = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        ...f.request,
        compiled,
        answers: { enabled: true },
      }),
    ),
  );
  expect(Result.isFailure(active) && active.failure.message).toContain("not valid UTF-8");
});

test("uses the registered whole-file engine for a custom support suffix", async () => {
  const bytes = new TextEncoder().encode("Hello {{ app.name }}");
  const f = await fixture(bytes);
  await Bun.write(join(f.root, "asset.recipe-fixture"), bytes);
  const compiled = await compileTestSource(
    { ...testSource, files: [{ src: "asset.recipe-fixture", dest: "out.recipe-fixture" }] },
    f.root,
  );
  const engine = { ...landoTemplateEngine, id: "recipe-fixture", extensions: [".recipe-fixture"] };
  const contribution = { ...plugin, templateEngines: new Map([[engine.id, engine]]) };
  const current = globalThis.__landoEngineCompositionInputs ?? baseEngineCompositionInputs;
  try {
    installEngineComposition({
      ...current,
      landofileRuntimeInputs: {
        ...current.landofileRuntimeInputs,
        templates: { modules: [contribution] },
      },
    });
    const prepared = await Effect.runPromise(prepareRecipeInit({ ...f.request, compiled }));
    if (prepared.status !== "ready") throw new Error("Unexpected missing answers");
    expect(prepared.outputs[1]?.destination).toBe("out");
    expect(new TextDecoder().decode(prepared.outputs[1]?.content)).toBe("Hello café");
  } finally {
    installEngineComposition(current);
  }
});

test("rejects undeclared secret answers before reporting missing required options", async () => {
  const f = await fixture(new Uint8Array([0xff]));
  const orphan = "inert-secret-answer";
  const result = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        ...f.request,
        secretAnswers: { unknown: orphan },
      }),
    ),
  );
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "RecipeInitBlockedError",
    stage: "secret-prompts",
  });
  expect(JSON.stringify(result)).not.toContain(orphan);
});
