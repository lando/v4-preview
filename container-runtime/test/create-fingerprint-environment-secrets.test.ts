import { expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, type ServicePlan } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Result } from "effect";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import { commonContainerLabels } from "../src/plan.ts";

const service: ServicePlan = makeServicePlanFixture({
  type: "web",
  provider: ProviderId.make("lando"),
  artifact: { kind: "ref", ref: "nginx:latest" },
  environment: { TOKEN: "${secret:TEST}" },
});
const plan = (value: ServicePlan): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("fingerprint"),
    name: "fingerprint",
    slug: "fingerprint",
    root: AbsolutePath.make("/tmp/fingerprint"),
    provider: value.provider,
    services: { [value.name]: value },
    primaryService: undefined,
  });
const fingerprint = (value: ServicePlan) =>
  Result.getOrThrow(commonContainerLabels(plan(value), value))[CREATE_CONFIG_LABEL];

test("separates active and literal environment bytes in create identity", () => {
  // Given / When
  const literal = fingerprint(service);
  const active = fingerprint({
    ...service,
    environment: { TOKEN: { _tag: "SecretRef", reference: "TEST" } },
  });
  // Then
  expect(active).not.toBe(literal);
  expect(fingerprint(service)).toBe(literal);
});
