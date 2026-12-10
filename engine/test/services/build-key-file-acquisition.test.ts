import { describe, expect, test } from "bun:test";
import { ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceBuildAcquisition } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { buildKeyForService } from "../../src/services/build-key.ts";

type FileAcquisition = Extract<ServiceBuildAcquisition, { readonly kind: "file" }>;

const pinned: FileAcquisition = {
  kind: "file",
  url: "https://downloads.test/tool-1.0.0",
  sha256: "a".repeat(64),
  contextName: "tool-1.0.0",
  path: "/usr/local/bin/tool",
  executable: true,
};

const key = (acquisition: FileAcquisition) => {
  const service: ServicePlan = {
    name: ServiceName.make("web"),
    type: "php:8.3",
    provider: ProviderId.make("test"),
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: {
      resolvedAt: DateTime.makeUnsafe("2026-12-06T00:00:00.000Z"),
      source: "build-key-file-acquisition.test",
      runtime: 4,
    },
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [{ id: "tool", phase: "build", command: "tool --version", acquisitions: [acquisition] }],
      },
    },
  };
  return Effect.runPromise(buildKeyForService(TestRuntimeProvider, service));
};

describe("build key for a pinned file acquisition", () => {
  test("ignores the download URL, because the pinned bytes are the identity", async () => {
    // Given
    const original = await key(pinned);

    // When
    const mirrored = await key({ ...pinned, url: "https://mirror.test/tool-1.0.0" });

    // Then
    expect(mirrored).toBe(original);
  });

  test.each([
    ["sha256", { sha256: "b".repeat(64) }],
    ["image path", { path: "/usr/bin/tool" }],
    ["executable flag", { executable: false }],
  ] as const)("changes when the %s changes", async (_field, change) => {
    // Given
    const original = await key(pinned);

    // When
    const changed = await key({ ...pinned, ...change });

    // Then
    expect(changed).not.toBe(original);
  });
});
