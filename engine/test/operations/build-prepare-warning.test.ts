import { expect, test } from "bun:test";
import { AbsolutePath, AppId, ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { selectStartWarnings } from "../../src/operations/start-warnings.ts";
import { BUILD_PREPARE_NOT_RUN_EXTENSION_KEY } from "../../src/planner/build-prepare.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";

const service = (name: string, extensions: ServicePlan["extensions"] = {}) =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "node:22",
    provider: ProviderId.make("lando"),
    extensions,
  });

const markedPlan = (kind: "global" | "scratch") =>
  makeExecutableAppPlanFixture({
    id: AppId.make(kind === "global" ? "global" : "scratch-web-abc123"),
    name: kind,
    slug: kind,
    root: AbsolutePath.make(`/tmp/${kind}`),
    provider: ProviderId.make("lando"),
    services: {
      [ServiceName.make("app")]: service("app", { [BUILD_PREPARE_NOT_RUN_EXTENSION_KEY]: true }),
      [ServiceName.make("cache")]: service("cache"),
    },
    extensions: kind === "scratch" ? { [SCRATCH_EXTENSION_KEY]: {} } : {},
  });

const prepareWarnings = (kind: "global" | "scratch") =>
  selectStartWarnings(markedPlan(kind)).filter(({ code }) => code === "LANDO_BUILD_PREPARE_NOT_RUN");

test("a global app start names each service whose build.prepare steps it does not run", () => {
  expect(prepareWarnings("global")).toEqual([
    {
      code: "LANDO_BUILD_PREPARE_NOT_RUN",
      message: "Service app declares build.prepare steps, but Lando runs them only for user apps.",
      remediation: "Move the steps to services.app.build.app for this app.",
      context: { service: "app" },
    },
  ]);
});

test("a scratch start keeps the steps in build.prepare, because a fork reads the user app's Landofile", () => {
  expect(prepareWarnings("scratch")).toEqual([
    {
      code: "LANDO_BUILD_PREPARE_NOT_RUN",
      message: "Service app declares build.prepare steps, but Lando runs them only for user apps.",
      remediation:
        "Keep the steps in services.app.build.prepare: they run when you start the user app with `lando start`. This scratch app runs the service's other build steps only.",
      context: { service: "app" },
    },
  ]);
});
