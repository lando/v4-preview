import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import type { ServiceConfigSource } from "../../src/planner/service-config-files.ts";
import { buildKeyForService } from "../../src/services/build-key.ts";

const server: ServiceConfigSource = {
  key: "server",
  authored: "server.conf",
  source: "/app/server.conf",
  digest: "a".repeat(64),
};
const dir: ServiceConfigSource = {
  key: "dir",
  authored: "conf",
  source: "/app/conf",
  digest: "b".repeat(64),
};
const key = (configSources: ReadonlyArray<ServiceConfigSource>) => {
  const service: ServicePlan = {
    name: ServiceName.make("db"),
    type: "postgres",
    provider: ProviderId.make("test"),
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: {
      resolvedAt: DateTime.makeUnsafe("2026-07-30T00:00:00.000Z"),
      source: "config-sources.test",
      runtime: 4,
    },
    extensions: { "@lando/core/service-features": { configSources } },
  };
  return Effect.runPromise(buildKeyForService(TestRuntimeProvider, service));
};

test("changes the build key when only a config source digest changes", async () => {
  // Given
  const original = await key([server]);
  // When
  const changed = await key([{ ...server, digest: "c".repeat(64) }]);
  // Then
  expect(changed).not.toBe(original);
});

test("keeps the build key stable when config sources are reordered", async () => {
  // Given
  const original = await key([server, dir]);
  // When
  const reordered = await key([dir, server]);
  // Then
  expect(reordered).toBe(original);
});

test("keeps the build key stable when only host source paths change", async () => {
  // Given
  const original = await key([server, dir]);
  // When
  const relocated = await key([
    { ...server, source: "/elsewhere/server.conf", authored: "moved/server.conf" },
    { ...dir, source: "/elsewhere/conf", authored: "moved/conf" },
  ]);
  // Then
  expect(relocated).toBe(original);
});

const emptyDirDigest = createHash("sha256").update("").digest("hex");

test("keeps the build key stable when an empty config dir moves", async () => {
  // Given a service whose config dir holds no files.
  const original = await key([{ key: "dir", authored: "conf", source: "/app/conf", digest: emptyDirDigest }]);
  // When the same empty directory is authored from another path.
  const relocated = await key([
    { key: "dir", authored: "solr/conf", source: "/elsewhere/solr/conf", digest: emptyDirDigest },
  ]);
  // Then the build key is unchanged; an empty overlay contributes one fixed identity.
  expect(relocated).toBe(original);
});

test("changes the build key when an empty config dir gains a file", async () => {
  // Given the empty-overlay build key.
  const original = await key([{ key: "dir", authored: "conf", source: "/app/conf", digest: emptyDirDigest }]);
  // When a file lands in that directory.
  const populated = await key([
    { key: "dir", authored: "conf", source: "/app/conf", digest: "d".repeat(64) },
  ]);
  // Then the service rebuilds.
  expect(populated).not.toBe(original);
});
