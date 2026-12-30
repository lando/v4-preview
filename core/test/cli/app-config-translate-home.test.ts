import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerWith as pluginRegistryLayer } from "@lando/engine/plugins/registry";
import { makeConfigTranslators } from "@lando/lando3";
import { configTranslators } from "@lando/lando4";
import { ServiceName } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Schema } from "effect";
import {
  AppConfigTranslateResultSchema,
  appConfigTranslate,
} from "../../src/cli/commands/app-config-translate.ts";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";

// The bundled service catalog the CLI supplies through its plugin bootstrap.
const bundledCatalog = pluginRegistryLayer({ user: false, app: false });

test.each([
  ["backdrop", true, ""],
  ["drupal", true, ""],
  ["drupal11", true, ""],
  ["joomla", true, ""],
  ["lamp", true, ""],
  ["laravel", true, ""],
  ["laravel", true, "config: {worker: true}\n"],
  ["lemp", true, ""],
  ["mean", false, ""],
  ["symfony", true, ""],
  ["wordpress", true, ""],
] as const)("converts the %s recipe without false home review notes", async (recipe, php, config) => {
  const root = await mkdtemp(join(tmpdir(), "lando-translate-home-"));
  try {
    await Bun.write(join(root, ".lando.yml"), `name: home-test\nrecipe: ${recipe}\n${config}`);
    const load = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get(
      "lando3",
    );
    const loadEncoder = configTranslators.get("lando4");
    if (load === undefined || loadEncoder === undefined) throw new Error("Missing bundled translators");
    const translators = [await load(), await loadEncoder()];

    const result = await Effect.runPromise(
      appConfigTranslate({ cwd: root, from: "lando3", translators }).pipe(Effect.provide(bundledCatalog)),
    );

    if (result.mode !== "preview") throw new Error("Expected preview");
    expect(result.targets.map(({ layer }) => layer)).toEqual(["canonical"]);
    // Versions, database logins, and what the app's own files need get their own notes.
    expect(
      result.diagnostics.filter(
        ({ kind, message }) => kind === "needs-review" && message.includes("home directory"),
      ),
    ).toEqual([]);
    expect(result.diagnostics.filter(({ compatibility }) => compatibility?._tag === "PhpExtensions")).toEqual(
      php
        ? [
            expect.objectContaining({
              kind: "needs-review",
              keyPath: ["recipe"],
              compatibility: expect.objectContaining({
                _tag: "PhpExtensions",
                service: "appserver",
                missing: expect.arrayContaining(["soap"]),
              }),
            }),
          ]
        : [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["full conversion with incidental JSON", false, undefined, "lando4", "services.web.extensions[+]"],
  ["explicit canonical conversion", true, undefined, "lando4", undefined],
  ["explicit canonical conversion with a higher replacement", true, "yaml", "lando4", undefined],
  ["explicit canonical conversion with a higher PHP version", true, "version", "lando4", undefined],
  ["full conversion with a TypeScript override", false, "typescript", "lando4", undefined],
  ["refusal with an oversized YAML override", false, "oversize", "lando4", undefined],
  ["full conversion to another encoder", false, undefined, "preview", undefined],
] as const)("only offers a safe PHP append selector: %s", async (_, explicit, higher, to, selector) => {
  const root = await mkdtemp(join(tmpdir(), "lando-translate-append-"));
  try {
    await Bun.write(
      join(root, ".lando.yml"),
      "name: append-test\nservices: {web: {type: 'php:8.3', via: cli}}\n",
    );
    await Bun.write(join(root, "composer.json"), '{"require":{"ext-ldap":"*"}}\n');
    if (higher === "typescript")
      await Bun.write(join(root, ".lando.local.ts"), "export default { services: { web: false } };\n");
    if (higher === "version")
      await Bun.write(join(root, ".lando.local.yml"), 'lando: "^4"\nservices: {web: {type: "php:8.4"}}\n');
    if (higher === "yaml" || higher === "oversize")
      await Bun.write(
        join(root, ".lando.local.yml"),
        `${higher === "oversize" ? `#${" ".repeat(1024 * 1024)}\n` : ""}services:\n  web:\n    extensions: !override [soap]\n`,
      );
    const load = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get(
      "lando3",
    );
    const loadEncoder = configTranslators.get("lando4");
    if (load === undefined || loadEncoder === undefined) throw new Error("Missing bundled translators");
    const encoder = await loadEncoder();
    const translation = Effect.runPromise(
      appConfigTranslate({
        cwd: root,
        from: "lando3",
        to,
        translators: [await load(), { ...encoder, id: to }],
        ...(explicit ? { files: [".lando.yml"] } : {}),
      }).pipe(Effect.provide(bundledCatalog)),
    );

    if (higher === "oversize") {
      await expect(translation).rejects.toMatchObject({
        _tag: "ConfigTranslateError",
        message: expect.stringContaining(".lando.local.yml is larger than 1 MiB"),
      });
      return;
    }
    const result = await translation;
    if (result.mode !== "preview") throw new Error("Expected preview");
    if (higher === "typescript") expect(result.files).toEqual([".lando.yml", "composer.json"]);
    const findings = result.diagnostics.flatMap(({ compatibility }) =>
      compatibility?._tag === "PhpExtensions" ? [compatibility] : [],
    );
    expect(findings).toEqual([
      expect.objectContaining({
        service: "web",
        phpVersion: "8.3",
        missing: expect.arrayContaining(["ldap"]),
        projectRequires: ["ldap"],
      }),
    ]);
    expect(findings[0]?.appendSelector).toBe(selector);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["custom:1", true],
  ["mariadb:11.4", false],
  ["docker.io/library/mariadb:11.4", false],
] as const)("assesses the final converted image %s in JSON preview", async (image, needsReview) => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-translate-home-"));
  try {
    await Bun.write(
      join(root, ".lando.yml"),
      "name: home-test\nservices:\n  database:\n    type: mariadb:11.4\n",
    );
    await Bun.write(
      join(root, ".lando.local.yml"),
      `services:\n  database:\n    overrides:\n      image: ${image}\n`,
    );
    const load = makeConfigTranslators({
      serviceFacts: serviceTypeFacts(),
      decomposers: new Map(),
      recipeOptions: new Map(),
      redactor: createRedactor("secrets"),
    }).get("lando3");
    if (load === undefined) throw new Error("Missing lando3 translator");
    const translator = await load();
    const encoderLoader = configTranslators.get("lando4");
    if (encoderLoader === undefined) throw new Error("Missing lando4 encoder");
    const encoder = await encoderLoader();
    // When
    const result = await Effect.runPromise(
      appConfigTranslate({ cwd: root, from: "lando3", translators: [translator, encoder] }).pipe(
        Effect.provide(bundledCatalog),
      ),
    );
    // Then
    expect(result.mode).toBe("preview");
    if (result.mode !== "preview") throw new Error("Expected preview");
    expect(result.diagnostics.filter(({ kind }) => kind === "needs-review")).toEqual([
      expect.objectContaining({ remediation: expect.stringContaining("services.database.creds") }),
      ...(needsReview
        ? [expect.objectContaining({ remediation: expect.stringContaining("services.database.home.path") })]
        : []),
    ]);
    const json = Schema.encodeSync(AppConfigTranslateResultSchema)(result);
    expect(JSON.parse(JSON.stringify(json))).toMatchObject({
      mode: "preview",
      translator: "lando3",
      target: "lando4",
      diagnostics: result.diagnostics,
    });
    expect(result.diagnostics.map(({ sourceId }) => sourceId)).toEqual(
      [...result.diagnostics]
        .sort((a, b) => result.files.indexOf(a.sourceId) - result.files.indexOf(b.sourceId))
        .map(({ sourceId }) => sourceId),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["a type without declared users", { type: "compose" }],
  ["an unsupported user", { type: "mariadb:11.4", user: "nobody:staff" }],
  ["an unknown type", { type: "unknown-service" }],
  ["a type that reads env", { type: '{{ default(env.WEB_TYPE, "mariadb:11.4") }}' }],
] as const)(
  "assesses automatic home persistence for %s and preserves translation diagnostic ordering",
  async (_label, service) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-home-diagnostics-"));
    try {
      await Bun.write(join(root, ".lando.yml"), "name: source\n");
      const encoderLoader = configTranslators.get("lando4");
      if (encoderLoader === undefined) throw new Error("Missing lando4 encoder");
      const encoder = await encoderLoader();
      const translator: ConfigTranslatorShape = {
        id: "source",
        summary: "Home intent source",
        inputKinds: ["landofile-document-set"],
        detect: () => Effect.succeed([]),
        translate: (input) => {
          const sourceId = input._tag === "recipe-request" ? input.sourceId : input.documents[0]?.sourceId;
          if (sourceId === undefined) throw new Error("Missing input source");
          return Effect.succeed({
            outputs: [
              {
                targetLayer: "canonical",
                sourceIds: [sourceId],
                fragment: { name: "home-test", services: { web: service } },
              },
            ],
            diagnostics: [
              {
                sourceId,
                keyPath: ["z"],
                kind: "rewritten",
                message: "Located rewrite",
                span: { start: { line: 1, column: 1 } },
              },
            ],
            deletions: [],
            expectations: [
              {
                _tag: "PersistedHome",
                sourceId,
                keyPath: ["services", "web"],
                service: ServiceName.make("web"),
              },
            ],
          });
        },
      };
      // When
      const result = await Effect.runPromise(
        appConfigTranslate({ cwd: root, from: "source", translators: [translator, encoder] }).pipe(
          Effect.provide(bundledCatalog),
        ),
      );
      // Then
      if (result.mode !== "preview") throw new Error("Expected preview");
      expect(result.diagnostics).toMatchObject([
        {
          kind: "needs-review",
          sourceId: ".lando.yml",
          keyPath: ["services", "web"],
          remediation: expect.stringContaining("services.web.home.path"),
        },
        { kind: "rewritten", span: { start: { line: 1, column: 1 } } },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
