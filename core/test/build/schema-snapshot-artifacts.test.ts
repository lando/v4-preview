import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  JSON_SCHEMA_NAMES,
  getJsonSchema,
  publicSchemaMetadataIndex,
  renderPublicSchemaReferencePages,
  schemaArtifactFilename,
} from "@lando/sdk/schema";
import * as Schema from "effect/Schema";
import { buildSchemaSnapshot } from "../../../scripts/build-schema-snapshot.ts";
import { loadAllBuiltInCommandSpecs } from "../../src/cli/built-in-command-registry.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../src/cli/generated/bundled-command-descriptors.ts";
import { BUNDLED_PLUGIN_MODULES } from "../../src/plugins/generated/bundled.ts";
import { authoredSchemaNames } from "./fixtures/authored-schema-names.ts";

const root = resolve(import.meta.dirname, "../../..");
const pluginFixture = "sdk/test/fixtures/bundled-plugin-manifests.json";
const schemaIndex = "dist/schemas/index.json";
const commandIndex = "dist/command-schemas/index.json";
const schemas = JSON_SCHEMA_NAMES.map((name) => `dist/schemas/${schemaArtifactFilename(name)}`);
const schemaDraft = "https://json-schema.org/draft/2020-12/schema";

const file = (path: string) => Bun.file(resolve(root, path));
const decodeStringRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));
const decodeSchemaHeader = Schema.decodeUnknownSync(Schema.Struct({ $schema: Schema.String }));
const commandPaths = async () => decodeStringRecord(await file(commandIndex).json());

test("bundled plugin fixture lists every in-binary manifest", async () => {
  const manifests = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String })))(
    await file(pluginFixture).json(),
  );
  expect(manifests.map(({ name }) => name).sort()).toEqual(
    BUNDLED_PLUGIN_MODULES.map(({ name }) => name).sort(),
  );
});

test("command schema index maps each canonical command to a separate draft 2020-12 schema", async () => {
  const paths = await commandPaths();
  const ids = [
    ...(await loadAllBuiltInCommandSpecs()).map(({ spec }) => spec.id),
    ...BUNDLED_COMMAND_DESCRIPTORS.map(({ id }) => id),
    "cli:help",
  ].sort();
  expect(Object.keys(paths).sort()).toEqual(ids);
  expect(new Set(Object.values(paths)).size).toBe(ids.length);
  for (const [id, path] of Object.entries(paths)) {
    expect(path).toMatch(/^dist\/command-schemas\/[a-z0-9-]+\.json$/);
    expect(decodeSchemaHeader(await file(path).json()).$schema, id).toBe(schemaDraft);
  }
});

test("publishes the SDK metadata index with its documented deprecation entry", async () => {
  const published: unknown = await file(schemaIndex).json();
  expect(published).toEqual([...publicSchemaMetadataIndex]);
  const entries = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String })))(published);
  expect(entries.map(({ id }) => id)).toEqual([...JSON_SCHEMA_NAMES]);
  expect(publicSchemaMetadataIndex.find(({ id }) => id === "DeprecationNotice")).toMatchObject({
    title: "Deprecation Notice",
    packageExport: "@lando/sdk/schema#DeprecationNotice",
    jsonSchemaPath: "dist/schemas/deprecation-notice.json",
    docsPath: "docs/reference/schemas/deprecation-notice.mdx",
    deprecated: false,
  });
});

// Renders every public schema page; this file runs alone, so nothing has warmed the schema caches.
test("publishes the deprecation notice reference as rendered", async () => {
  const expected = renderPublicSchemaReferencePages().find(({ id }) => id === "DeprecationNotice");
  expect(expected?.content).toBe(await file("docs/reference/schemas/deprecation-notice.mdx").text());
}, 30_000);

test("publishes the deprecation notice artifact with its title", async () => {
  const artifact: unknown = await file("dist/schemas/deprecation-notice.json").json();
  expect(decodeSchemaHeader(artifact).$schema).toBe(schemaDraft);
  expect(JSON.stringify(artifact)).toContain("Deprecation Notice");
});

test("publishes every public SDK schema as draft 2020-12", async () => {
  for (const path of schemas) {
    expect(decodeSchemaHeader(await file(path).json()).$schema, path).toBe(schemaDraft);
  }
});

test("publishes the same authored-input schemas that the unit null guard checks", async () => {
  for (const name of authoredSchemaNames) {
    const published: unknown = await file(`dist/schemas/${schemaArtifactFilename(name)}`).json();
    expect(published, name).toEqual(getJsonSchema(name));
  }
});

test("derived schema artifacts are ignored while the bundled manifest fixture remains visible", async () => {
  const ignoredPaths = [
    schemaIndex,
    ...schemas,
    commandIndex,
    ...Object.values(await commandPaths()),
    ...publicSchemaMetadataIndex.map(({ docsPath }) => docsPath),
    "dist/schemas/new-schema.json",
    "dist/command-schemas/new-command.json",
    "docs/reference/schemas/new-schema.mdx",
  ].sort();
  const ignored = Bun.spawnSync(["git", "check-ignore", "--no-index", "--stdin", "-z"], {
    cwd: root,
    stdin: Buffer.from(`${ignoredPaths.join("\0")}\0`),
  });
  expect(ignored.exitCode, ignored.stderr.toString()).toBe(0);
  expect(ignored.stdout.toString().split("\0").filter(Boolean)).toEqual(ignoredPaths);

  const tracked = Bun.spawnSync(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", pluginFixture],
    { cwd: root },
  );
  expect(tracked.exitCode, tracked.stderr.toString()).toBe(0);
  expect(tracked.stdout.toString().trim()).toBe(pluginFixture);
});

test("hand-authored schema guides remain visible to git", () => {
  const path = "docs/guides/schemas/schema-registry.mdx";
  const ignored = Bun.spawnSync(["git", "check-ignore", "-q", "--no-index", path], { cwd: root });
  expect(ignored.exitCode).toBe(1);
  const tracked = Bun.spawnSync(["git", "ls-files", "--error-unmatch", "--", path], { cwd: root });
  expect(tracked.exitCode, tracked.stderr.toString()).toBe(0);
});

test(
  "regenerating the schema artifact set leaves its bytes unchanged",
  async () => {
    const paths = [
      pluginFixture,
      schemaIndex,
      ...schemas,
      commandIndex,
      ...Object.values(await commandPaths()),
    ];
    const contents = () => Promise.all(paths.map(async (path) => [path, await file(path).text()] as const));
    const before = await contents();
    await buildSchemaSnapshot();
    expect(await contents()).toEqual(before);
  },
  { timeout: 120_000 },
);
