import { expect, test } from "bun:test";
import { LandofileAuthoringFragment } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { isResidualDiagnostic } from "../src/claims.ts";
import { lowerCatalogCommon } from "../src/lower-catalog-common.ts";
import type { ServiceLoweringContext } from "../src/lowering-contract.ts";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator, testPorts } from "./fixtures/test-ports.ts";

const ctx: ServiceLoweringContext = {
  serviceFacts: testPorts().serviceFacts,
  serviceName: "app",
  keyPath: ["services", "app"],
  fallbackSourceId: ".lando.yml",
  occurrenceAt: () => undefined,
  topLevel: { excludes: [], includes: [] },
};

test.each([
  ["mysql", "5.7", ["5.7", "8.0"]],
  ["go", "1.26", ctx.serviceFacts.go?.versions ?? []],
] as const)("pins the exact Lando 3 %s default when the catalog ships it", (type, version, versions) => {
  // Given a catalog that ships the legacy default alongside a newer release.
  const context = { ...ctx, serviceFacts: { ...ctx.serviceFacts, [type]: { versions } } };
  // When lowering an unversioned service.
  const result = lowerCatalogCommon({ type }, context);
  // Then the old default is preserved explicitly, without requesting review.
  expect(result.patch).toEqual({ type: `${type}:${version}` });
  expect(result.diagnostics).toEqual([
    expect.objectContaining({ kind: "rewritten", keyPath: [...ctx.keyPath, "type"] }),
  ]);
  expect(result.blocked).toBeUndefined();
});

test("narrows the Lando 3 default when only its release line ships", () => {
  // Given phpMyAdmin's 5.1 default and the shipped 5 line.
  const service = { type: "phpmyadmin" };
  // When lowering the default.
  const result = lowerCatalogCommon(service, ctx);
  // Then the line is pinned and the lost exact release requires review.
  expect(result.patch).toEqual({ type: "phpmyadmin:5" });
  expect(result.diagnostics).toEqual([
    expect.objectContaining({ kind: "needs-review", keyPath: [...ctx.keyPath, "type"] }),
  ]);
  expect(result.blocked).toBeUndefined();
});

test("emits no default note when the type publishes no versions", () => {
  // Given Apache has a Lando 3 default but publishes no Lando 4 versions.
  const service = { type: "apache" };
  // When lowering it.
  const result = lowerCatalogCommon(service, ctx);
  // Then its bare type is preserved silently.
  expect(result.patch).toEqual(service);
  expect(result.diagnostics).toEqual([]);
  expect(result.blocked).toBeUndefined();
});

test.each([
  ["node:24.7.0", "node:24"],
  ["php:8.2.10", "php:8.2"],
] as const)("requests review when exact release %s narrows", (type, expected) => {
  // Given an exact legacy release within a shipped line.
  const service = { type };
  // When lowering it.
  const result = lowerCatalogCommon(service, ctx);
  // Then the shipped line is emitted with one type-level review.
  expect(result.patch).toEqual({ type: expected });
  expect(result.diagnostics).toEqual([
    expect.objectContaining({ kind: "needs-review", keyPath: [...ctx.keyPath, "type"] }),
  ]);
});

test.each([
  ["mysql:8.1", "mysql:8.4"],
  ["mysql:99", "mysql:9.7"],
  ["mysql:latest", "mysql:8.0"],
  ["mysql:custom", "mysql:8.0"],
  ["mssql:2017-latest", "mssql:2019"],
  ["mssql", "mssql:2019"],
  ["node", "node:22"],
  ["node:18-alpine", "node:22"],
  ["php", "php:8.1"],
  ["php:8", "php:8.1"],
  ["php:5.6", "php:8.1"],
  ["tomcat", "tomcat:9"],
] as const)("converts legacy %s to %s with one version review", async (type, selected) => {
  const result = await Effect.runPromise(
    makeTestTranslator().translate(
      documentSet([document(".lando.yml", `services: { app: { type: '${type}' } }`)]),
    ),
  );
  expect(result.outputs[0]?.fragment).toHaveProperty("services.app.type", selected);
  const reviews = result.diagnostics.filter(
    ({ kind, keyPath, remediation }) =>
      kind === "needs-review" && keyPath.at(-1) === "type" && remediation?.includes("services.app.type"),
  );
  expect(reviews).toHaveLength(1);
  if (type === "php:5.6") expect(reviews[0]?.remediation).toMatch(/check.*PHP 8\.1/i);
});

test("groups version changes across files separately from exact release narrowing", async () => {
  const result = await Effect.runPromise(
    makeTestTranslator().translate(
      documentSet([
        document(".lando.yml", "services: {db: {type: 'mysql:8.1'}}"),
        {
          ...document(".lando.local.yml", "services: {worker: {type: node}, web: {type: 'php:8.2.10'}}"),
          layerId: "local",
        },
      ]),
    ),
  );
  expect(result.outputs[0]?.fragment).toHaveProperty("services.db.type", "mysql:8.4");
  expect(result.outputs[1]?.fragment).toMatchObject({
    services: { worker: { type: "node:22" }, web: { type: "php:8.2" } },
  });
  const reviews = result.diagnostics.filter(
    ({ kind, keyPath, compatibility }) =>
      kind === "needs-review" && !compatibility && keyPath.at(-1) === "type",
  );
  expect(reviews).toHaveLength(2);
  expect(reviews).toContainEqual(expect.objectContaining({ keyPath: ["services", "web", "type"] }));
  expect(reviews).toContainEqual(
    expect.objectContaining({
      remediation: expect.stringMatching(/(?=.*services\.db\.type)(?=.*services\.worker\.type)/u),
    }),
  );
});

test.each([
  ["mysql:5.6", "mysql", "overrides: {image: 'example/custom:1'}", undefined],
  ["php:7.4", "php:8.1", "overrides: {image: 'example/custom:1'}", undefined],
  ["php:7.4", "php:8.1", "api: 3, image: 'example/custom:1'", undefined],
  ["node:23", "node:24", "overrides: {image: 'example/custom:1'}", undefined],
  ["go:1.20", "go:1.26", "overrides: {image: 'example/custom:1'}", undefined],
  ["python:2.7", "python:3.11", "overrides: {image: 'example/custom:1'}", undefined],
  ["ruby:custom", "ruby:4.1", "overrides: {image: 'example/custom:1'}", undefined],
  ["solr:custom", "solr", "overrides: {image: 'example/custom:1'}", undefined],
  ["node:18", "node:22", "api: 3, image: 'example/custom:1'", "Node.js 18 to 22"],
] as const)("translates %s to %s with the image the builder read", async (type, selected, image, move) => {
  const result = await Effect.runPromise(
    makeTestTranslator().translate(
      documentSet([document(".lando.yml", `services: {app: {type: '${type}', ${image}}}`)]),
    ),
  );
  const fragment = result.outputs[0]?.fragment;
  expect(fragment).toHaveProperty("services.app.type", selected);
  const reviews = result.diagnostics.filter(
    ({ kind, keyPath, compatibility }) =>
      kind === "needs-review" && !compatibility && (keyPath.at(-1) === "type" || keyPath.length === 0),
  );
  if (move === undefined) {
    expect(fragment).toHaveProperty("services.app.image", "example/custom:1");
    expect(reviews).toEqual([]);
  } else {
    expect(fragment).not.toHaveProperty("services.app.image");
    expect(reviews).toEqual([expect.objectContaining({ message: expect.stringContaining(move) })]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "dropped",
        keyPath: ["services", "app", "image"],
      }),
    );
  }
});

test("strictly decodes every translated layer with version notes and no residual diagnostics", async () => {
  // Given defaults, exact releases, and a local layer.
  const input = documentSet([
    document(
      ".lando.yml",
      "services: {db: {type: mysql}, node: {type: node}, admin: {type: phpmyadmin}, web: {type: apache}, php: {type: php}, exact: {type: node:24.7.0}}",
    ),
    { ...document(".lando.local.yml", "services: {db: {portforward: true}}"), layerId: "local" },
  ]);
  // When translating the full document set.
  const result = await Effect.runPromise(makeTestTranslator().translate(input));
  // Then every emitted layer is strict authoring data and every key is accounted for.
  expect(result.outputs).toHaveLength(2);
  for (const output of result.outputs) {
    expect(() =>
      Schema.decodeUnknownSync(LandofileAuthoringFragment, { onExcessProperty: "error" })(output.fragment),
    ).not.toThrow();
  }
  expect(result.outputs[0]?.fragment).toHaveProperty("services.admin.type", "phpmyadmin:5");
  expect(result.outputs[0]?.fragment).toHaveProperty("services.exact.type", "node:24");
  expect(result.diagnostics.filter(isResidualDiagnostic)).toEqual([]);
});
