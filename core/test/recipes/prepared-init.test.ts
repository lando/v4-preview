import { afterEach, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plugin } from "@lando/lando4";
import { Effect, Result } from "effect";
import { recipeAssetDigest } from "../../src/recipes/builtin/snapshot-asset.ts";
import { prepareRecipeInit } from "../../src/recipes/prepared-init.ts";
import { runRecipeInitPipeline } from "../_support/recipe-pipeline.ts";
import { compileTestSource, prepareTestSource, testSource } from "./fixtures/prepared-source.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "recipe-prepared-"));
  roots.push(root);
  const sourceRoot = join(root, "source");
  await mkdir(sourceRoot);
  const binary = new Uint8Array([0, 255, 128, 7]);
  await Bun.write(join(sourceRoot, "binary"), binary);
  await Bun.write(join(sourceRoot, "template.tmpl"), "\uFEFF{{ app.name }}\n");
  const source = {
    ...testSource,
    files: [
      { src: "binary", dest: "assets/raw.bin" },
      { src: "template.tmpl", dest: "bin/run", mode: "0755" },
    ],
    messages: [{ text: "ready" }],
  };
  return {
    root,
    sourceRoot,
    source,
    binary,
    appRoot: join(root, "destination"),
  };
};

test("preparation is read-only and publishes exactly its frozen bytes and modes in one receipt", async () => {
  // Given
  const f = await fixture();
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  const before = await readdir(f.root);
  await Bun.write(join(f.sourceRoot, "binary"), "changed after observation");
  prepared.outputs[1]?.content.fill(33);
  // When
  const result = await Effect.runPromise(runRecipeInitPipeline({ prepared }));
  // Then
  expect(before).toEqual(["source"]);
  expect(result.messages).toEqual(["ready"]);
  expect(result.receipt.created.map(({ path }) => path)).toEqual([".lando.yml", "assets/raw.bin", "bin/run"]);
  expect(await Bun.file(join(f.appRoot, "assets/raw.bin")).bytes()).toEqual(f.binary);
  for (const output of prepared.outputs) {
    const bytes = await Bun.file(join(f.appRoot, output.destination)).bytes();
    expect(recipeAssetDigest(bytes)).toBe(output.digest);
    if (process.platform !== "win32")
      expect((await lstat(join(f.appRoot, output.destination))).mode & 0o777).toBe(output.mode);
  }
  expect(await Bun.file(join(f.appRoot, ".lando.yml")).text()).toBe(prepared.preview.landofile);
  expect(await Bun.file(join(f.appRoot, "bin/run")).bytes()).toEqual(
    new TextEncoder().encode("\uFEFFprepared\n"),
  );
});

test("missing answers are readiness and false defaults remain typed", async () => {
  // Given
  const f = await fixture();
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: {
        required: { type: { kind: "string" } },
        enabled: { type: { kind: "boolean" }, default: false },
      },
    },
    f.sourceRoot,
  );
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  const encoder = await loader();
  // When
  const missing = await Effect.runPromise(
    prepareRecipeInit({ compiled, appRoot: f.appRoot, appName: "prepared", answers: {}, encoder }),
  );
  const ready = await Effect.runPromise(
    prepareRecipeInit({
      compiled,
      appRoot: f.appRoot,
      appName: "prepared",
      answers: { required: "answer" },
      encoder,
    }),
  );
  // Then
  expect(missing).toEqual({ status: "requires-input", missing: ["required"] });
  expect(ready).toMatchObject({ status: "ready", answers: { enabled: false, required: "answer" } });
  expect(await readdir(f.root)).toEqual(["source"]);
});

test("known auxiliary conflict skips the whole set without losing messages", async () => {
  // Given
  const f = await fixture();
  await mkdir(join(f.appRoot, "assets"), { recursive: true });
  await Bun.write(join(f.appRoot, "assets/raw.bin"), "owned");
  // When
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  const result = await Effect.runPromise(runRecipeInitPipeline({ prepared }));
  // Then
  expect(prepared.skippedScaffold).toEqual(["assets/raw.bin", "bin/run"]);
  expect(result.receipt.written).toEqual([".lando.yml"]);
  expect(result.messages).toEqual(["ready"]);
  expect(await Bun.file(join(f.appRoot, "assets/raw.bin")).text()).toBe("owned");
  expect(await Bun.file(join(f.appRoot, "bin/run")).exists()).toBe(false);
});

test("late conflict fails without clobbering existing competitor bytes", async () => {
  // Given
  const f = await fixture();
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  // When
  const result = await Effect.runPromise(
    Effect.result(
      runRecipeInitPipeline({ prepared }, () =>
        Effect.promise(async () => {
          await mkdir(join(f.appRoot, "assets"), { recursive: true });
          await Bun.write(join(f.appRoot, "assets/raw.bin"), "competitor");
        }),
      ),
    ),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "RecipeInitCommitError",
    reason: "conflict",
  });
  expect(await Bun.file(join(f.appRoot, "assets/raw.bin")).text()).toBe("competitor");
});

test.each([".lando.yml", ".lando.ts"])("known %s conflict blocks before publication", async (name) => {
  // Given
  const f = await fixture();
  await mkdir(f.appRoot);
  await Bun.write(join(f.appRoot, name), "owned");
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  // When
  const result = await Effect.runPromise(Effect.result(runRecipeInitPipeline({ prepared })));
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "InitTargetExistsError" });
  expect(await readdir(f.appRoot)).toEqual([name]);
});

test("a late sibling TypeScript Landofile blocks static publication", async () => {
  // Given
  const f = await fixture();
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  // When
  const result = await Effect.runPromise(
    Effect.result(
      runRecipeInitPipeline({ prepared }, () =>
        Effect.promise(async () => {
          await mkdir(f.appRoot, { recursive: true });
          await Bun.write(join(f.appRoot, ".lando.ts"), "competitor");
        }),
      ),
    ),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "RecipeInitCommitError",
    reason: "conflict",
  });
  expect(await Bun.file(join(f.appRoot, ".lando.yml")).exists()).toBe(false);
});
