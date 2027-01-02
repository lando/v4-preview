import { describe, expect, test } from "bun:test";
import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { LandofileAuthoringFragment, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { ClaimCursor, isResidualDiagnostic } from "../src/claims.ts";
import { lowerApi4Service } from "../src/lower-api4.ts";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator, testPorts } from "./fixtures/test-ports.ts";

const translate = async (...texts: readonly string[]) => {
  const input = documentSet(
    texts.map((text, index) => ({
      ...document(index === 0 ? ".lando.yml" : ".lando.local.yml", text),
      layerId: index === 0 ? "canonical" : "local",
    })),
  );
  const result = await Effect.runPromise(makeTestTranslator().translate(input));
  expect(result.diagnostics.filter(isResidualDiagnostic)).toEqual([]);
  return result;
};

test.each([
  {
    fields: "environment: {PGPORT: 5433}, overrides: {environment: {PGPORT: null}}",
    path: ["overrides", "environment", "PGPORT"],
  },
  { fields: 'environment: ["PGPORT=5433", "PGPORT"]', path: ["environment", 1] },
  {
    fields: "environment: {PGPORT: 5433}, overrides: {environment: {PGPORT: {bad: value}}}",
    path: ["overrides", "environment", "PGPORT"],
  },
])("rejects an unresolved winning listener when $fields", async ({ fields, path }) => {
  // Given
  const text = `services: {db: {type: postgres:17, ${fields}}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.db.port");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "unsupported",
      sourceId: ".lando.yml",
      keyPath: ["services", "db", ...path],
    }),
  );
});

test.each(["bad", "-2", "65536"])("accounts for invalid catalog port %s", async (port) => {
  // Given
  const text = `services: {web: {type: node:24, port: ${port}}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.web.port");
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      kind: "dropped",
      sourceId: ".lando.yml",
      keyPath: ["services", "web", "port"],
      message: expect.stringContaining("not a TCP port number"),
    }),
  ]);
});

test("reports authored unknown keys even when a later layer disables the service", async () => {
  // Given
  const base = "services: {web: {type: node:24, typo: x}}";
  const local = "services: {web: false}";
  // When
  const result = await translate(base, local);
  // Then
  expect(result.diagnostics.filter(({ keyPath }) => keyPath.includes("typo"))).toEqual([
    expect.objectContaining({
      kind: "dropped",
      sourceId: ".lando.yml",
      keyPath: ["services", "web", "typo"],
    }),
  ]);
});

test("removes the empty credential mapping left by native login when a database becomes Apache", async () => {
  const base = document(".lando.yml", `lando: "^4"`);
  const local = {
    ...document(".lando.local.yml", "services: {web: {type: apache}}"),
    layerId: "local" as const,
  };
  const fragment = { services: { web: { type: "mariadb:10.6", creds: {} } } };

  const result = await Effect.runPromise(
    makeTestTranslator().translate({
      ...documentSet([base, local]),
      mode: "single-layer",
      selectedSourceIds: [local.sourceId],
      writableLayerIds: ["local"],
      currentLowerV4Fragments: [{ layerId: "canonical", fragment }],
    }),
  );

  const converted = result.outputs.map(({ fragment }) =>
    Schema.encodeSync(LandofileAuthoringFragmentNative)(
      Schema.decodeUnknownSync(LandofileAuthoringFragment)(fragment),
    ),
  );
  const effective = mergeLandofiles([fragment, ...converted.filter(isPlainRecord)]);
  expect(effective).toHaveProperty("services.web.type", "apache");
  expect(effective).not.toHaveProperty("services.web.creds");
});

test.each([
  { base: "compose: [base.yml]", local: "compose: [local.yml]", path: ["compose", 0] },
  {
    base: "proxy: {web: [base.example.test]}",
    local: "proxy: {web: [local.example.test]}",
    path: ["proxy", "web", 0],
  },
  {
    base: "events: {pre-start: [echo base]}",
    local: "events: {pre-start: [echo local]}",
    path: ["events", "pre-start", 0],
  },
])("reports authored local indices for $path", async ({ base, local, path }) => {
  // Given
  const service = "services: {web: {type: node:24}}\n";
  // When
  const result = await translate(service + base, local);
  // Then
  const localDiagnostics = result.diagnostics.filter(({ sourceId }) => sourceId === ".lando.local.yml");
  expect(localDiagnostics).toContainEqual(expect.objectContaining({ keyPath: path }));
  expect(localDiagnostics.some(({ keyPath }) => keyPath.at(-1) === 1)).toBe(false);
});

describe("php.ini for a PHP service that doesn't run Lando's image", () => {
  const php = "config: {php: php.ini}";
  const type = 'type: "php:8.3"';
  test.each([
    { name: "one file sets both", texts: [`${type}, overrides: {image: acme/php}, ${php}`] },
    { name: "one file sets both with a build", texts: [`${type}, overrides: {build: .}, ${php}`] },
    { name: "a later file sets php.ini", texts: [`${type}, overrides: {image: acme/php}`, php] },
    { name: "a later file sets the image", texts: [`${type}, ${php}`, "overrides: {image: acme/php}"] },
    { name: "a later file sets a build", texts: [`${type}, ${php}`, "overrides: {build: .}"] },
  ])("becomes configFiles.php when $name", async ({ texts }) => {
    // When
    const result = await translate(...texts.map((fields) => `services: {web: {${fields}}}`));
    // Then
    const web = mergeLandofiles(
      result.outputs.map(({ fragment }) => fragment).filter(isPlainRecord),
    ).services;
    expect(web).toMatchObject({ web: { configFiles: { php: "php.ini" } } });
    expect(web).not.toHaveProperty("web.mounts");
  });

  test.each([
    { name: "image", own: { image: "acme/php" } },
    { name: "build", own: { build: { context: "." } } },
  ])("becomes configFiles.php when a converted lower file sets its $name", async ({ own }) => {
    // When
    const result = await Effect.runPromise(
      makeTestTranslator().translate({
        ...documentSet([
          document(".lando.yml", 'lando: "^4"'),
          { ...document(".lando.local.yml", `services: {web: {${php}}}`), layerId: "local" },
        ]),
        mode: "single-layer",
        selectedSourceIds: [document(".lando.local.yml", "").sourceId],
        writableLayerIds: ["local"],
        currentLowerV4Fragments: [
          { layerId: "canonical", fragment: { services: { web: { type: "php:8.3", ...own } } } },
        ],
      }),
    );
    // Then
    expect(result.outputs[0]?.fragment).toHaveProperty("services.web.configFiles.php", "php.ini");
    expect(result.outputs[0]?.fragment).not.toHaveProperty("services.web.mounts");
    expect(JSON.stringify(result.diagnostics)).not.toContain("/usr/local/etc/php");
  });

  test("a later file outside the app replaces it", async () => {
    // When
    const result = await translate(
      `services: {web: {${type}, overrides: {image: acme/php}, ${php}}}`,
      "services: {web: {config: {php: ~/php.ini}}}",
    );
    // Then
    const [first, later] = result.outputs.map(({ fragment }) => fragment);
    expect(first).toHaveProperty("services.web.configFiles.php", "php.ini");
    expect(later).toMatchObject({
      services: { web: { configFiles: { _tag: "LandofileReset" }, mounts: [{ source: "~/php.ini" }] } },
    });
  });
});

test("blocks a tagged healthcheck without reading the referenced file", async () => {
  // Given
  const text = "services: {web: {api: 4, type: lando, image: alpine, healthcheck: !load absent.yml}}";
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.web");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "unsupported",
      sourceId: ".lando.yml",
      keyPath: ["services", "web", "healthcheck"],
    }),
  );
});

test.each(["!", "!/"])("drops pathless mount include %s", async (mask) => {
  // Given
  const text = `services: {web: {api: 4, type: lando, image: alpine, mounts: [{source: ., target: /site, excludes: [${JSON.stringify(mask)}, "!cache/keep"]}]}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toHaveProperty("services.web.mounts", [
    { source: ".", target: "/site", includes: ["cache/keep"] },
  ]);
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "dropped",
      sourceId: ".lando.yml",
      keyPath: ["services", "web", "mounts", 0, "excludes", 0],
      message: expect.stringContaining("names no path"),
    }),
  );
});

test.each(["!", "!/"])("locates a pathless app mount include %s at its authored key", async (mask) => {
  // Given
  const text = `services: {web: {api: 4, type: lando, image: alpine, app-mount: {target: /app, excludes: [${JSON.stringify(mask)}, "!cache/keep"]}}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toHaveProperty("services.web.appMount.includes", ["cache/keep"]);
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "dropped",
      sourceId: ".lando.yml",
      keyPath: ["services", "web", "app-mount", "excludes", 0],
      message: expect.stringContaining("names no path"),
    }),
  );
});

test.each([".", "./"])("promotes the last long-form l337 app-root bind %s", async (source) => {
  // Given
  const text = `services: {web: {api: 4, type: l337, image: alpine, volumes: [".:/first", {type: bind, source: '${source}', target: /site, read_only: true}, "./cache:/cache"]}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toHaveProperty("services.web.appMount", {
    target: "/site",
    readOnly: true,
  });
  expect(result.outputs[0]?.fragment).toHaveProperty("services.web.volumes", [".:/first", "./cache:/cache"]);
  expect(result.diagnostics.filter(({ keyPath }) => keyPath.includes("volumes"))).toEqual([]);
});

test("claims every authored long-form bind field when promoting an l337 app mount", () => {
  // Given
  const service = {
    api: 4,
    type: "l337",
    image: "alpine",
    volumes: [{ type: "bind", source: ".", target: "/site", read_only: true }],
  };
  const ctx = {
    serviceName: "web",
    keyPath: ["services", "web"],
    fallbackSourceId: ".lando.yml",
    serviceFacts: testPorts().serviceFacts,
    occurrenceAt: () => undefined,
  };
  // When
  const result = lowerApi4Service(service, { ...ctx, cursor: new ClaimCursor(service, ctx) });
  // Then
  expect(result.patch.appMount).toEqual({ target: "/site", readOnly: true });
  for (const key of ["type", "source", "target", "read_only"]) {
    expect(result.claims).toContainEqual(["volumes", 0, key]);
  }
});

test.each([
  ["24.banana", "node:24"],
  ["24.7-rc1", "node:26"],
  ["24.", "node:24"],
  ["24.7..0", "node:26"],
])("uses the numeric prefix of %s to select %s", async (version, type) => {
  // Given
  const text = `services: {web: {type: 'node:${version}'}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toHaveProperty("services.web.type", type);
});

test("lowers API-4 string inline Dockerfiles and Dockerfile paths to build while keeping OCI refs on image", () => {
  const ctx = {
    serviceName: "web",
    keyPath: ["services", "web"],
    fallbackSourceId: ".lando.yml",
    serviceFacts: testPorts().serviceFacts,
    occurrenceAt: () => undefined,
  };
  const lower = (image: string) => {
    const service = { api: 4, image };
    return lowerApi4Service(service, { ...ctx, cursor: new ClaimCursor(service, ctx) });
  };

  expect(lower("FROM alpine:3.22\nRUN echo hi").patch).toEqual({
    type: "lando",
    tls: { cert: true },
    build: { context: ".", dockerfile_inline: "FROM alpine:3.22\nRUN echo hi" },
  });
  expect(lower("./docker/Dockerfile").patch).toEqual({
    type: "lando",
    tls: { cert: true },
    build: { context: ".", dockerfile: "./docker/Dockerfile" },
  });
  expect(lower("./docker/app.dockerfile").patch).toEqual({
    type: "lando",
    tls: { cert: true },
    build: { context: ".", dockerfile: "./docker/app.dockerfile" },
  });
  expect(lower("docker/App.dockerfile").patch).toEqual({
    type: "lando",
    tls: { cert: true },
    build: { context: ".", dockerfile: "docker/App.dockerfile" },
  });
  expect(lower("ghcr.io/org/app.dockerfile").patch).toEqual({
    type: "lando",
    tls: { cert: true },
    image: "ghcr.io/org/app.dockerfile",
  });
  expect(lower("team/app.dockerfile").patch).toEqual({
    type: "lando",
    tls: { cert: true },
    image: "team/app.dockerfile",
  });
  expect(lower("localhost:5000/my-dockerfile:latest").patch).toEqual({
    type: "lando",
    tls: { cert: true },
    image: "localhost:5000/my-dockerfile:latest",
  });
});
