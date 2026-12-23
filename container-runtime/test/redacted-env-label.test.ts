import { expect, test } from "bun:test";
import { AppId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Result } from "effect";
import { libpodLifecycleDialect } from "../src/dialect.ts";
import { lowerServiceCreate } from "../src/service-create-lowering.ts";
import { buildServiceCreateRequest } from "../src/service-create-request.ts";

const LABEL = "dev.lando.redacted-env";

const requestFor = (overrides: Partial<Pick<ServicePlan, "environment" | "extensions">>) => {
  const service = makeServicePlanFixture({
    name: ServiceName.make("web"),
    artifact: { kind: "ref", ref: "busybox:1.37" },
    ...overrides,
  });
  const plan = makeExecutableAppPlanFixture({
    id: AppId.make("redacted-env"),
    services: { [service.name]: service },
  });
  const lowered = Result.getOrThrow(lowerServiceCreate(plan, service, libpodLifecycleDialect));
  return Result.getOrThrow(
    buildServiceCreateRequest(plan, service, lowered, {
      name: "web",
      environment: { SALUTE: "reference-private", LINK: "db://reference-private", NODE_ENV: "production" },
    }),
  ).body.Labels as Readonly<Record<string, string>>;
};

const environment: ServicePlan["environment"] = {
  SALUTE: { _tag: "SecretRef", reference: "DBPASS" },
  LINK: { _tag: "BoundText", parts: ["db://", { reference: "DBPASS", encoding: "raw" }] },
  NODE_ENV: "production",
};

test("a container's label names the variables a secret supplied, never a value", () => {
  const labels = requestFor({ environment });

  expect(JSON.parse(labels[LABEL] ?? "null")).toEqual(["LINK", "SALUTE"]);
  expect(JSON.stringify(labels)).not.toContain("reference-private");
});

test("a container without secrets carries no such label, even an authored one", () => {
  const authored = { compose: { labels: { [LABEL]: '["NODE_ENV"]', keep: "me" } } };

  const labels = requestFor({ environment: { NODE_ENV: "production" }, extensions: authored });

  expect(labels).not.toHaveProperty([LABEL]);
  expect(labels).toMatchObject({ keep: "me" });
  expect(JSON.parse(requestFor({ environment, extensions: authored })[LABEL] ?? "null")).toEqual([
    "LINK",
    "SALUTE",
  ]);
});
