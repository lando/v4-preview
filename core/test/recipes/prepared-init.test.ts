import { afterEach, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plugin } from "@lando/lando4";
import { parseLandofile } from "@lando/landofile/parser";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { Effect, Result } from "effect";
import { recipeAssetDigest } from "../../src/recipes/builtin/snapshot-asset.ts";
import { prepareRecipeInit } from "../../src/recipes/prepared-init.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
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
    journalRoot: () => join(root, "journals"),
  };
};

test("option comments change output bytes but not the recorded recipe digest or scaffold assets", async () => {
  const { source, sourceRoot, appRoot } = await fixture();
  const compiled = await compileTestSource(
    {
      ...source,
      options: { worker: { type: { kind: "boolean" }, default: false } },
      variants: [{ when: "{{ recipe.worker }}", config: { "x-worker": true } }],
    },
    sourceRoot,
  );
  const encoder = await plugin.configTranslators?.get("lando4")?.();
  const encode = encoder?.encode;
  if (!encoder || !encode) throw new Error("Missing lando4 encoder");
  const request = { compiled, appRoot, appName: "prepared", answers: {} };
  const annotated = await Effect.runPromise(prepareRecipeInit({ ...request, encoder }));
  const plain = await Effect.runPromise(
    prepareRecipeInit({
      ...request,
      encoder: { ...encoder, encode: ({ recipeOptionTypes: _choices, ...input }) => encode(input) },
    }),
  );
  if (annotated.status !== "ready" || plain.status !== "ready") throw new Error("Unexpected missing answers");
  const parse = (content: string) =>
    Effect.runPromise(parseLandofile({ content, file: join(appRoot, ".lando.yml"), cwd: appRoot }));
  const document = await parse(annotated.preview.landofile);
  expect(document).toMatchObject({
    recipe: { producer: { contentDigest: compiled.producer.contentDigest } },
  });
  expect(document).toEqual(await parse(plain.preview.landofile));
  expect(annotated.preview.landofile).not.toBe(plain.preview.landofile);
  const [landofile, ...assets] = annotated.preview.outputs;
  const [plainLandofile, ...plainAssets] = plain.preview.outputs;
  expect(landofile?.digest).not.toBe(plainLandofile?.digest);
  expect(assets).toEqual(plainAssets);
});

test("preparation is read-only and publishes exactly its frozen bytes and modes in one receipt", async () => {
  // Given
  const f = await fixture();
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  const before = await readdir(f.root);
  await Bun.write(join(f.sourceRoot, "binary"), "changed after observation");
  prepared.outputs[1]?.content.fill(33);
  // When
  const calls: string[] = [];
  const result = await Effect.runPromise(
    runRecipeInitPipeline({
      prepared,
      journalRoot: f.journalRoot,
      privateFileAccess: ownerOnlyFileAccess,
      checkpoint: (point) =>
        Effect.sync(() => {
          if (point === "committed") calls.push("commit");
        }),
    }),
  );
  // Then
  expect(before).toEqual(["source"]);
  expect(calls).toEqual(["commit"]);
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
  expect(missing).toEqual({ status: "requires-input", missing: ["required"], conflicts: [] });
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
  const result = await Effect.runPromise(
    runRecipeInitPipeline({
      prepared,
      journalRoot: f.journalRoot,
      privateFileAccess: ownerOnlyFileAccess,
    }),
  );
  // Then
  expect(prepared.skippedScaffold).toEqual(["assets/raw.bin", "bin/run"]);
  expect(result.receipt.written).toEqual([".lando.yml"]);
  expect(result.messages).toEqual(["ready"]);
  expect(await Bun.file(join(f.appRoot, "assets/raw.bin")).text()).toBe("owned");
  expect(await Bun.file(join(f.appRoot, "bin/run")).exists()).toBe(false);
});

test("late conflict retains truthful transaction state without clobbering", async () => {
  // Given
  const f = await fixture();
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  // When
  const result = await Effect.runPromise(
    Effect.result(
      runRecipeInitPipeline({
        prepared,
        journalRoot: f.journalRoot,
        privateFileAccess: ownerOnlyFileAccess,
        checkpoint: (point, index) =>
          point === "after-mutation" && index === 0
            ? Effect.promise(async () => {
                await Bun.write(join(f.appRoot, "bin/run"), "competitor");
              })
            : Effect.void,
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "RecipeInitCommitError",
    phase: "commit",
    reason: "conflict",
    transactionState: "committing",
  });
  expect(await Bun.file(join(f.appRoot, "assets/raw.bin")).bytes()).toEqual(f.binary);
  expect(await Bun.file(join(f.appRoot, "bin/run")).text()).toBe("competitor");
  expect(await Bun.file(join(f.appRoot, ".lando.yml")).exists()).toBe(false);
  const tx = makeManagedFileBatches({
    journalRoot: f.journalRoot,
    privateFileAccess: ownerOnlyFileAccess,
  });
  expect((await Effect.runPromise(tx.readJournal(f.appRoot)))?.state).toBe("committing");
});

test.each([".lando.yml", ".lando.ts"])("known %s conflict blocks before publication", async (name) => {
  // Given
  const f = await fixture();
  await mkdir(f.appRoot);
  await Bun.write(join(f.appRoot, name), "owned");
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  // When
  const result = await Effect.runPromise(
    Effect.result(
      runRecipeInitPipeline({ prepared, journalRoot: f.journalRoot, privateFileAccess: ownerOnlyFileAccess }),
    ),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "InitTargetExistsError" });
  expect(await readdir(f.appRoot)).toEqual([name]);
  expect(await readdir(f.root)).not.toContain("journals");
});

test("a late sibling TypeScript Landofile blocks static publication", async () => {
  // Given
  const f = await fixture();
  const prepared = await prepareTestSource(f.source, f.sourceRoot, f.appRoot);
  // When
  const result = await Effect.runPromise(
    Effect.result(
      runRecipeInitPipeline({
        prepared,
        journalRoot: f.journalRoot,
        privateFileAccess: ownerOnlyFileAccess,
        checkpoint: (point) =>
          point === "prepared"
            ? Effect.promise(async () => {
                await Bun.write(join(f.appRoot, ".lando.ts"), "competitor");
              })
            : Effect.void,
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "RecipeInitCommitError",
    reason: "conflict",
  });
  expect(await Bun.file(join(f.appRoot, ".lando.ts")).text()).toBe("competitor");
  expect(await Bun.file(join(f.appRoot, ".lando.yml")).exists()).toBe(false);
});

test("prepareRecipeInit promotes excluded defaults and rejects explicitly supplied excluded choices", async () => {
  const f = await fixture();
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: {
        drupal: {
          type: { kind: "enum", values: ["11", "12"] },
          default: "11",
          prompt: { message: "Drupal" },
        },
        php: {
          type: { kind: "enum", values: ["8.4", "8.5", "8.6"] },
          default: "8.4",
          constraints: [
            {
              when: '{{ eq(options.drupal, "12") }}',
              exclude: ["8.4"],
              message: "Drupal 12 needs PHP 8.5 or newer.",
            },
          ],
          prompt: { message: "PHP" },
        },
      },
      config: { services: { appserver: { type: "php:{{ recipe.php }}" } } },
    },
    f.sourceRoot,
  );
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  const encoder = await loader();

  const promoted = await Effect.runPromise(
    prepareRecipeInit({
      compiled,
      appRoot: f.appRoot,
      appName: "prepared",
      answers: { drupal: "12" },
      encoder,
    }),
  );
  expect(promoted).toMatchObject({ status: "ready", answers: { drupal: "12", php: "8.5" } });

  const rejected = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        compiled,
        appRoot: f.appRoot,
        appName: "prepared",
        answers: { drupal: "12", php: "8.4" },
        encoder,
      }),
    ),
  );
  expect(Result.isFailure(rejected) && rejected.failure).toMatchObject({
    _tag: "RecipeInitBlockedError",
    stage: "validate",
  });
});

test("prepareRecipeInit blocks when combined constraints exclude every choice", async () => {
  const f = await fixture();
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: {
        mode: {
          type: { kind: "enum", values: ["a", "b"] },
          default: "a",
          prompt: { message: "Mode" },
        },
        target: {
          type: { kind: "enum", values: ["x", "y"] },
          default: "x",
          constraints: [
            { when: '{{ eq(options.mode, "b") }}', exclude: ["x"] },
            { when: '{{ eq(options.mode, "b") }}', exclude: ["y"] },
          ],
          prompt: { message: "Target" },
        },
      },
      config: { "x-target": "{{ recipe.target }}" },
    },
    f.sourceRoot,
  );
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  const encoder = await loader();

  const blocked = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        compiled,
        appRoot: f.appRoot,
        appName: "prepared",
        answers: { mode: "b" },
        encoder,
      }),
    ),
  );
  expect(Result.isFailure(blocked) && blocked.failure).toMatchObject({
    _tag: "RecipeInitBlockedError",
    stage: "validate",
  });
});

test("prepareRecipeInit blocks an omitted optional option whose combined constraints leave zero choices", async () => {
  const f = await fixture();
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: {
        mode: {
          type: { kind: "enum", values: ["a", "b"] },
          default: "a",
          prompt: { message: "Mode" },
        },
        target: {
          type: { kind: "optional", inner: { kind: "enum", values: ["x", "y"] } },
          constraints: [
            { when: '{{ eq(options.mode, "b") }}', exclude: ["x"] },
            { when: '{{ eq(options.mode, "b") }}', exclude: ["y"] },
          ],
          prompt: { message: "Target" },
        },
      },
      config: { "x-mode": "{{ recipe.mode }}" },
    },
    f.sourceRoot,
  );
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  const encoder = await loader();

  const blocked = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        compiled,
        appRoot: f.appRoot,
        appName: "prepared",
        answers: { mode: "b" },
        encoder,
      }),
    ),
  );
  expect(Result.isFailure(blocked) && blocked.failure).toMatchObject({
    _tag: "RecipeInitBlockedError",
    stage: "validate",
  });
});

test("prepareRecipeInit omits an optional multiselect and requests input for a required multiselect when minItems drops the default", async () => {
  const f = await fixture();
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  const encoder = await loader();

  const optionalCompiled = await compileTestSource(
    {
      ...testSource,
      options: {
        mode: {
          type: { kind: "enum", values: ["all", "strict"] },
          default: "all",
          prompt: { message: "Mode" },
        },
        tags: {
          type: {
            kind: "optional",
            inner: { kind: "array", items: { kind: "enum", values: ["a", "b", "c"] }, minItems: 2 },
          },
          default: ["a", "b"],
          constraints: [{ when: '{{ eq(options.mode, "strict") }}', exclude: ["a"] }],
          prompt: { message: "Tags" },
        },
      },
      config: { "x-mode": "{{ recipe.mode }}" },
    },
    f.sourceRoot,
  );
  const optionalPrepared = await Effect.runPromise(
    prepareRecipeInit({
      compiled: optionalCompiled,
      appRoot: f.appRoot,
      appName: "prepared",
      answers: { mode: "strict" },
      encoder,
    }),
  );
  expect(optionalPrepared).toMatchObject({ status: "ready", answers: { mode: "strict" } });

  const requiredCompiled = await compileTestSource(
    {
      ...testSource,
      options: {
        mode: {
          type: { kind: "enum", values: ["all", "strict"] },
          default: "all",
          prompt: { message: "Mode" },
        },
        tags: {
          type: { kind: "array", items: { kind: "enum", values: ["a", "b", "c"] }, minItems: 2 },
          default: ["a", "b"],
          constraints: [{ when: '{{ eq(options.mode, "strict") }}', exclude: ["a"] }],
          prompt: { message: "Tags" },
        },
      },
      config: { "x-mode": "{{ recipe.mode }}" },
    },
    f.sourceRoot,
  );
  const requiredPrepared = await Effect.runPromise(
    prepareRecipeInit({
      compiled: requiredCompiled,
      appRoot: f.appRoot,
      appName: "prepared",
      answers: { mode: "strict" },
      encoder,
    }),
  );
  expect(requiredPrepared).toEqual({ status: "requires-input", missing: ["tags"], conflicts: [] });
});

test("prepareRecipeInit blocks when a constraint condition resolves to a non-boolean value at runtime", async () => {
  const f = await fixture();
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: {
        raw: { type: { kind: "string" }, default: '{"flag":"not-bool"}', prompt: { message: "Raw" } },
        choice: {
          type: { kind: "enum", values: ["a", "b"] },
          default: "a",
          constraints: [{ when: "{{ get(fromJson(options.raw), 'flag') }}", exclude: ["a"] }],
          prompt: { message: "Choice" },
        },
      },
      config: { "x-choice": "{{ recipe.choice }}" },
    },
    f.sourceRoot,
  );
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  const encoder = await loader();

  const blocked = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        compiled,
        appRoot: f.appRoot,
        appName: "prepared",
        answers: {},
        encoder,
      }),
    ),
  );
  expect(Result.isFailure(blocked) && blocked.failure).toMatchObject({
    _tag: "RecipeInitBlockedError",
    stage: "validate",
  });
});

test("prepareRecipeInit returns requires-input when a chained constraint transitively depends on a missing required option", async () => {
  const f = await fixture();
  const compiled = await compileTestSource(
    {
      ...testSource,
      options: {
        tier: {
          type: { kind: "enum", values: ["standard", "next"] },
          prompt: { message: "Tier" },
        },
        php: {
          type: { kind: "enum", values: ["8.4", "8.5"] },
          default: "8.4",
          constraints: [{ when: '{{ eq(options.tier, "next") }}', exclude: ["8.4"] }],
          prompt: { message: "PHP" },
        },
        composer: {
          type: { kind: "enum", values: ["2", "2.7.7"] },
          default: "2",
          constraints: [{ when: '{{ eq(options.php, "8.5") }}', exclude: ["2.7.7"] }],
          prompt: { message: "Composer" },
        },
      },
      config: {
        services: { appserver: { type: "php:{{ recipe.php }}", composer: "{{ recipe.composer }}" } },
      },
    },
    f.sourceRoot,
  );
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  const encoder = await loader();

  const missing = await Effect.runPromise(
    prepareRecipeInit({
      compiled,
      appRoot: f.appRoot,
      appName: "prepared",
      answers: {},
      encoder,
    }),
  );
  expect(missing).toEqual({ status: "requires-input", missing: ["tier"], conflicts: [] });
});
