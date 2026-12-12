import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { selectDotenvWarnings } from "../../src/operations/dotenv-warning.ts";
import { selectStartWarnings } from "../../src/operations/start-warnings.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";

const service = (name: string, dotenv?: ServicePlan["dotenv"]): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "php:8.3",
    provider: ProviderId.make("lando"),
    ...(dotenv === undefined ? {} : { dotenv }),
  });

const planWith = (options: { readonly kind: "user" | "scratch" | "global" }): AppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make(options.kind === "global" ? "global" : "dotenv-app"),
    name: options.kind === "global" ? "global" : "dotenv-app",
    slug: options.kind === "global" ? "global" : "dotenv-app",
    root: AbsolutePath.make("/tmp/dotenv-app"),
    provider: ProviderId.make("lando"),
    services: {
      [ServiceName.make("appserver")]: service("appserver", { file: ".env", values: { A: "1" } }),
      [ServiceName.make("worker")]: service("worker", { file: "config/app.env", values: { B: "2" } }),
      [ServiceName.make("cache")]: service("cache"),
    },
    extensions: options.kind === "scratch" ? { [SCRATCH_EXTENSION_KEY]: {} } : {},
  });

test("a user app never earns a dotenv warning", () => {
  expect(selectDotenvWarnings(planWith({ kind: "user" }))).toEqual([]);
});

test.each(["scratch", "global"] as const)("a %s app earns one warning per declaring service", (kind) => {
  const warnings = selectDotenvWarnings(planWith({ kind }));
  expect(warnings).toEqual([
    {
      code: "LANDO_DOTENV_NOT_WRITTEN",
      message:
        "Service appserver declares dotenv file .env, but Lando writes service dotenv files only for user apps.",
      remediation: "Set these values under services.appserver.environment for this app.",
      context: { service: "appserver", file: ".env" },
    },
    {
      code: "LANDO_DOTENV_NOT_WRITTEN",
      message:
        "Service worker declares dotenv file config/app.env, but Lando writes service dotenv files only for user apps.",
      remediation: "Set these values under services.worker.environment for this app.",
      context: { service: "worker", file: "config/app.env" },
    },
  ]);
});

test("the start warning inventory includes the dotenv warning", () => {
  const warnings = selectStartWarnings(planWith({ kind: "scratch" }));
  expect(warnings.map((warning) => warning.code)).toContain("LANDO_DOTENV_NOT_WRITTEN");
});
