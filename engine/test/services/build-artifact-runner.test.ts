import { expect, test } from "bun:test";
import { PortablePath, ProviderId, type ServicePlan } from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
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
  const service: ServicePlan = makeServicePlanFixture({
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "debian:12" },
    mounts: [authoredBundle],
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
  });

  // When
  const built = serviceWithArtifact(service, { providerId, ref: "debian:12-built" });

  // Then
  expect(built.mounts).toEqual([authoredBundle]);
});
