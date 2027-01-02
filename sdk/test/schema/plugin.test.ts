import { describe, expect, test } from "bun:test";
import { definePlugin } from "@lando/sdk/plugins";
import {
  EmbeddingPluginPolicy,
  PluginContribution,
  PluginManifest,
  getJsonSchema,
  getJsonSchemaWithDeprecations,
} from "@lando/sdk/schema";
import { Layer, Result, Schema } from "effect";

describe("PluginManifest", () => {
  const notice = {
    since: "4.2.0",
    severity: "warn" as const,
    note: "Use the replacement surface.",
  };

  test("preserves whole-plugin deprecation notices when decoding", () => {
    const decoded = Schema.decodeUnknownSync(PluginManifest)({
      name: "@lando/legacy-plugin",
      version: "1.0.0",
      api: 4,
      deprecated: {
        since: "4.2.0",
        severity: "warn",
        note: "Use @lando/replacement-plugin.",
      },
    });

    expect(decoded.deprecated).toEqual({
      since: "4.2.0",
      severity: "warn",
      note: "Use @lando/replacement-plugin.",
    });
  });

  test("publishes deprecated in the PluginManifest JSON schema", () => {
    const jsonSchema = getJsonSchema("PluginManifest") as {
      readonly properties?: Record<string, unknown>;
    };

    expect(jsonSchema.properties).toHaveProperty("deprecated");
  });

  test("preserves deprecation notices on plugin contribution entries", () => {
    const decoded = Schema.decodeUnknownSync(PluginManifest)({
      name: "@lando/legacy-plugin",
      version: "1.0.0",
      api: 4,
      contributes: {
        commands: [{ id: "meta:legacy", summary: "Legacy command.", deprecated: notice }],
        serviceTypes: [{ id: "legacy:php", deprecated: notice }],
        serviceFeatures: [{ id: "legacy-feature", deprecated: notice }],
        providers: [{ id: "legacy-provider", deprecated: notice }],
        proxies: [{ id: "legacy-proxy", deprecated: notice }],
        globalServices: [{ id: "legacy-global", deprecated: notice }],
        downloaders: [
          {
            id: "legacy-downloader",
            module: "./downloader.ts",
            capabilities: {
              schemes: ["https"],
              memoryDownload: true,
              cacheAware: true,
              offline: false,
              mirror: false,
            },
            enabledByDefault: true,
            summary: "Legacy downloader.",
            deprecated: notice,
          },
        ],
        httpClients: [
          {
            id: "legacy-http-client",
            module: "./http-client.ts",
            enabledByDefault: true,
            summary: "Legacy HTTP client.",
            deprecated: notice,
          },
        ],
        setup: {
          flags: [{ name: "legacy-flag", type: "boolean", deprecated: notice }],
        },
      },
    });

    expect(decoded.contributes?.commands?.[0]).toEqual({
      id: "meta:legacy",
      summary: "Legacy command.",
      deprecated: notice,
    });
    expect(decoded.contributes?.globalServices?.[0]).toMatchObject({
      id: "legacy-global",
      deprecated: notice,
    });
    expect(decoded.contributes?.downloaders?.[0]).toMatchObject({
      id: "legacy-downloader",
      deprecated: notice,
    });
    expect(decoded.contributes?.httpClients?.[0]).toMatchObject({
      id: "legacy-http-client",
      deprecated: notice,
    });
    expect(decoded.contributes?.setup?.flags?.[0]).toMatchObject({ name: "legacy-flag", deprecated: notice });
  });

  test("rejects invalid deprecation notices on nested plugin contribution entries", () => {
    const decoded = Schema.decodeUnknownResult(PluginManifest)(
      {
        name: "@lando/bad-plugin",
        version: "1.0.0",
        api: 4,
        contributes: {
          commands: [{ id: "meta:bad", summary: "Bad command.", deprecated: { since: "next", note: "bad" } }],
        },
      },
      { onExcessProperty: "error" },
    );

    expect(Result.isFailure(decoded)).toBe(true);
  });

  test("strict decoding rejects excess fields inside nested deprecation notices", () => {
    const decoded = Schema.decodeUnknownResult(PluginManifest)(
      {
        name: "@lando/bad-plugin",
        version: "1.0.0",
        api: 4,
        contributes: {
          commands: [
            {
              id: "meta:bad",
              summary: "Bad command.",
              deprecated: { since: "4.2.0", severity: "warn", note: "bad", extra: true },
            },
          ],
        },
      },
      { onExcessProperty: "error" },
    );

    expect(Result.isFailure(decoded)).toBe(true);
  });

  test("defaults an omitted plugin bootstrap declaration to app", () => {
    // Given: a plugin manifest with no explicit bootstrap declaration.
    const encoded = { name: "@lando/default-bootstrap", version: "1.0.0", api: 4 };

    // When: the public manifest schema decodes it.
    const decoded = Schema.decodeUnknownSync(PluginManifest)(encoded);

    // Then: subscriber validation receives the documented app-level default.
    expect(decoded).toHaveProperty("bootstrap", "app");
  });

  test("preserves every valid explicit plugin bootstrap declaration", () => {
    for (const bootstrap of [
      "none",
      "minimal",
      "plugins",
      "commands",
      "tooling",
      "provider",
      "global",
      "scratch",
      "app",
    ] as const) {
      // Given: a plugin manifest declaring one existing bootstrap level.
      const encoded = { name: `@lando/bootstrap-${bootstrap}`, version: "1.0.0", api: 4, bootstrap };

      // When: strict manifest decoding is applied.
      const decoded = Schema.decodeUnknownResult(PluginManifest)(encoded, { onExcessProperty: "error" });

      // Then: the declaration is accepted and preserved for closure validation.
      expect(Result.isSuccess(decoded), String(Result.getFailure(decoded))).toBe(true);
      if (Result.isSuccess(decoded)) expect(decoded.success).toHaveProperty("bootstrap", bootstrap);
    }
  });

  test("rejects an unknown plugin bootstrap declaration", () => {
    // Given: a plugin manifest declaring a level outside BootstrapLevel.
    const encoded = { name: "@lando/bootstrap-invalid", version: "1.0.0", api: 4, bootstrap: "fast" };

    // When: strict manifest decoding is applied.
    const decoded = Schema.decodeUnknownResult(PluginManifest)(encoded, { onExcessProperty: "error" });

    // Then: invalid declarations cannot reach subscriber registration.
    expect(Result.isFailure(decoded)).toBe(true);
  });

  test("decodes typed certificate authority contributions", () => {
    const encoded = {
      name: "@lando/ca-test",
      version: "1.0.0",
      api: 4,
      contributes: {
        certificateAuthorities: [
          {
            id: "test-ca",
            module: "./src/ca.ts",
            defaultFor: { platform: ["linux"] },
            enabledByDefault: true,
            summary: "Test certificate authority",
            deprecated: notice,
          },
        ],
      },
    };

    const decoded = Schema.decodeUnknownResult(PluginManifest)(encoded, { onExcessProperty: "error" });

    expect(Result.isSuccess(decoded), String(Result.getFailure(decoded))).toBe(true);
    if (Result.isSuccess(decoded)) {
      expect(decoded.success.contributes?.certificateAuthorities?.[0]).toEqual(
        encoded.contributes.certificateAuthorities[0],
      );
    }
  });

  test("strict decoding rejects unknown cas contribution keys", () => {
    const decoded = Schema.decodeUnknownResult(PluginManifest)(
      {
        name: "@lando/legacy-ca",
        version: "1.0.0",
        api: 4,
        contributes: { cas: ["mkcert"] },
      },
      { onExcessProperty: "error" },
    );

    expect(Result.isFailure(decoded)).toBe(true);
  });

  test("strict decoding rejects unknown proxyServices contribution keys", () => {
    const decoded = Schema.decodeUnknownResult(PluginManifest)(
      {
        name: "@lando/legacy-proxy",
        version: "1.0.0",
        api: 4,
        contributes: { proxyServices: [{ id: "traefik", module: "./src/proxy.ts" }] },
      },
      { onExcessProperty: "error" },
    );

    expect(Result.isFailure(decoded)).toBe(true);
  });

  test("decodes typed routerServices contributions", () => {
    const encoded = {
      name: "@lando/router-test",
      version: "1.0.0",
      api: 4,
      contributes: {
        routerServices: [{ id: "traefik", module: "./src/proxy.ts" }],
      },
    };

    const decoded = Schema.decodeUnknownResult(PluginManifest)(encoded, { onExcessProperty: "error" });

    expect(Result.isSuccess(decoded), String(Result.getFailure(decoded))).toBe(true);
    if (Result.isSuccess(decoded)) {
      expect(decoded.success.contributes?.routerServices?.[0]).toEqual(encoded.contributes.routerServices[0]);
    }
  });
});

describe("EmbeddingPluginPolicy", () => {
  test("accepts a pre-resolved manifest with an already-loaded plugin module entry", () => {
    const manifest = Schema.decodeSync(PluginManifest)({
      name: "@lando/embedded",
      version: "1.0.0",
      api: 4,
    });
    const entry = definePlugin({ name: manifest.name, manifest, layer: Layer.empty });

    const decoded = Schema.decodeUnknownResult(EmbeddingPluginPolicy)({ manifests: [{ manifest, entry }] });

    expect(Result.isSuccess(decoded), String(Result.getFailure(decoded))).toBe(true);
    if (Result.isSuccess(decoded) && typeof decoded.success !== "string") {
      expect(decoded.success.manifests?.[0]?.entry).toBe(entry);
    }
  });

  test("rejects malformed pre-resolved plugin entries", () => {
    const manifest = Schema.decodeSync(PluginManifest)({
      name: "@lando/embedded",
      version: "1.0.0",
      api: 4,
    });

    const decoded = Schema.decodeUnknownResult(EmbeddingPluginPolicy)({
      manifests: [{ manifest, entry: "./src/index.ts" }],
    });

    expect(Result.isFailure(decoded)).toBe(true);
  });
});

test("snapshot participants require nonblank ids unique within their plugin", () => {
  const decode = Schema.decodeUnknownResult(PluginContribution);
  for (const snapshotParticipants of [[{ id: "  " }], [{ id: "database" }, { id: "database" }]]) {
    expect(Result.isFailure(decode({ snapshotParticipants }))).toBe(true);
  }
});

describe("PluginContribution.configUpgrades", () => {
  const change = { op: "set", path: "environment.A", value: "1" };
  const entry = { id: "example.a", reason: "Example.", changes: [change] };
  const decode = (...configUpgrades: readonly unknown[]) =>
    Schema.decodeUnknownResult(PluginManifest)(
      { name: "@example/upgrades", version: "1.0.0", api: 4, contributes: { configUpgrades } },
      { onExcessProperty: "error" },
    );

  test("accepts an entry and another entry with its own id", () => {
    expect(Result.isSuccess(decode(entry, { ...entry, id: "example.b" }))).toBe(true);
  });

  test.each([
    ["the entry", { ...entry, appliesto: {} }, '["appliesto"]'],
    ["a filter", { ...entry, appliesTo: { serviceType: ["php"] } }, '["appliesTo"]["serviceType"]'],
    [
      "a field constraint",
      { ...entry, appliesTo: { fields: { "environment.A": { absent: true, equal: "1" } } } },
      '["equal"]',
    ],
    ["a change", { ...entry, changes: [{ ...change, values: "1" }] }, '["changes"][0]["values"]'],
  ])("reports a misspelled key in %s by path", (_name, upgrade, path) => {
    const decoded = decode(upgrade);
    expect(Result.isFailure(decoded)).toBe(true);
    if (Result.isSuccess(decoded)) return;
    expect(String(decoded.failure)).toContain('["contributes"]["configUpgrades"][0]');
    expect(String(decoded.failure)).toContain(path);
  });

  test.each([
    ["an id without a namespace", { ...entry, id: "example" }],
    ["a change without a value", { ...entry, changes: [{ op: "unset", path: "environment.A" }] }],
    ["a list index", { ...entry, changes: [{ ...change, path: "ports[0]" }] }],
    ["an append", { ...entry, changes: [{ ...change, path: "ports[+]" }] }],
    ["a list match", { ...entry, appliesTo: { fields: { "jobs[name=a].b": { absent: true } } } }],
    ["a malformed selector", { ...entry, changes: [{ ...change, path: "environment..A" }] }],
    ["a repeated path", { ...entry, changes: [change, { ...change, value: "2" }] }],
    ["a path inside another", { ...entry, changes: [change, { ...change, path: "environment" }] }],
  ])("rejects %s", (_name, upgrade) => {
    expect(Result.isFailure(decode(upgrade))).toBe(true);
  });

  test("rejects an id repeated in one manifest", () => {
    expect(Result.isFailure(decode(entry, entry))).toBe(true);
  });
});

describe("PluginContribution.configTranslators", () => {
  test("decodes translator contributions with required id, module, and inputKinds", () => {
    // Given: a manifest contributing one config translator with advisory metadata.
    const decoded = Schema.decodeUnknownSync(PluginManifest)({
      name: "@lando/lando3",
      version: "1.0.0",
      api: 4,
      contributes: {
        configTranslators: [
          {
            id: "lando3",
            module: "./src/translator.ts",
            inputKinds: ["lando3"],
            detects: [".lando.yml"],
            summary: "Decode Lando 3 Landofiles.",
          },
        ],
      },
    });

    // Then: the contribution survives decoding with its metadata intact.
    expect(decoded.contributes?.configTranslators).toEqual([
      {
        id: "lando3",
        module: "./src/translator.ts",
        inputKinds: ["lando3"],
        detects: [".lando.yml"],
        summary: "Decode Lando 3 Landofiles.",
      },
    ]);
  });

  test("rejects translator contributions without inputKinds", () => {
    // Given: a translator entry that omits its inputKinds metadata.
    const result = Schema.decodeUnknownResult(PluginManifest)({
      name: "@lando/lando3",
      version: "1.0.0",
      api: 4,
      contributes: { configTranslators: [{ id: "lando3", module: "./src/translator.ts" }] },
    });

    // Then: the manifest is rejected.
    expect(Result.isFailure(result)).toBe(true);
  });

  test("publishes configTranslators in the PluginContribution JSON schema", () => {
    const jsonSchema = getJsonSchemaWithDeprecations(PluginContribution) as {
      readonly properties?: Record<string, unknown>;
    };

    expect(jsonSchema.properties).toHaveProperty("configTranslators");
  });
});
