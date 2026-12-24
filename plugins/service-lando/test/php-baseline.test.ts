import { describe, expect, test } from "bun:test";
import { LandofileShape, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";
import { PHP_FEATURE_ID, php82ServiceType, phpServiceFeature } from "../src/services/php.ts";
import {
  PHP_BASELINE_INI_PATH,
  PHP_BASELINE_STEP_ID,
  phpBaselineIniCommand,
  renderPhpBaselineIni,
} from "../src/services/php-baseline.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const BuildSteps = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        command: Schema.Unknown,
        user: Schema.optionalKey(Schema.String),
        buildKeyInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  ),
});

const composePhpPlan = (
  overrides: Record<string, unknown> = {},
  serviceType: ServiceType = php82ServiceType,
): Promise<ServicePlan> => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "php-baseline",
    services: { web: { type: serviceType.id, ...overrides } },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return composeServicePlan({
    serviceType,
    service,
    appRoot: "/srv/apps/php-baseline",
    appName: "php-baseline",
    serviceName: "web",
    metadata: {
      resolvedAt: "2026-10-25T00:00:00Z",
      source: "/srv/apps/php-baseline/.lando.yml",
      runtime: 4,
    },
    featureOverrides: new Map([[PHP_FEATURE_ID, phpServiceFeature]]),
  });
};

const buildStepsFor = (plan: ServicePlan) =>
  Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? [];

const baselineIni = renderPhpBaselineIni();

describe("PHP baseline ini", () => {
  test("renders development defaults, then advisory-backed security settings", () => {
    // Given / When: the stock baseline is rendered.
    // Then: a 100 MB upload fits the request and memory limits, OPcache checks for edits on every
    // request, and the settings the official images leave out match php.ini-development.
    const [header, ...lines] = baselineIni.split("\n");
    expect(header).toMatch(/^; /u);
    expect(lines).toEqual([
      "memory_limit = 512M",
      "post_max_size = 128M",
      "upload_max_filesize = 100M",
      "opcache.revalidate_freq = 0",
      "max_execution_time = 90",
      "max_input_vars = 10000",
      "output_buffering = 4096",
      "short_open_tag = Off",
      "request_order = GP",
      "; Advisory: https://www.php.net/archive/2026.php#2026-10-23-1",
      "session.upload_progress.enabled = 0",
      "",
    ]);
  });
});

describe("PHP baseline plan", () => {
  test.each(["apache", "fpm", "cli"] as const)(
    "writes 10-lando-baseline.ini on stock images via %s",
    async (via) => {
      // Given / When: compose a stock PHP service.
      const plan = await composePhpPlan({ via });
      const step = buildStepsFor(plan).find((candidate) => candidate.id === PHP_BASELINE_STEP_ID);

      // Then: the root build step is keyed by the conf.d file's path and content.
      expect(step?.user).toBe("root");
      expect(step?.command).not.toMatch(/[\r\n\p{Cc}]/u);
      expect(step?.command).toContain(phpBaselineIniCommand(baselineIni));
      expect(step?.command).toContain(PHP_BASELINE_INI_PATH);
      expect(step?.buildKeyInputs).toEqual({
        phpBaseline: {
          path: PHP_BASELINE_INI_PATH,
          content: baselineIni,
        },
      });
    },
  );

  test("omits the baseline file when image is custom", async () => {
    // Given / When: a custom image opts out of stock PHP provisioning.
    const plan = await composePhpPlan({ image: "registry.example.com/php:8.2-custom" });

    // Then: no baseline conf.d file is written.
    expect(plan.artifact).toEqual({ kind: "ref", ref: "registry.example.com/php:8.2-custom" });
    expect(buildStepsFor(plan).some((step) => step.id === PHP_BASELINE_STEP_ID)).toBe(false);
    expect(JSON.stringify(buildStepsFor(plan))).not.toContain(PHP_BASELINE_INI_PATH);
  });
});
