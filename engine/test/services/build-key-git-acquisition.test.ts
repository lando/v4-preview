import { describe, expect, test } from "bun:test";
import { ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceBuildAcquisition } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { buildKeyForService } from "../../src/services/build-key.ts";

type GitAcquisition = Extract<ServiceBuildAcquisition, { readonly kind: "git" }>;

const commit = "0123456789abcdef0123456789abcdef01234567";
const pinned: GitAcquisition = {
  kind: "git",
  url: "git@github.com:acme/tool.git",
  ref: commit,
  contextName: "authored-git-1-1",
  destination: "/opt/tool",
};
const floating: GitAcquisition = { ...pinned, ref: "v2.1.0" };

const key = (acquisition: GitAcquisition) => {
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
      resolvedAt: DateTime.makeUnsafe("2026-12-08T00:00:00.000Z"),
      source: "build-key-git-acquisition.test",
      runtime: 4,
    },
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [
          { id: "tool", phase: "build", command: "make -C /opt/tool", acquisitions: [acquisition] },
        ],
      },
    },
  };
  return Effect.runPromise(buildKeyForService(TestRuntimeProvider, service));
};

describe("build key for a git source", () => {
  test("ignores the URL and the SHA's case when the ref is a full commit", async () => {
    // Given
    const original = await key(pinned);

    // When
    const moved = await key({
      ...pinned,
      url: "https://github.com/acme/tool.git",
      ref: commit.toUpperCase(),
    });

    // Then
    expect(moved).toBe(original);
  });

  test.each([
    ["commit", pinned, { ref: "f".repeat(40) }],
    ["image directory", pinned, { destination: "/opt/other" }],
    ["tag's URL", floating, { url: "git@github.com:acme/fork.git" }],
    ["tag", floating, { ref: "v2.2.0" }],
  ] as const)("changes when the %s changes", async (_field, base, change) => {
    // Given
    const original = await key(base);

    // When
    const changed = await key({ ...base, ...change });

    // Then
    expect(changed).not.toBe(original);
  });

  test("never lets a credential-bearing URL into the key input", async () => {
    // Given two floating sources that differ only in an embedded password
    const first = { ...floating, url: "https://deploy:one@github.com/acme/tool.git" };
    const second = { ...floating, url: "https://deploy:two@github.com/acme/tool.git" };

    // When / Then the URL is refused as a key input, so the password cannot shape the key
    expect(await key(first)).toBe(await key(second));
    expect(await key(first)).not.toBe(await key(floating));
  });

  test("tells the default branch apart from a named one", async () => {
    // Given
    const { ref: _ref, ...defaultBranch } = floating;

    // When / Then
    expect(await key(defaultBranch)).not.toBe(await key({ ...floating, ref: "main" }));
  });
});
