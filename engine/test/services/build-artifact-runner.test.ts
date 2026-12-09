import { expect, test } from "bun:test";
import { PortablePath, ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { DateTime } from "effect";
import { serviceWithArtifact } from "../../src/services/build-artifact-runner.ts";

test("keeps an authored mount at the CA bundle path after a trust-store build", () => {
  // Given
  const providerId = ProviderId.make("test");
  const authoredBundle = {
    type: "bind" as const,
    origin: "authored" as const,
    source: "/host/team-bundle.pem",
    target: PortablePath.make("/etc/lando/certs/ca-bundle.pem"),
    readOnly: true,
    realization: "passthrough" as const,
  };
  const service: ServicePlan = {
    name: ServiceName.make("web"),
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "debian:12" },
    environment: {},
    mounts: [authoredBundle],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: {
      resolvedAt: DateTime.makeUnsafe("2026-07-30T00:00:00.000Z"),
      source: "build-artifact-runner.test",
      runtime: 4,
    },
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [
          {
            id: "lando.security:trust-store",
            phase: "build",
            command: "install-lando-cas",
            caFiles: [{ path: "/host/corp.pem", digest: "a".repeat(64), archiveName: "corp.crt" }],
          },
        ],
      },
    },
  };

  // When
  const built = serviceWithArtifact(service, { providerId, ref: "debian:12-built" });

  // Then
  expect(built.mounts).toEqual([authoredBundle]);
});
