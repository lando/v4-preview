import { expect, test } from "bun:test";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileShape } from "@lando/sdk/schema";
import { Schema } from "effect";
import { APP_PLAN_CACHE_SCHEMA_VERSION, deriveAppPlanCacheKey } from "../../src/cache/app-plan.ts";
import { canonicalCacheJson } from "../../src/cache/canonical.ts";
import { deriveAppCommandEntriesFingerprint } from "../../src/cache/command-index.ts";
import { fingerprintPlanningRuntimeParts } from "../../src/cache/planning-runtime.ts";
import { CORE_VERSION } from "../../src/version.ts";

test("emits fixed UTF-16 bytes when cache objects contain numeric and multilingual keys", () => {
  const input = { "2": "two", "10": "ten", a: 2, B: 1, é: 4, 日本: 3 };
  const text = canonicalCacheJson(input);
  expect(text).toBe('{"10":"ten","2":"two","B":1,"a":2,"é":4,"日本":3}');
});

test("normalizes native dates and bigint without invoking arbitrary toJSON", () => {
  let called = false;
  const value = {
    date: new Date("2026-10-02T00:00:00Z"),
    integer: 12345678901234567890n,
    custom: {
      value: "kept",
      toJSON: () => {
        called = true;
        return "replaced";
      },
    },
  };
  const text = canonicalCacheJson(value);
  expect(text).toBe(
    '{"custom":{"toJSON":null,"value":"kept"},"date":"2026-10-02T00:00:00.000Z","integer":"12345678901234567890"}',
  );
  expect(called).toBe(false);
});

test("nulls sparse cache array slots when holes survive local normalization", () => {
  const input: unknown[] = Array(3);
  input[1] = undefined;
  const text = canonicalCacheJson({ values: input, omitted: undefined });
  expect(text).toBe('{"values":[null,null,null]}');
});

test("hashes canonical text when planning runtime keys have numeric names", () => {
  const parts = { coreVersion: "test", "2": "two", "10": "ten", a: 2, B: 1 };
  const fingerprint = fingerprintPlanningRuntimeParts(parts);
  expect(fingerprint).toBe(sha256Hex('{"10":"ten","2":"two","B":1,"a":2,"coreVersion":"test"}'));
});

test("preserves command entry order when fingerprinting a semantic array", () => {
  const entries = [
    {
      id: "B",
      summary: "",
      _tag: "Ready" as const,
      sourceKind: "tooling" as const,
      visibility: "public" as const,
      input: emptyToolingInput,
    },
    {
      id: "a",
      summary: "",
      _tag: "Ready" as const,
      sourceKind: "tooling" as const,
      visibility: "public" as const,
      input: emptyToolingInput,
    },
  ];
  const reversed = deriveAppCommandEntriesFingerprint([...entries].reverse());
  expect(reversed).not.toBe(deriveAppCommandEntriesFingerprint(entries));
});

test("shares native date and bigint normalization across app-plan and command caches", () => {
  const input = {
    appRoot: "/app",
    hostProvider: "lando",
    landofile: { name: "app" },
    pluginManifests: [],
    planningRuntime: "fixed",
  };
  const native = deriveAppPlanCacheKey({
    ...input,
    config: { date: new Date("2026-10-02T00:00:00Z"), integer: 42n },
  });
  const normalized = deriveAppPlanCacheKey({
    ...input,
    config: { date: "2026-10-02T00:00:00.000Z", integer: "42" },
  });
  expect(native).toBe(normalized);
  const nativeEntries = [
    {
      id: "app:test",
      _tag: "Ready" as const,
      sourceKind: "tooling" as const,
      visibility: "public" as const,
      input: emptyToolingInput,
      summary: "",
      stamp: new Date("2026-10-02T00:00:00Z"),
      integer: 42n,
    },
  ];
  const normalizedEntries = [
    {
      id: "app:test",
      _tag: "Ready" as const,
      sourceKind: "tooling" as const,
      visibility: "public" as const,
      input: emptyToolingInput,
      summary: "",
      stamp: "2026-10-02T00:00:00.000Z",
      integer: "42",
    },
  ];
  expect(deriveAppCommandEntriesFingerprint(nativeEntries)).toBe(
    deriveAppCommandEntriesFingerprint(normalizedEntries),
  );
});

test("sorts referenced-file sets by UTF-16 while omitting their modification times", () => {
  const input = {
    appRoot: "/app",
    hostProvider: "lando",
    landofile: { name: "app" },
    pluginManifests: [],
    planningRuntime: "fixed",
    hostHome: "/home/fixed",
    sourceFingerprint: {
      landofileContentHashes: [],
      includeLockfileHash: null,
      includedFragmentShas: [],
      referencedFiles: [
        {
          absolutePath: "/a",
          size: 1,
          sha256: landofileSourceDigest(new TextEncoder().encode("a")),
          mtimeMs: 100,
        },
        {
          absolutePath: "/B",
          size: 1,
          sha256: landofileSourceDigest(new TextEncoder().encode("B")),
          mtimeMs: 200,
        },
      ],
    },
  };
  const fingerprint = deriveAppPlanCacheKey(input);
  expect(fingerprint).toBe(
    sha256Hex(
      `{"appFeatureEnv":{},"appRoot":"/app","cache":"app-plan","config":null,"dataName":"app","hostHome":"/home/fixed","hostProvider":"lando","includedFragmentShas":[],"kind":"user","landoVersion":${JSON.stringify(CORE_VERSION)},"landofile":{"name":"app"},"planningRuntime":"fixed","pluginManifests":[],"providerDerivationFacts":null,"schemaVersion":${Number(APP_PLAN_CACHE_SCHEMA_VERSION)},"serviceInputs":{},"sourceFingerprint":{"includeLockfileHash":null,"includeSources":[],"includedFragmentShas":[],"landofileContentHashes":[],"referencedFiles":[{"absolutePath":"/B","sha256":"${sha256Hex("B")}","size":1},{"absolutePath":"/a","sha256":"${sha256Hex("a")}","size":1}]},"versionConstraints":[]}`,
    ),
  );
});

import { normalizeToolingInput as fixtureToolingInput } from "@lando/landofile/tooling-input-normalize";
import { Result as FixtureResult } from "effect";

const emptyToolingInput = FixtureResult.getOrThrowWith(fixtureToolingInput("fixture", {}), (error) => error);

test("shares deriveAppPlanCacheKey for equivalent short and long endpoint spellings", () => {
  const base = {
    appRoot: "/app",
    hostProvider: "lando",
    pluginManifests: [],
    planningRuntime: "fixed",
  };
  const short = Schema.decodeUnknownSync(LandofileShape)({
    name: "app",
    services: { web: { type: "compose", image: "nginx:alpine", endpoints: ["http:80"] } },
  });
  const long = Schema.decodeUnknownSync(LandofileShape)({
    name: "app",
    services: {
      web: {
        type: "compose",
        image: "nginx:alpine",
        endpoints: [{ kind: "internal", protocol: "http", port: 80 }],
      },
    },
  });
  expect(deriveAppPlanCacheKey({ ...base, landofile: { ...short, name: "app" } })).toBe(
    deriveAppPlanCacheKey({ ...base, landofile: { ...long, name: "app" } }),
  );
});
