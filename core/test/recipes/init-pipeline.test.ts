import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigTranslateSourceId, LANDOFILE_EDITOR_SCHEMA_URL } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { secretReference } from "../../src/recipes/init-pipeline/secrets.ts";
import { type RecipeInitPreparationRequest, prepareRecipeInit } from "../../src/recipes/prepared-init.ts";
import { runRecipeInitPipeline } from "../_support/recipe-pipeline.ts";
import { pipelineSourceFixture } from "./fixtures/pipeline-source.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const fixture = async (patch: Record<string, unknown> = {}) => {
  const root = await mkdtemp(join(tmpdir(), "init-pipeline-"));
  roots.push(root);
  return pipelineSourceFixture(root, patch);
};
const ready = async (request: RecipeInitPreparationRequest) => {
  const result = await Effect.runPromise(prepareRecipeInit(request));
  if (result.status !== "ready") throw new Error("Fixture requires answers");
  return result;
};

test("S1 commits expression-bearing provenance and all auxiliary files before messages", async () => {
  // Given
  const f = await fixture();
  const prepared = await ready(f.request);
  const calls: string[] = [];
  // When
  const result = await Effect.runPromise(
    runRecipeInitPipeline({
      ...f.publication,
      prepared,
      checkpoint: (point) =>
        Effect.sync(() => {
          if (point === "committed") calls.push("commit");
        }),
    }),
  );
  // Then
  expect(calls).toEqual(["commit"]);
  expect(result.messages).toEqual(["ready"]);
  const text = await Bun.file(result.landofilePath).text();
  expect(text.startsWith(`# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n`)).toBe(true);
  expect(text).toContain("{{ recipe.php }}");
  expect(text).toMatch(/recipe:\n\s+id: prepared/);
  expect(text).toMatch(/\n\s+producer:\n/);
  expect(await Bun.file(join(f.request.appRoot, "config/isolated.conf")).text()).toBe("isolated = true\n");
  expect(result.receipt.created).toHaveLength(2);
});

test("preview encodes the committed Landofile without destination writes", async () => {
  // Given
  const f = await fixture();
  // When
  const prepared = await ready(f.request);
  const before = await readdir(f.root);
  const result = await Effect.runPromise(runRecipeInitPipeline({ ...f.publication, prepared }));
  // Then
  expect(before).toEqual(["asset"]);
  expect(await Bun.file(result.landofilePath).text()).toBe(prepared.preview.landofile);
});

test("preview fails closed on blocking encoder diagnostics", async () => {
  // Given
  const f = await fixture();
  // When
  const result = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        ...f.request,
        encoder: {
          ...f.request.encoder,
          encode: () =>
            Effect.succeed({
              text: "runtime: 4\n",
              diagnostics: [
                {
                  kind: "unsupported",
                  message: "unsupported",
                  remediation: "Remove unsupported config",
                  sourceId: ConfigTranslateSourceId.make("recipe:prepared@1.0.0"),
                  keyPath: [],
                },
              ],
            }),
        },
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({ stage: "diagnostics" });
  expect(await readdir(f.root)).toEqual(["asset"]);
});

test("user appName wins over the authored fragment name", async () => {
  // Given
  const f = await fixture({ config: { runtime: 4, name: "authored-name" } });
  // When
  const prepared = await ready(f.request);
  // Then
  expect(prepared.preview.landofile).toMatch(/^name: chosen-name$/m);
});

test("S2 unsafe secret disposition blocks read-only preparation", async () => {
  // Given
  const f = await fixture({
    options: {
      token: { type: { kind: "secret" }, disposition: { kind: "secret-store", field: "services.app.image" } },
    },
  });
  // When
  const result = await Effect.runPromise(Effect.result(prepareRecipeInit(f.request)));
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({ stage: "secret-prompts" });
  expect(await readdir(f.root)).toEqual(["asset"]);
});

test("S3 commit checkpoint failure prevents static publication", async () => {
  // Given
  const f = await fixture();
  const prepared = await ready(f.request);
  // When
  const result = await Effect.runPromise(
    Effect.result(
      runRecipeInitPipeline({
        ...f.publication,
        prepared,
        checkpoint: (point) => (point === "committing" ? Effect.fail("interrupt") : Effect.void),
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "RecipeInitCommitError",
    phase: "commit",
    reason: "checkpoint",
    transactionState: "committing",
  });
  expect(await Bun.file(join(f.request.appRoot, ".lando.yml")).exists()).toBe(false);
  expect(await Bun.file(join(f.request.appRoot, "config/isolated.conf")).exists()).toBe(false);
});

test("stored-secret references preserve their canonical reference", () => {
  // Given / When
  const value = secretReference(
    { kind: "secret-store", field: "services.app.environment.TOKEN" },
    "${secret:APP_TOKEN}",
  );
  // Then
  expect(value).toEqual({ disposition: "secret-store", reference: "${secret:APP_TOKEN}" });
});

test("missing stored-secret references report requires-input rather than writing", async () => {
  // Given
  const f = await fixture({
    options: {
      token: {
        type: { kind: "secret" },
        disposition: { kind: "secret-store", field: "services.app.environment.TOKEN" },
      },
    },
  });
  // When
  const result = await Effect.runPromise(prepareRecipeInit(f.request));
  // Then
  expect(result).toEqual({ status: "requires-input", missing: ["token"], conflicts: [] });
  expect(await readdir(f.root)).toEqual(["asset"]);
});
