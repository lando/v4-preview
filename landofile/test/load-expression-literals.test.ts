import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { consumeSites } from "../src/compiled-sites.ts";
import { PLAN_IDENTITY_EXPRESSION_SCOPES } from "../src/recipe-expressions.ts";
import { loadLandofileFile } from "../src/service.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-file-literals-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("retains an opaque Actions-style extension key and value in ordinary YAML", async () => {
  const file = join(root, ".lando.yml");
  await writeFile(file, 'name: literal\n"x-${{ github.sha }}": "${{ github.ref }}"\n');
  const loaded = await Effect.runPromise(loadLandofileFile(file));
  expect(loaded.document).toMatchObject({ "x-${{ github.sha }}": "${{ github.ref }}" });
});

test.each([
  "load('./payload.json')",
  "load('./payload.yml')",
  "import('./payload.json').value",
  "import('./payload.yml').value",
])("preserves nested plain data produced by %s in the loaded document", async (expression) => {
  // Given
  const value = { nested: { values: ["{{ app.name }} ${VALUE}", "${ONLY}"] } };
  await writeFile(join(root, "payload.json"), JSON.stringify(value));
  await writeFile(
    join(root, "payload.yml"),
    'nested:\n  values:\n    - "{{ app.name }} ${VALUE}"\n    - "${ONLY}"\n',
  );
  const file = join(root, ".lando.yml");
  await writeFile(file, `name: literal\nx-produced: "{{ ${expression} }}"\n`);
  // When
  const loaded = await Effect.runPromise(loadLandofileFile(file));
  // Then
  expect(loaded.document["x-produced"]).toEqual(value);
});

test("preserves a plain text file-helper result at a string site", async () => {
  // Given
  await writeFile(join(root, "payload.txt"), "{{ app.name }}");
  const file = join(root, ".lando.yml");
  await writeFile(
    file,
    "name: literal\nservices:\n  web:\n    environment:\n      FOO: \"{{ load('./payload.txt') }}\"\n",
  );
  // When
  const loaded = await Effect.runPromise(loadLandofileFile(file));
  // Then
  expect(loaded.document.services?.[ServiceName.make("web")]?.environment?.FOO).toBe("{{ app.name }}");
});

test("renders whole numeric expressions in environment list entries as decimal text", async () => {
  const file = join(root, ".lando.yml");
  await writeFile(
    file,
    [
      "name: numeric",
      "services:",
      "  web:",
      "    environment:",
      '      - "RATIO={{ 0.0000001 }}"',
      '      - "BIG={{ 1000000000000000000000 }}"',
      "",
    ].join("\n"),
  );
  const loaded = await Effect.runPromise(loadLandofileFile(file));
  expect(loaded.document.services?.[ServiceName.make("web")]?.environment).toEqual({
    RATIO: "0.0000001",
    BIG: "1000000000000000000000",
  });
});

test.each(["{{ app.name }}", "{{ env.QA_UNSET }}"])(
  "preserves opaque trusted CA ImportRef contents %s and reference metadata",
  async (content) => {
    // Given
    const basename = "ca{{ opaque }}.pem";
    await writeFile(join(root, basename), content);
    const file = join(root, ".lando.yml");
    await writeFile(
      file,
      `name: literal\nservices:\n  web:\n    tls:\n      ca:\n        certs:\n          - "{{ import('./${basename}') }}"\n`,
    );
    // When
    const loaded = await Effect.runPromise(loadLandofileFile(file));
    const materialized = consumeSites({
      document: loaded.document,
      pendingSites: loaded.pendingSites,
      context: { app: { name: "not-the-file-content" }, env: {} },
      scopes: PLAN_IDENTITY_EXPRESSION_SCOPES,
    });
    // Then
    expect(loaded.document.services?.[ServiceName.make("web")]?.tls?.ca?.certs).toMatchObject([
      { _tag: "ImportRef", path: `./${basename}`, basename, value: content },
    ]);
    expect(materialized).toMatchObject({
      _tag: "Success",
      success: { document: loaded.document, pendingSites: [] },
    });
  },
);

test("preserves file-reference metadata nested in a produced object", async () => {
  // Given
  const basename = "data{{ opaque }}.txt";
  await writeFile(join(root, basename), "data");
  const file = join(root, ".lando.yml");
  await writeFile(file, `name: literal\nx-produced: "{{ { ref: load('./${basename}') } }}"\n`);
  // When
  const loaded = await Effect.runPromise(loadLandofileFile(file));
  // Then
  expect(loaded.document["x-produced"]).toMatchObject({
    ref: { _tag: "FileRef", path: join(root, basename) },
  });
});
