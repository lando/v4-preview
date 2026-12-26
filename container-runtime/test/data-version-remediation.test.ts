import { expect, test } from "bun:test";
import { dataVersionRemediation } from "@lando/container-runtime/data-version-diagnostic";
import { AbsolutePath, PortablePath, type ServicePlan } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";

const remediationFor = (artifact: NonNullable<ServicePlan["artifact"]>) => {
  const service = makeServicePlanFixture({
    serviceTypeId: "postgres",
    artifact,
    dataVersion: {
      target: PortablePath.make("/var/lib/postgresql/data"),
      label: "PostgreSQL",
      refusals: [],
    },
  });
  const text = dataVersionRemediation(makeAppPlanFixture(), service, {
    finding: { direction: "upgrade", evidence: "record", dataVersion: "16", imageVersion: "17" },
  });
  return { text, key: (name: string) => `\`services.${service.name}.${name}\`` };
};

test("a version refusal of a catalog image names the service type", () => {
  const { text, key } = remediationFor({ kind: "ref", ref: "postgres:17" });
  expect(text).toContain(`${key("type")} back to \`postgres:16\``);
});

test.each([
  ["postgres:17-alpine", "postgres:16-alpine"],
  ["registry.example.com/library/postgres:17.2-alpine", "registry.example.com/library/postgres:16-alpine"],
])("a version refusal of the authored image %s keeps its variant", (image, expected) => {
  const { text, key } = remediationFor({ kind: "ref", ref: image });
  expect(text).toContain(`${key("image")} to \`${expected}\``);
  expect(text).not.toContain(key("type"));
});

test("a version refusal of an image without a version only asks for the previous image", () => {
  const { text, key } = remediationFor({ kind: "ref", ref: `postgres@sha256:${"a".repeat(64)}` });
  expect(text).toContain("restore the previous compatible `image:`");
  expect(text).not.toContain(key("type"));
});

test.each([
  [
    "a Dockerfile",
    { kind: "build", context: AbsolutePath.make("/app") },
    "select PostgreSQL 16 again in the Dockerfile of",
  ],
  [
    "an image Lando built",
    { kind: "ref", ref: "lando-build-1234-app-db:5678", origin: "build" },
    "or the Dockerfile that `build` uses.",
  ],
] as const)(
  "a version refusal of %s names no key or image that would change nothing",
  (_what, artifact, says) => {
    const { text, key } = remediationFor(artifact);
    expect(text).toContain(says);
    expect(text).not.toContain(key("type"));
    expect(text).not.toContain("previous compatible `image:`");
  },
);
