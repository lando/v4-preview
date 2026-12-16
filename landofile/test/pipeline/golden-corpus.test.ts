import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { LandofileShape } from "@lando/sdk/schema";
import { Effect, References, Schema } from "effect";
import type { LandofileRuntimeInputs } from "../../src/ports.ts";
import { loadLandofileLayers } from "../../src/service.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "../support.ts";
import { approvedTypeScriptFixture } from "../typescript-approval-fixture.ts";
import { Golden, goldenPath } from "./golden-corpus-expectation.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

test("every guide app retains its encoded Landofile digest or tagged load failure", async () => {
  // Given
  const paths = [
    ...new Bun.Glob("docs/guides/**/fixtures/**/.lando.{yml,ts}").scanSync({
      cwd: repoRoot,
      dot: true,
    }),
  ]
    .map((path) => path.replaceAll("\\", "/"))
    .sort();
  const apps = [...new Map(paths.map((path) => [dirname(path).replaceAll("\\", "/"), path])).entries()];
  const update = process.env.UPDATE_GOLDEN === "1";
  const golden =
    update && !(await Bun.file(goldenPath).exists())
      ? { fixtures: [] }
      : Schema.decodeUnknownSync(Golden)(await Bun.file(goldenPath).json());
  const root = await mkdtemp(join(tmpdir(), "lando-golden-corpus-"));
  try {
    const inputs: LandofileRuntimeInputs = {
      ports: makeTestLandofilePorts(join(root, "cache"), join(root, "includes")),
      stateStore: makeTestLandofileStateStore(),
      templates: { modules: [], context: { env: {}, scope: "app", bootstrapLevel: "plugins" } },
    };
    // When
    const fixtures: Array<(typeof Golden.Type)["fixtures"][number]> = [];
    for (const [fixture, path] of apps) {
      const appRoot = join(repoRoot, fixture);
      const result = await Effect.runPromise(
        loadLandofileLayers(appRoot, join(repoRoot, path), inputs).pipe(
          Effect.map((landofile) => ({
            digest: sha256Hex(canonicalJson(Schema.encodeSync(LandofileShape)(landofile.document))),
          })),
          Effect.catch((error) =>
            Effect.succeed({ invalid: { status: "invalid" as const, tag: error._tag } }),
          ),
          Effect.provideService(References.TracerEnabled, false),
          Effect.provide(approvedTypeScriptFixture(appRoot)),
        ),
      );
      fixtures.push({ fixture, ...result });
    }
    expect(fixtures.length).toBeGreaterThan(0);
    if (update) await Bun.write(goldenPath, `${JSON.stringify({ fixtures }, null, 2)}\n`);
    // Then
    const expected = update ? fixtures : golden.fixtures;
    const recorded = new Map(expected.map(({ fixture, ...outcome }) => [fixture, outcome]));
    const actual = new Map(fixtures.map(({ fixture, ...outcome }) => [fixture, outcome]));
    const section = (title: string, entries: readonly string[]) =>
      entries.length === 0 ? [] : [`${title} (${entries.length}):`, ...entries.map((entry) => `  ${entry}`)];
    const report = [
      ...section(
        "Changed fixtures",
        [...actual].flatMap(([fixture, outcome]) => {
          const want = recorded.get(fixture);
          if (want === undefined || canonicalJson(want) === canonicalJson(outcome)) return [];
          return [
            `${fixture}\n    expected: ${JSON.stringify(want)}\n    actual:   ${JSON.stringify(outcome)}`,
          ];
        }),
      ),
      ...section(
        "Added fixtures",
        [...actual.keys()].filter((fixture) => !recorded.has(fixture)),
      ),
      ...section(
        "Removed fixtures",
        [...recorded.keys()].filter((fixture) => !actual.has(fixture)),
      ),
      ...section(
        "Duplicate fixtures",
        expected
          .map(({ fixture }) => fixture)
          .filter((fixture, index, all) => all.indexOf(fixture) !== index),
      ),
    ];
    const drift =
      report.length === 0
        ? ""
        : [
            "Golden corpus snapshot is out of date.",
            "",
            ...report,
            "",
            "Update it, then commit landofile/test/fixtures/golden-corpus-digests.json:",
            "  UPDATE_GOLDEN=1 bun test landofile/test/pipeline/golden-corpus.test.ts",
          ].join("\n");
    expect(drift).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
