import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileParseError, ManagedFileTransactionError } from "@lando/sdk/errors";
import { LANDOFILE_EDITOR_SCHEMA_URL } from "@lando/sdk/schema";
import { LandofileService, StateStore } from "@lando/sdk/services";
import { Cause, Effect, Layer, Result } from "effect";
import { legacyLoadFailure } from "../src/legacy-load-failure.ts";
import { lintLandofile } from "../src/lint.ts";
import { composeLandofileRootLayers } from "../src/root-compile.ts";
import { layer, loadLandofileLayers } from "../src/service.ts";
import { snapshotBoundaryWithReadiness } from "./snapshot-boundary-fixture.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-legacy-load-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const load = () => loadLandofileLayers(root, join(root, ".lando.yml"));

const nativeRecipe = `name: native
recipe:
  id: example
  version: 1.0.0
  producer:
    sourceKind: bundled
    packageName: "@lando/recipe-example"
    recipeId: example
    manifestVersion: 1.0.0
    contentDigest: sha256:${"0".repeat(64)}
  options:
    enabled: true
variants:
  - when: "{{ recipe.enabled }}"
    config:
      services:
        web:
          type: php:8.3
`;

test.each([1, 2])("legacy canonical detection dominates %d missing includes", async (count) => {
  await writeFile(
    join(root, ".lando.yml"),
    `recipe: lamp\nconfig: {}\nincludes: [${Array.from({ length: count }, (_, index) => `./missing-${index}.yml`).join(", ")}]\n`,
  );
  const result = await Effect.runPromise(load().pipe(Effect.result));
  expect(Result.isFailure(result) && result.failure._tag).toBe("Lando3LandofileDetected");
});

test("composes legacy root layers without classifying their dialect", async () => {
  await writeFile(join(root, ".lando.yml"), "recipe: lamp\nconfig: {}\n");
  const composed = await Effect.runPromise(composeLandofileRootLayers(root));
  expect(composed.merged.value).toMatchObject({ recipe: "lamp", config: {} });
});

test.each([
  ["defect", Cause.die(new TypeError("snapshot boundary defect"))],
  ["interruption", Cause.interrupt(42)],
] as const)("discovery preserves the original %s cause", async (_kind, cause) => {
  // Given: a prerequisite that terminates without a typed load failure.
  const serviceLayer = layer({
    snapshotBoundary: snapshotBoundaryWithReadiness({
      ensureConsistent: () => Effect.failCause(cause),
    }),
    ports: makeTestLandofilePorts(root),
    templates: { modules: [], context: { env: {}, scope: "test", bootstrapLevel: "minimal" } },
  }).pipe(Layer.provide(Layer.succeed(StateStore, makeTestLandofileStateStore())));
  // When
  const exit = await Effect.runPromiseExit(
    Effect.flatMap(LandofileService, (service) => service.discover).pipe(Effect.provide(serviceLayer)),
  );
  // Then
  expect(exit._tag).toBe("Failure");
  if (exit._tag !== "Failure") throw new Error("expected discovery to terminate");
  expect(exit.cause.reasons.map(({ annotations: _annotations, ...reason }) => reason)).toEqual(
    cause.reasons.map(({ annotations: _annotations, ...reason }) => reason),
  );
});

test("preserves dialect-mix detection for a legacy layer that fails during preparation", async () => {
  // Given
  const canonicalFile = join(root, ".lando.yml");
  await writeFile(canonicalFile, "name: native\n");
  await writeFile(join(root, ".lando.base.yml"), "recipe: lamp\nconfig: {}\nmounts:\n  - {a: 1}\n");
  // When
  const result = await Effect.runPromise(load().pipe(Effect.result));
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "LandofileDialectMixError",
    canonicalFile,
  });
});

test.each([
  "recipe: lamp\nconfig:\n  php: '8.3'\n",
  "services:\n  web:\n    api: 3\n",
  "services:\n  web:\n    portforward: true\n",
  "services:\n  web:\n    build_as_root: []\n",
  "services:\n  web:\n    run_as_root: []\n",
  "services:\n  web:\n    build_internal: []\n",
  "services:\n  web:\n    run_internal: []\n",
  "services:\n  web:\n    overrides: {}\n",
  "tooling:\n  php:\n    options: {}\n",
  "compose: []\n",
  "pluginDirs: []\n",
  "plugins: []\n",
  "excludes: []\n",
])("detects a canonical legacy file when v4 rejects %s", async (content) => {
  // Given
  const sourceFile = join(root, ".lando.yml");
  await writeFile(sourceFile, content);
  // When
  const result = await Effect.runPromise(Effect.result(load()));
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "Lando3LandofileDetected",
    appRoot: root,
    sourceFile,
    remediation:
      "Run `lando app:config:translate --from lando3 --write`. Leave out --write to preview the result first.",
  });
});

test.each(["base", "dist", "upstream", "local", "user"])(
  "rejects a legacy %s layer before merging",
  async (layer) => {
    // Given
    const canonicalFile = join(root, ".lando.yml");
    const filename = `.lando.${layer}.yml`;
    await writeFile(canonicalFile, "name: native\nservices:\n  web:\n    type: php:8.3\n");
    await writeFile(join(root, filename), "services:\n  web:\n    overrides: {}\n");
    // When
    const result = await Effect.runPromise(Effect.result(load()));
    // Then
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "LandofileDialectMixError",
      appRoot: root,
      canonicalFile,
      conflictingLayer: join(root, filename),
      remediation:
        "Run `lando app:config:translate --from lando3 --write`. Leave out --write to preview the result first.",
    });
  },
);

test.each([
  "services:\n  web:\n    overrides:\n      environment:\n        A: local\n",
  "services:\n  web: {xdebug: true, overrides: {environment: {A: b}}}\n",
  "config: {xdebug: true}\n",
  "config:\n  xdebug: true\n",
])("recognizes a legacy local layer beside live canonical variants (%#)", async (content) => {
  const canonicalFile = join(root, ".lando.yml");
  const conflictingLayer = join(root, ".lando.local.yml");
  await writeFile(canonicalFile, nativeRecipe);
  await writeFile(conflictingLayer, content);

  const result = await Effect.runPromise(Effect.result(load()));

  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "LandofileDialectMixError",
    canonicalFile,
    conflictingLayer,
  });
});

test.each([
  "unknown: true\n",
  "runtime: 4\nrecipe: lamp\nunknown: true\n",
  "services:\n  web:\n    api: 4\nunknown: true\n",
  "services:\n  web:\n    type: php:8.3\n    api: 4\nunknown: true\n",
  "services:\n  web:\n    environment:\n      overrides: yes\nunknown: true\n",
  "x-note: |\n  recipe: lamp\n  config: {}\nunknown: true\n",
  "proxy:\n  web:\n    - web.lndo.site\nunknown: true\n",
  "config:\n  xdebug: true\n",
  "runtime: 4\nservices:\n  web:\n    type: php:8.3\n    prot: 80\n",
])("preserves the v4 error when content is ambiguous: %s", async (content) => {
  // Given
  await writeFile(join(root, ".lando.yml"), content);
  // When
  const result = await Effect.runPromise(Effect.result(load()));
  // Then
  expect(Result.isFailure(result) && result.failure._tag).toBe("LandofileValidationError");
});

test.each([
  ["name: native\n", "config:\n  xdebug: true\n", "LandofileValidationError"],
  ["name: native\nunknown: true\n", "services: {web: {overrides: {}}}\n", "LandofileParseError"],
  ["name: native\n", "services:\n  web:\n    image: alpine\n      overrides: yes\n", "LandofileParseError"],
  [nativeRecipe, "config: {xdebug: true}\ninvalid: [\n", "LandofileParseError"],
] as const)("keeps the native error without a valid dialect pair (%#)", async (base, local, tag) => {
  await writeFile(join(root, ".lando.yml"), base);
  await writeFile(join(root, ".lando.local.yml"), local);

  const result = await Effect.runPromise(Effect.result(load()));

  expect(Result.isFailure(result) && result.failure._tag).toBe(tag);
});

test.each([
  [
    "the header Lando writes",
    `# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\nname: native\n`,
  ],
  ["a recipe id", "name: native\nrecipe:\n  id: lamp\n"],
])("keeps the native error of a Lando 4 file with %s", async (_name, marked) => {
  const broken = `${marked}services:\n  web:\n    overrides: {}\n`;
  await writeFile(join(root, ".lando.yml"), broken);
  const canonical = await Effect.runPromise(Effect.result(load()));
  expect(Result.isFailure(canonical) && canonical.failure._tag).toBe("LandofileValidationError");

  await writeFile(join(root, ".lando.yml"), "name: native\n");
  await writeFile(join(root, ".lando.local.yml"), broken);
  const local = await Effect.runPromise(Effect.result(load()));
  expect(Result.isFailure(local) && local.failure._tag).toBe("LandofileValidationError");
});

test.each([
  ["the only file", { ".lando.dist.yml": "name: a\nrecipe: lamp\n" }, ".lando.dist.yml"],
  [
    "settings in another file",
    { ".lando.yml": "name: a\nrecipe: lamp\n", ".lando.local.yml": "config:\n  php: '8.3'\n" },
    ".lando.yml",
  ],
  [
    "a name in another file",
    { ".lando.yml": "name: a\nconfig:\n  php: '8.3'\n", ".lando.local.yml": "recipe: lamp\n" },
    ".lando.local.yml",
  ],
  ["an unsupported recipe", { ".lando.yml": "name: a\nrecipe: pantheon\n" }, ".lando.yml"],
])("a recipe name makes the app Lando 3: %s", async (_name, files, sourceFile) => {
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  const result = await Effect.runPromise(Effect.result(load()));
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "Lando3LandofileDetected",
    sourceFile: join(root, sourceFile),
  });
});

test.each(["runtime: 4\n", `# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n`])(
  "a recipe name in a Lando 4 file is a mistake in that file (%#)",
  async (marked) => {
    const content = `${marked}name: a\nrecipe: lamp\n`;
    for (const name of [".lando.yml", ".lando.local.yml"]) {
      await writeFile(join(root, ".lando.yml"), "name: native\n");
      await writeFile(join(root, name), content);
      const result = await Effect.runPromise(Effect.result(load()));
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "LandofileValidationError",
        issues: [{ path: ["recipe"], suggestion: expect.stringContaining("Remove the recipe line.") }],
      });
      await rm(join(root, name));
    }
  },
);

test("loads v4 catalog types even when a legacy recipe filename exists", async () => {
  // Given
  await writeFile(join(root, ".lando.yml"), "name: native\nservices:\n  web:\n    type: php:8.3\n");
  await writeFile(join(root, ".lando.recipe.yml"), "not yaml");
  // When
  const result = await Effect.runPromise(load());
  // Then
  expect(result.document.services).toMatchObject({ web: { type: "php:8.3" } });
});

test("detects the recipe filename only after canonical v4 failure", async () => {
  // Given
  await writeFile(join(root, ".lando.yml"), "unknown: true\n");
  await writeFile(join(root, ".lando.recipe.yml"), "not yaml");
  // When
  const result = await Effect.runPromise(Effect.result(load()));
  // Then
  expect(Result.isFailure(result) && result.failure._tag).toBe("Lando3LandofileDetected");
});

test.each([
  ["#".repeat(1024 * 1024), "LandofileParseError"],
  ["# é".repeat(262144), "LandofileParseError"],
  ["#\n".repeat(10000), "Lando3LandofileDetected"],
] as const)("bounds legacy parsing by bytes, not lines (%#)", async (padding, tag) => {
  // Given
  await writeFile(join(root, ".lando.yml"), `${padding}\nplugins: []\n`);
  // When
  const result = await Effect.runPromise(Effect.result(load()));
  // Then
  expect(Result.isFailure(result) && result.failure._tag).toBe(tag);
});

test("does not classify a service api value split by the parser's byte cap", async () => {
  const start = "services:\n  web:\n";
  const end = "    api: 30\n";
  await writeFile(
    join(root, ".lando.yml"),
    `${start}#${"x".repeat(1024 * 1024 - start.length - end.length)}\n${end}`,
  );

  const result = await Effect.runPromise(Effect.result(load()));

  expect(Result.isFailure(result) && result.failure._tag).toBe("LandofileParseError");
});

test("preserves a recovery conflict instead of classifying legacy content", async () => {
  // Given
  await writeFile(join(root, ".lando.yml"), "recipe: lamp\nconfig: {}\n");
  const failure = new ManagedFileTransactionError({
    reason: "conflict",
    phase: "recover",
    path: ".lando.yml",
    cause: "invariant",
    conflicting: [".lando.yml"],
    pending: [".lando.local.yml"],
    remediation: "Resolve the journal.",
  });
  // When
  const result = await Effect.runPromise(
    loadLandofileLayers(root, join(root, ".lando.yml"), {
      ports: makeTestLandofilePorts(root),
      templates: { modules: [] },
      snapshotBoundary: snapshotBoundaryWithReadiness({ ensureConsistent: () => Effect.fail(failure) }),
    }).pipe(Effect.result),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "ManagedFileTransactionError",
    reason: "conflict",
    conflicting: [".lando.yml"],
    pending: [".lando.local.yml"],
  });
});

test("detects legacy raw keys after a native syntax error", async () => {
  // Given
  await writeFile(join(root, ".lando.yml"), "recipe: lamp\nconfig: {}\nmounts:\n  - {a: 1}\n");
  // When
  const result = await Effect.runPromise(Effect.result(load()));
  // Then
  expect(Result.isFailure(result) && result.failure._tag).toBe("Lando3LandofileDetected");
});

const TEXT_ROUTE = "proxy:\n  web:\n    - x.lndo.site\nservices:\n  web:\n    type: php:8.3\n    nope: 1\n";
const HINT = "If this file is from Lando 3, convert it with `lando app:config:translate --from lando3`.";
test("lint shows the errors of a Lando 4 file beside one that has to be converted", async () => {
  await writeFile(join(root, ".lando.yml"), "name: app\nrecipe: lamp\n");
  const local = "services:\n  web:\n    prot: 3000\n";
  const findings = async (content: string) => {
    await writeFile(join(root, ".lando.local.yml"), content);
    const { violations } = await Effect.runPromise(lintLandofile({ cwd: root }));
    return violations.map(({ reason, path }) => reason ?? path.join("."));
  };
  expect(await findings(`runtime: 4\n${local}`)).toEqual(["services.web.prot", "Lando3LandofileDetected"]);
  // Conversion reads this one as Lando 3.
  expect(await findings(local)).toEqual(["Lando3LandofileDetected"]);
});

test("an invalid file that could be Lando 3 keeps its error and names the conversion", async () => {
  for (const name of [".lando.yml", ".lando.local.yml"]) {
    await writeFile(join(root, ".lando.yml"), "name: app\n");
    await writeFile(join(root, name), TEXT_ROUTE);
    const failure = await Effect.runPromise(load().pipe(Effect.flip));
    expect(failure).toMatchObject({
      _tag: "LandofileValidationError",
      remediation: expect.stringMatching(/\S\nIf this file is from Lando 3/u),
    });
    expect("remediation" in failure && failure.remediation).toContain(HINT);
    const { violations } = await Effect.runPromise(lintLandofile({ cwd: root }));
    expect(violations.map(({ suggestion }) => suggestion)).toEqual([expect.stringContaining(HINT)]);
    // A flow mapping, which Lando 4 does not read at all.
    await writeFile(
      join(root, name),
      TEXT_ROUTE.replace("  web:\n    type: php:8.3\n    nope: 1", "  web: {type: php:8.3}"),
    );
    expect(await Effect.runPromise(load().pipe(Effect.flip))).toMatchObject({
      _tag: "LandofileParseError",
      remediation: expect.stringMatching(/type: php:8\.3\nIf this file [^\n]+$/u),
    });
    await rm(join(root, name));
  }
});

test.each([
  ["runtime: 4", `runtime: 4\n${TEXT_ROUTE}`],
  ["runtime: 4 beside something of Lando 3", `runtime: 4\nconfig: {}\n${TEXT_ROUTE}`],
  ["the header", `# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n${TEXT_ROUTE}`],
  ["a recipe mapping", nativeRecipe.replace("php:8.3", "php:8.3\n          nope: 1") + TEXT_ROUTE],
  ["no text route", TEXT_ROUTE.replace("- x.lndo.site", "- hostname: x.lndo.site")],
])("an invalid file with %s gets no hint about Lando 3", async (_name, text) => {
  await writeFile(join(root, ".lando.yml"), text);
  const failure = await Effect.runPromise(load().pipe(Effect.flip));
  expect(failure._tag).toBe("LandofileValidationError");
  expect(JSON.stringify(failure)).not.toContain("Lando 3");
});

test("preserves a syntax error without legacy evidence", async () => {
  // Given
  await writeFile(join(root, ".lando.yml"), "mounts:\n  - {a: 1}\n");
  // When
  const result = await Effect.runPromise(Effect.result(load()));
  // Then
  expect(Result.isFailure(result) && result.failure._tag).toBe("LandofileParseError");
});

test("preserves the exact original failure object when the hint is ambiguous", async () => {
  // Given
  const sourceFile = join(root, ".lando.yml");
  const original = new LandofileParseError({
    message: "native failure",
    filePath: sourceFile,
    line: 2,
    column: 3,
    remediation: `Correct the YAML syntax in ${sourceFile} at line 2.`,
  });
  // When
  const result = await Effect.runPromise(
    Effect.result(legacyLoadFailure(original, "name: native\n", { appRoot: root, sourceFile })),
  );
  // Then
  expect(Result.isFailure(result) && result.failure).toBe(original);
});
