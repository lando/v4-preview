import { expect, test } from "bun:test";
import { AppPlan, type ServicePlan } from "@lando/sdk/schema";
import { Schema } from "effect";
import { selectStartWarnings } from "../../src/operations/start-warnings.ts";
import { BUILD_PREPARE_NOT_RUN_EXTENSION_KEY } from "../../src/planner/build-prepare.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";

const metadata = { resolvedAt: "2026-12-08T00:00:00Z", source: ".lando.yml", runtime: 4 } as const;

const service = (name: string, extensions: ServicePlan["extensions"] = {}) => ({
  name,
  type: "node:22",
  provider: "lando",
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions,
});

const markedPlan = (kind: "global" | "scratch") =>
  Schema.decodeUnknownSync(AppPlan)({
    valueModel: 1,
    id: kind === "global" ? "global" : "scratch-web-abc123",
    name: kind,
    slug: kind,
    root: `/tmp/${kind}`,
    provider: "lando",
    services: {
      app: service("app", { [BUILD_PREPARE_NOT_RUN_EXTENSION_KEY]: true }),
      cache: service("cache"),
    },
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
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
