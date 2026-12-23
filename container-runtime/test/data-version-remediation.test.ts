import { expect, test } from "bun:test";
import { dataVersionRemediation } from "@lando/container-runtime/data-version-diagnostic";
import { PortablePath } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";

const remediationFor = (ref: string) => {
  const service = makeServicePlanFixture({
    serviceTypeId: "postgres",
    artifact: { kind: "ref", ref },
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
  const { text, key } = remediationFor("postgres:17");
  expect(text).toContain(`${key("type")} back to \`postgres:16\``);
});

test.each([
  ["postgres:17-alpine", "postgres:16-alpine"],
  ["registry.example.com/library/postgres:17.2-alpine", "registry.example.com/library/postgres:16-alpine"],
])("a version refusal of the authored image %s keeps its variant", (image, expected) => {
  const { text, key } = remediationFor(image);
  expect(text).toContain(`${key("image")} to \`${expected}\``);
  expect(text).not.toContain(key("type"));
});

test("a version refusal of an image without a version only asks for the previous image", () => {
  const { text, key } = remediationFor(`postgres@sha256:${"a".repeat(64)}`);
  expect(text).toContain("restore the previous compatible `image:`");
  expect(text).not.toContain(key("type"));
});
