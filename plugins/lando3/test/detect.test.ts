import { describe, expect, it } from "bun:test";
import { parseLandofile } from "@lando/sdk/landofile";
import type { ConfigTranslateDocument } from "@lando/sdk/schema";
import { ConfigTranslateSourceId, LandofileAuthoringShape, PortablePath } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { LANDO3_TRANSLATOR_ID } from "../src/contract.ts";
import { detectLando3 } from "../src/detect.ts";
import { type Lando3Signal, lando3Signals } from "../src/signals.ts";
import { sourceLayerForDocument } from "../src/source-layers.ts";

const document = (content: string, source = ".lando.yml"): ConfigTranslateDocument => ({
  sourceId: ConfigTranslateSourceId.make(source),
  layerId: "canonical",
  mediaType: "application/yaml",
  contentDigest: `sha256:${"0".repeat(64)}`,
  bytes: new TextEncoder().encode(content),
});
const detect = (documents: ReadonlyArray<ConfigTranslateDocument>) =>
  Effect.runSync(detectLando3({ documents }));

it("resolves translation layers from filenames before declared layer ids", () => {
  expect(sourceLayerForDocument(document("", "nested/.lando.recipe.yml"))).toBe("recipe");
  expect(sourceLayerForDocument(document("", "C:\\app\\.lando.local.yaml"))).toBe("local");
  expect(sourceLayerForDocument({ ...document("", "opaque-id"), layerId: "dist" })).toBe("dist");
  expect(sourceLayerForDocument({ ...document("", "opaque-id"), layerId: "foreign" })).toBe("canonical");
  expect(
    sourceLayerForDocument({ ...document("", ".lando.recipe.yml"), path: PortablePath.make(".lando.yml") }),
  ).toBe("canonical");
});

const positives: ReadonlyArray<readonly [string, ReadonlyArray<Lando3Signal>]> = [
  ["recipe: drupal10\nconfig: {}", ["recipe-name"]],
  ["recipe: drupal", ["recipe-name"]],
  ["lando: ^4\nrecipe: drupal\nconfig: {}", ["recipe-name"]],
  ["services: {web: {api: 3}}", ["service-api-3"]],
  ["services: {web: {api: 3, type: lando, services: {image: nginx}}}", ["service-api-3", "nested-services"]],
  [
    "services: {web: {api: 3, type: compose, services: {image: nginx}}}",
    ["service-api-3", "nested-services"],
  ],
  ["services: {web: {type: lando, services: {image: nginx}}}", ["nested-services"]],
  ["services: {web: {type: compose, services: {image: nginx}}}", ["nested-services"]],
  ["services: {web: {overrides: {}}}", ["service-overrides"]],
  ["services: {web: {build_as_root: []}}", ["build-as-root"]],
  ["services: {web: {run_as_root: []}}", ["run-as-root"]],
  ["services: {web: {build_internal: []}}", ["build-internal"]],
  ["services: {web: {run_internal: []}}", ["run-internal"]],
  ["tooling: {php: {options: {}}}", ["tooling-options"]],
  ["tooling: {install: {cmd: [{web: composer install}, {node: npm install}]}}", ["tooling-service-commands"]],
  ["services: {db: {portforward: false}}", ["service-portforward"]],
  ["services: {web: {api: 4, type: l337, image: nginx}}", ["l337"]],
  ['services: {web: {api: 4, type: lando, ports: ["8080/http", "9090:90"]}}', ["http-port"]],
  ['services: {web: {api: 4, type: lando, ports: ["8443:443/https"]}}', ["http-port"]],
  ["proxy: {web: [app.lndo.site]}\nservices: {web: {type: php:8.3}}", ["proxy"]],
  ["compose: []", ["compose"]],
  ["pluginDirs: []", ["plugin-dirs"]],
  ["plugins: {}", ["plugins"]],
  ["excludes: []", ["excludes"]],
];

describe("Lando 3 snapshot detection", () => {
  for (const [yaml, signals] of positives) {
    it(`reports exactly ${signals.join(", ")} when given ${yaml}`, () => {
      const input = document(yaml);
      const actual = lando3Signals(input);
      expect(actual).toEqual(signals);
      const weak = ["compose", "plugin-dirs", "plugins", "excludes"];
      expect(detect([input])).toEqual([
        {
          translator: LANDO3_TRANSLATOR_ID,
          sourceIds: [input.sourceId],
          confidence: signals.some((signal) => !weak.includes(signal)) ? "exact" : "likely",
          summary: expect.any(String),
        },
      ]);
      for (const signal of signals) expect(detect([input])[0]?.summary).toContain(signal);
    });
  }

  const withoutSignals = [
    "services: {web: {type: php:8.3}}",
    "services: {web: {api: 4}}",
    "name: valid-v4\nservices: {web: {image: nginx}}",
    "lando: ^4\nrecipe: drupal",
    "config: {}",
    "name: unmarked",
    'lando: "^4"',
    'services: {web: {api: "3"}}',
    "services: {web: {api: 4, type: lando, services: {image: nginx}}}",
    "services: {web: {type: php:8.4, services: {image: nginx}}}",
    "services: {web: {type: compose, services: []}}",
    "services: {web: {build: [], run: [], config: {}, plugins: []}}",
    "tooling: {php: {cmd: php}}",
    "tooling: {php: {cmd: []}}",
    "tooling: {php: {cmd: [php, -v]}}",
    "tooling: {php: {cmd: [{web: php, node: node}]}}",
    "tooling: {php: {cmd: [{web: php}, other]}}",
    "tooling: {php: {cmd: [{web: 3}]}}",
    "lando: ^4\nproxy: {web: [app.lndo.site]}",
    "lando: ^4\nservices: {web: {type: node:24, prot: 3000}}",
    'lando: ^4\nservices: {web: {type: node:24, ports: ["8080/http"]}}',
    "x-example: {services: {web: {api: 3}}, plugins: {}}",
    "services: {web: false, db: null}\ntooling: {php: false}",
    "tooling: {php: {cmd: !import /does-not-exist/script.sh}}",
    "services: !load /does-not-exist/services.yml",
    "services: {web: !load {api: 3}}",
    "name: [unterminated",
    "plugins: {}\nservices: [unterminated",
  ];
  for (const yaml of withoutSignals) {
    it(`never reports more than a possible match when given ${yaml}`, () => {
      const input = document(yaml);
      expect(lando3Signals(input)).toEqual([]);
      expect(detect([input]).filter(({ confidence }) => confidence !== "possible")).toEqual([]);
    });
  }

  it("detects the pinned kitchen-sink corpus exactly", async () => {
    const yaml = await Bun.file(new URL("./fixtures/lando3/kitchen-sink.lando.yml", import.meta.url)).text();
    const input = document(yaml);
    expect(detect([input])).toMatchObject([
      { translator: "lando3", confidence: "exact", sourceIds: [input.sourceId] },
    ]);
  });

  it("detects .lando.recipe.yml by its name, along with the files that convert with it", () => {
    const base = document("name: base");
    const recipe = document("name: innocuous", ".lando.recipe.yml");
    expect(lando3Signals(recipe)).toEqual(["recipe-layer"]);
    expect(detect([base, recipe])).toMatchObject([
      { confidence: "exact", sourceIds: [recipe.sourceId, base.sourceId] },
    ]);
  });
  it("prefers the supplied path over the source identity", () => {
    const recipe = {
      ...document("name: innocuous", "snapshot-1"),
      path: PortablePath.make(".lando.recipe.yml"),
    };
    expect(detect([recipe])).toMatchObject([{ confidence: "exact", sourceIds: [recipe.sourceId] }]);
  });
  it("matches only Landofiles in the app root", () => {
    expect(
      detect([
        document("services: {web: {api: 3}}", "nested/.lando.yml"),
        document("services: {web: {api: 3}}", ".lando.recipe.yml/.lando.yml"),
        document("services: {web: {api: 3}}", "compose.yml"),
      ]),
    ).toEqual([]);
  });
  for (const mediaType of ["application/yaml", "application/x-yaml", "text/yaml", "text/x-yaml"]) {
    it(`accepts YAML snapshots with media type ${mediaType}`, () => {
      expect(detect([{ ...document("plugins: {}"), mediaType }])).toMatchObject([{ confidence: "likely" }]);
    });
  }
  for (const mediaType of ["application/json", "text/plain", "application/typescript"]) {
    it(`ignores signals and filenames with media type ${mediaType}`, () => {
      expect(lando3Signals({ ...document("plugins: {}", ".lando.recipe.yml"), mediaType })).toEqual([]);
    });
  }
  it("uses tagged commands as data without opening their references", () => {
    const input = document(
      "services:\n  web:\n    build_as_root: !load /missing/build.sh\ntooling:\n  test:\n    cmd:\n      - web: !import /missing/test.sh",
    );
    expect(lando3Signals(input)).toEqual(["build-as-root", "tooling-service-commands"]);
  });
  it("reports files in load order with each signal once", () => {
    const documents = [
      document("services: {a: {api: 3}, b: {api: 3}}", ".lando.local.yml"),
      document("plugins: {}", ".lando.base.yml"),
    ];
    expect(lando3Signals(documents[0] ?? document(""))).toEqual(["service-api-3"]);
    expect(detect(documents)).toMatchObject([
      {
        sourceIds: [".lando.base.yml", ".lando.local.yml"].map((id) => ConfigTranslateSourceId.make(id)),
        confidence: "exact",
      },
    ]);
    expect(detect(documents)).toEqual(detect(documents.toReversed()));
  });
  it("returns no match for an empty document set", () => {
    expect(detect([])).toEqual([]);
  });
});

// These recipe READMEs contain CLI examples, not committed scaffold Landofiles.
// Keep realistic authoring snapshots here and schema-check them so a parse failure
// cannot masquerade as successful conservative detection.
for (const [recipe, webroot, database, command] of [
  ["drupal", "/app/web", "mariadb:11.4", "drush status"],
  ["wordpress", "/app", "mariadb:11.4", "wp core version"],
  ["lamp", "/app/public", "mysql:8.0", "php -v"],
  ["lemp", "/app/public", "mariadb:11.4", "composer install"],
] as const) {
  const yaml = `lando: "^4"
name: ${recipe}-app
recipe:
  id: ${recipe}
  version: 1.0.0
  producer:
    sourceKind: bundled
    packageName: "@lando/recipes"
    recipeId: ${recipe}
    manifestVersion: 1.0.0
    contentDigest: sha256:${"0".repeat(64)}
  options:
    php: "8.4"
services:
  appserver:
    type: php:8.4
    via: ${recipe === "lemp" ? "fpm" : "apache"}
    webroot: ${webroot}
    routes:
      - hostname: ${recipe}.lndo.site
  database:
    type: ${database}
tooling:
  check:
    service: appserver
    cmd: ${command}
`;
  for (const content of [yaml, yaml.replace('lando: "^4"\n', "")]) {
    it(`rejects valid ${recipe} v4 authoring with lando marker ${content.startsWith("lando:")}`, () => {
      const parsed = Effect.runSync(parseLandofile({ file: ".lando.yml", cwd: ".", content }));
      Schema.decodeUnknownSync(LandofileAuthoringShape, { onExcessProperty: "error" })(parsed);
      expect(detect([document(content)])).toEqual([]);
    });
  }
}
