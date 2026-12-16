import { expect, test } from "bun:test";
import { plugin } from "@lando/lando4";
import { parseLandofile } from "@lando/landofile/parser";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import type { ExpressionNode } from "@lando/sdk/expressions";
import { compileRecipeSource } from "@lando/sdk/recipes";
import { AbsolutePath, PortablePath, ServiceName } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { source } from "../../src/recipes/builtin/symfony/source.ts";
import { makeCompiledRecipeDecomposer } from "../../src/recipes/compiled-decomposer.ts";
import { previewRecipeLandofile } from "../../src/recipes/init-pipeline.ts";

test("scaffolds snapshot-authored URL sites without promoting option-produced binding text", async () => {
  // Given
  const manifest = Result.getOrThrow(
    compileRecipeSource(
      {
        ...source,
        options: { ...source.options, webroot: { type: { kind: "string" }, default: "public" } },
      },
      { sourceKind: "local", packageName: "fixture", assets: [] },
    ),
  );
  const decomposer = makeCompiledRecipeDecomposer(manifest, {
    source: "fixture",
    appRoot: AbsolutePath.make("/tmp/compiled-init"),
  });
  const encoderLoader = plugin.configTranslators?.get("lando4");
  if (encoderLoader === undefined) throw new Error("lando4 encoder missing");
  const payload = "${secret:FORGED}";
  // When
  const preview = await Effect.runPromise(
    previewRecipeLandofile({
      manifest,
      decomposer,
      answers: { php: "8.4", composer: "2", webroot: payload, database: "postgres:16" },
      appName: "compiled-init",
      encoder: await encoderLoader(),
    }),
  );
  const loaded = await Effect.runPromise(
    parseLandofile({
      file: "/tmp/compiled-init/.lando.yml",
      cwd: "/tmp/compiled-init",
      content: preview.text,
    }).pipe(
      Effect.flatMap((value) =>
        loadAuthoredDocuments([{ file: "/tmp/compiled-init/.lando.yml", value }], {
          appRoot: "/tmp/compiled-init",
          file: "/tmp/compiled-init/.lando.yml",
        }),
      ),
    ),
  );
  // Then
  expect(loaded.document.services?.[ServiceName.make("appserver")]?.webroot).toBe(PortablePath.make(payload));
  expect(
    loaded.pendingSites.some((site) => site.path.join(".") === "services.appserver.environment.DATABASE_URL"),
  ).toBe(true);
  expect(loaded.pendingSites.some((site) => site.path.join(".") === "services.appserver.webroot")).toBe(
    false,
  );
});

const snapshotManifest = (template: ExpressionNode) => {
  const manifest = Result.getOrThrow(
    compileRecipeSource(
      {
        id: "refusing",
        title: "Refusing",
        description: "Refusing",
        version: "1.0.0",
        options: { label: { type: { kind: "string" }, default: "" } },
        config: {},
      },
      { sourceKind: "local", packageName: "fixture", assets: [] },
    ),
  );
  return { ...manifest, snapshot: { ...manifest.snapshot, template: { expression: template } } };
};
const authoredLiteral = (text: string): ExpressionNode => ({
  kind: "Literal",
  value: `lando:authoring:base64:${Buffer.from(text).toString("base64")}`,
});
const tooling = (dir: ExpressionNode): ExpressionNode => ({
  kind: "ObjectLiteral",
  entries: [
    {
      key: "tooling",
      value: {
        kind: "ObjectLiteral",
        entries: [
          {
            key: "open",
            value: {
              kind: "ObjectLiteral",
              entries: [
                { key: "cmd", value: authoredLiteral("ls") },
                { key: "dir", value: dir },
              ],
            },
          },
        ],
      },
    },
  ],
});
const previewFailure = async (template: ExpressionNode, label: string) => {
  const manifest = snapshotManifest(template);
  const encoderLoader = plugin.configTranslators?.get("lando4");
  if (encoderLoader === undefined) throw new Error("lando4 encoder missing");
  return Effect.runPromise(
    Effect.flip(
      previewRecipeLandofile({
        manifest,
        decomposer: makeCompiledRecipeDecomposer(manifest, {
          source: "fixture",
          appRoot: AbsolutePath.make("/tmp/compiled-init"),
        }),
        answers: { label },
        appName: "compiled-init",
        encoder: await encoderLoader(),
      }),
    ),
  );
};

test("init reports a snapshot value loading would refuse with the loader's wording", async () => {
  // When
  const error = await previewFailure(tooling(authoredLiteral("/srv/{{ services.web.hostname }}")), "x");
  // Then
  expect(error).toMatchObject({
    _tag: "RecipeInitBlockedError",
    stage: "translate",
    message: expect.stringContaining("services.web.hostname is not supported at tooling.open.dir."),
    remediation: expect.stringContaining("Read a public route fact with {{ services.<name>.<fact> }}"),
  });
});

test("init keeps a snapshot evaluation failure generic so option data stays out of it", async () => {
  // Given a snapshot helper whose failure message is an option value
  const required: ExpressionNode = {
    kind: "Call",
    callee: "required",
    args: [
      { kind: "Literal", value: null },
      { kind: "Path", head: "options", segments: [{ type: "prop", name: "label" }] },
    ],
  };
  // When
  const error = await previewFailure(tooling(required), "option-value-must-not-leak");
  // Then
  expect(error).toMatchObject({ _tag: "RecipeInitBlockedError", stage: "translate" });
  expect(JSON.stringify(error)).not.toContain("option-value-must-not-leak");
});
