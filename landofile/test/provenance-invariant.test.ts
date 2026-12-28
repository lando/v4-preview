import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { evaluateTemplateEither, parseExpressionEither } from "@lando/sdk/expressions";
import {
  type ValueOrigins,
  isLandofileOverride,
  isLandofileReset,
  keyValueEntryPath,
} from "@lando/sdk/landofile";
import { Effect, Predicate, Result } from "effect";
import { composeIncludeDefaults } from "../src/include-compose-defaults.ts";
import { LANDOFILE_LAYER_POSITIONS } from "../src/layers.ts";
import type { AuthoredDocument, AuthoredOrigin, SourceDocument } from "../src/provenance.ts";
import { composeLandofileRootLayers, loadLandofileLayers } from "../src/service.ts";
import { expectedGoldenOutcome, readGoldenCorpus } from "./pipeline/golden-corpus-expectation.ts";
import { provenanceIn } from "./provenance-support.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";
import { approvedTypeScriptFixture } from "./typescript-approval-fixture.ts";

type Path = readonly (string | number)[];
const repoRoot = resolve(import.meta.dirname, "../..");
const scratch = await mkdtemp(join(tmpdir(), "lando-provenance-invariant-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));
const inputs = {
  ports: makeTestLandofilePorts(join(scratch, "cache"), join(scratch, "includes")),
  stateStore: makeTestLandofileStateStore(),
  templates: { modules: [] },
};

function unwrap(value: unknown): unknown {
  if (isLandofileOverride(value)) return unwrap(value.value);
  if (isLandofileReset(value)) return undefined;
  return value;
}

function authoredValueAt(document: unknown, path: Path): unknown {
  let value = document;
  for (const key of path) {
    value = unwrap(value);
    if (!Predicate.isObjectOrArray(value)) return undefined;
    value = Reflect.get(value, key);
  }
  return unwrap(value);
}

function exactOriginAt(
  origins: ValueOrigins<AuthoredOrigin> | undefined,
  path: Path,
): ValueOrigins<AuthoredOrigin> {
  let cursor = origins;
  for (const key of path) cursor = cursor?.children.get(key);
  expect(cursor, `Missing exact origin at ${JSON.stringify(path)}`).toBeDefined();
  if (cursor === undefined) throw new Error(`Missing origin at ${JSON.stringify(path)}`);
  return cursor;
}

function* scalarLeaves(value: unknown, path: Path = []): Generator<{ path: Path; value: unknown }> {
  const unwrapped = unwrap(value);
  if (Predicate.isObjectOrArray(unwrapped)) {
    for (const [key, child] of Object.entries(unwrapped)) {
      const segment = Array.isArray(unwrapped) ? Number(key) : key;
      yield* scalarLeaves(child, [...path, segment]);
    }
    return;
  }
  yield { path, value: unwrapped };
}

// The retained fragment knows how it was acquired, even through a nested or conditional include.
function composeFragmentDocuments(documents: readonly SourceDocument[], appRoot: string) {
  const fragments = new Map<SourceDocument, unknown>();
  for (const source of documents) {
    if (source.include?.kind !== "compose" || !Predicate.isObject(source.document)) continue;
    const roots =
      source.include.location === "app" ? { appRoot, sourceRoot: dirname(source.file) } : undefined;
    fragments.set(source, composeIncludeDefaults(source.document, roots));
  }
  return fragments;
}

function assertProvenance(document: AuthoredDocument, appRoot: string): number {
  const documents = document.provenance.documents;
  const origins = document.provenance.origins;
  const composeFragments = composeFragmentDocuments(documents, appRoot);
  let checked = 0;
  for (const { path, value } of scalarLeaves(document.value)) {
    const { source } = exactOriginAt(origins, path);
    const retained = documents.find(({ file, layer }) => file === source.file && layer === source.layer);
    expect(
      retained,
      `Unretained source for ${JSON.stringify(path)}: ${JSON.stringify(source)}`,
    ).toBeDefined();
    if (retained === undefined) throw new Error(`Unretained source ${source.file}`);
    const composeFragment = composeFragments.get(retained);
    let authored =
      composeFragment === undefined
        ? authoredValueAt(retained.document, source.path)
        : // Injected defaults point at their service; extend the origin by the composed suffix.
          authoredValueAt(composeFragment, [...source.path, ...path.slice(source.path.length)]);
    if (
      typeof authored === "string" &&
      typeof source.path.at(-1) === "number" &&
      typeof path.at(-1) === "string" &&
      keyValueEntryPath(source.path)
    ) {
      // A projected assignment retains its original list index. Check both its name and its value.
      const equal = authored.indexOf("=");
      expect(path.at(-1)).toBe(equal < 0 ? authored : authored.slice(0, equal));
      authored = equal < 0 ? "" : authored.slice(equal + 1);
    }
    checked++;
    if (
      typeof authored === "string" &&
      /^\s*\{\{[\s\S]*\b(?:load|import)\s*\([\s\S]*\}\}\s*$/.test(authored)
    ) {
      // load()/import() run before prepareOverlay. Produced descendants and escaped
      // text have no authored counterpart: their cursor must name the expression itself.
      continue;
    }
    if (
      typeof authored === "string" &&
      typeof value === "string" &&
      path.length === 3 &&
      path[0] === "includes" &&
      path[2] === "source" &&
      authoredValueAt(retained.document, [...source.path.slice(0, -1), "kind"]) === "tooling"
    ) {
      // resolveToolingIncludeSourceRoots may absolutize a tooling file relative
      // to its declaring document, not the root app or the winning outer layer.
      expect(resolve(dirname(source.file), value), JSON.stringify(path)).toBe(
        resolve(dirname(source.file), authored),
      );
    } else {
      const template =
        typeof authored === "string"
          ? parseExpressionEither(authored, { filePath: source.file, bareShellParameters: "preserve" })
          : undefined;
      const literal =
        template !== undefined &&
        Result.isSuccess(template) &&
        template.success.segments.every(
          (segment) => segment.kind === "LiteralSegment" || segment.kind === "CommentSegment",
        )
          ? Result.getOrThrow(evaluateTemplateEither(template.success, {}))
          : authored;
      expect(value, `${JSON.stringify(path)} from ${JSON.stringify(source)}`).toEqual(literal);
    }
  }
  return checked;
}

// Match the guide golden-corpus enumeration, including TS forms and roots whose
// only authored layer is base/local; compose each app directory once.
const basenames = `{${LANDOFILE_LAYER_POSITIONS.map(({ basename }) => basename).join(",")}}`;
const fixtureFiles = ["docs/guides/**/fixtures/**", "recipes/*/.scaffold/**"]
  .flatMap((directory) => [
    ...new Bun.Glob(`${directory}/${basenames}.{yml,ts}`).scanSync({ cwd: repoRoot, dot: true }),
  ])
  .sort();
const fixtureRoots = [...new Set(fixtureFiles.map(dirname))];
const outcomes: { fixture: string; leaves?: number; reason?: string }[] = [];
// A guide fixture that cannot compose offline must fail with the load error the golden corpus records.
const golden = await readGoldenCorpus();

describe("composed Landofile provenance invariant", () => {
  for (const fixture of fixtureRoots) {
    test(fixture, async () => {
      // Given: a real guide or recipe scaffold app and isolated offline test ports.
      const root = join(repoRoot, fixture);
      // When: compose through the fold, without runtime finalization/defaults.
      const result = await Effect.runPromise(
        composeLandofileRootLayers(root, inputs).pipe(
          Effect.provide(approvedTypeScriptFixture(root)),
          Effect.result,
        ),
      );
      // Then: every composed scalar has exact, retained, value-faithful provenance.
      if (Result.isFailure(result)) {
        expect(expectedGoldenOutcome(golden, fixture), `${fixture}: ${result.failure.message}`).toEqual({
          invalid: { status: "invalid", tag: result.failure._tag },
        });
        outcomes.push({ fixture, reason: `${result.failure._tag}: ${result.failure.message}` });
        return;
      }
      outcomes.push({ fixture, leaves: assertProvenance(result.success.merged, root) });
    });
  }

  test("checks a non-vacuous fixture corpus and reports acquisition exclusions", () => {
    // Given: all enumerated fixture compositions have completed.
    const checked = outcomes.filter(({ leaves }) => leaves !== undefined);
    const excluded = outcomes.filter(({ reason }) => reason !== undefined);
    // When: summarize the actual coverage, including offline composition failures.
    console.info(`Provenance fixtures: ${checked.length} checked, ${excluded.length} cannot compose`);
    for (const { fixture, reason } of excluded) console.info(`${fixture}: ${reason}`);
    // Then: acquisition failures cannot turn this into an empty green test.
    expect(outcomes).toHaveLength(fixtureRoots.length);
    expect(checked.length).toBeGreaterThanOrEqual(210);
    expect(checked.every(({ leaves }) => leaves !== undefined && leaves > 0)).toBe(true);
  });

  test("tooling includes across fragment, canonical and local layers retain every scalar origin (#1625)", async () => {
    // Given: tooling membership is rebuilt after fragment filtering and layer composition.
    const root = join(scratch, "layered-tooling");
    await Bun.write(
      join(root, ".lando.yml"),
      "name: provenance\nincludes:\n  - ./fragment.yml\n  - source: ./canonical.yml\n    kind: tooling\n    namespace: canonical\n",
    );
    await Bun.write(
      join(root, "fragment.yml"),
      "includes:\n  - source: ./fragment-tools.yml\n    kind: tooling\n    namespace: fragment\n",
    );
    await Bun.write(
      join(root, ".lando.local.yml"),
      "includes:\n  - source: ./local.yml\n    kind: tooling\n    namespace: local\n  - source: ./shorthand.yml\n    kind: tooling\n    namespace: shorthand\n",
    );
    // When: inspect the post-fold document, before tooling fragments or defaults materialize.
    const { merged } = await Effect.runPromise(composeLandofileRootLayers(root, inputs));
    // Then: no composed entry may borrow the local includes ancestor's provenance.
    expect(merged.value.includes).toHaveLength(4);
    expect(assertProvenance(merged, root)).toBeGreaterThanOrEqual(13);
  });

  test("load/import descendants point at expression sites despite escaped produced text", async () => {
    // Given: both file helpers expand scalars into objects before overlay preparation.
    const root = join(scratch, "file-helpers");
    await Bun.write(join(root, "payload.json"), JSON.stringify({ nested: ["{{ app.name }} ${VALUE}", 17] }));
    await Bun.write(
      join(root, ".lando.yml"),
      `name: helpers\nx-loaded: "{{ load('./payload.json') }}"\nx-imported: "{{ import('./payload.json').value }}"\n`,
    );
    // When: compose, leaving recipe/environment expressions unmaterialized.
    const { merged, runtime } = await Effect.runPromise(composeLandofileRootLayers(root, inputs));
    // Then: produced text stays inert data with no newly compiled expression sites.
    expect(merged.value["x-loaded"]).toEqual({ nested: ["{{ app.name }} ${VALUE}", 17] });
    expect(merged.value["x-imported"]).toEqual({ nested: ["{{ app.name }} ${VALUE}", 17] });
    expect(runtime.pendingSites).toEqual([]);
    expect(assertProvenance(merged, root)).toBe(5);
    for (const key of ["x-loaded", "x-imported"]) {
      expect(exactOriginAt(merged.provenance.origins, [key, "nested", 0]).source.path).toEqual([key]);
    }
  });

  test("aliases, override ancestors and relocated keyed-list entries need no provenance exemptions", async () => {
    // Given: canonical routes move an inherited route's index; local aliases sit inside override wrappers.
    const root = join(scratch, "authored-cursors");
    await Bun.write(
      join(root, ".lando.base.yml"),
      "services:\n  web:\n    routes:\n      - hostname: inherited.test\n        port: 81\n",
    );
    await Bun.write(
      join(root, ".lando.yml"),
      "name: cursors\nservices:\n  web:\n    routes:\n      - hostname: added.test\n        port: 82\n      - hostname: inherited.test\n        port: 83\n",
    );
    await Bun.write(
      join(root, ".lando.local.yml"),
      "services:\n  other: !override\n    working_dir: /authored\n    environment:\n      DROPPED: !reset\n",
    );
    // When: fold native directives and canonical aliases.
    const { merged } = await Effect.runPromise(composeLandofileRootLayers(root, inputs));
    // Then: authored cursor equality holds without special cases for either transformation.
    expect(assertProvenance(merged, root)).toBeGreaterThanOrEqual(6);
    expect(
      exactOriginAt(merged.provenance.origins, ["services", "other", "working_dir"]).source.path,
    ).toEqual(["services", "other", "working_dir"]);
    expect(
      exactOriginAt(merged.provenance.origins, ["services", "web", "routes", 0, "port"]).source.path,
    ).toEqual(["services", "web", "routes", 1, "port"]);
  });

  test("a composed value carries one provenance record and a spread keeps it", async () => {
    // Given: an app composed from two authored layers.
    const root = join(scratch, "carried-provenance");
    await Bun.write(join(root, ".lando.yml"), "name: carried\nservices:\n  web:\n    type: node\n");
    await Bun.write(join(root, ".lando.local.yml"), "primary: web\n");
    // When: composition and finalization both hand back a value with its provenance.
    const composed = await Effect.runPromise(composeLandofileRootLayers(root, inputs));
    const compiled = await Effect.runPromise(loadLandofileLayers(root, join(root, ".lando.yml"), inputs));
    // Then: the record travels with the value, including across a spread.
    expect(assertProvenance(composed.merged, root)).toBe(3);
    for (const provenance of [composed.merged.provenance, provenanceIn(compiled)]) {
      expect(provenance?.documents.map(({ file }) => file)).toEqual([
        join(root, ".lando.yml"),
        join(root, ".lando.local.yml"),
      ]);
      expect(
        [["services", "web", "type"], ["primary"]].map(
          (path) => exactOriginAt(provenance?.origins, path).source,
        ),
      ).toEqual([
        { file: join(root, ".lando.yml"), layer: "canonical", path: ["services", "web", "type"] },
        { file: join(root, ".lando.local.yml"), layer: "local", path: ["primary"] },
      ]);
    }
    expect(provenanceIn({ ...composed.merged })).toBe(composed.merged.provenance);
    expect(provenanceIn({ ...compiled })).toBe(provenanceIn(compiled));
    expect(provenanceIn(compiled)?.appRoot).toBe(root);
    // And: a hand-built record with no carried provenance is distinguishable, never repaired.
    expect(provenanceIn({ name: "carried" })).toBeUndefined();
  });
});

test.each(["", "!override "])(
  "a kind: compose fragment retains the source of defaults and merged assignments with includes: %s",
  async (directive) => {
    const root = join(scratch, directive ? "compose-override" : "compose-assignments");
    await Bun.write(
      join(root, "compose.yaml"),
      "services:\n  postgres:\n    image: postgres:17\n    environment: [A=one=two]\n",
    );
    await Bun.write(
      join(root, ".lando.yml"),
      `name: compose-source\nincludes: ${directive}[{ source: ./compose.yaml, kind: compose }]\nservices:\n  postgres:\n    environment: { B: three }\n`,
    );
    const { merged } = await Effect.runPromise(composeLandofileRootLayers(root, inputs));
    expect(merged.value.services).toMatchObject({
      postgres: { type: "compose", environment: { A: "one=two", B: "three" } },
    });
    expect(assertProvenance(merged, root)).toBeGreaterThanOrEqual(5);
  },
);
