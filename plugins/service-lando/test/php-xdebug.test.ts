import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import {
  DEBUGGER_HOST_ALIAS,
  HOST_GATEWAY_TARGET,
  LandofileShape,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { ServiceBuildAcquisition, type ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import {
  PHP_FEATURE_ID,
  SUPPORTED_PHP_VERSIONS,
  php81ServiceType,
  php82ServiceType,
  php83ServiceType,
  php84ServiceType,
  php85ServiceType,
  php86ServiceType,
  phpServiceFeature,
} from "../src/services/php.ts";
import pins from "../src/services/php-xdebug-pins.json" with { type: "json" };
import { composeServicePlan } from "./support/compose-harness.ts";

const PHP_XDEBUG_CLIENT_HOST = "debugger.lando.internal";
const PHP_XDEBUG_PORT = 9003;

const BuildSteps = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        command: Schema.Unknown,
        user: Schema.optionalKey(Schema.String),
        buildKeyInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        acquisitions: Schema.optionalKey(Schema.Array(ServiceBuildAcquisition)),
      }),
    ),
  ),
});

const metadata = {
  resolvedAt: "2026-08-20T00:00:00Z",
  source: "/srv/apps/php-xdebug/.lando.yml",
  runtime: 4 as const,
};

const composePhpPlan = (
  overrides: Record<string, unknown> = {},
  serviceType: ServiceType = php82ServiceType,
) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "php-xdebug",
    services: { web: { type: serviceType.id, ...overrides } },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return composeServicePlan({
    serviceType,
    service,
    appRoot: "/srv/apps/php-xdebug",
    appName: "php-xdebug",
    serviceName: "web",
    metadata,
    featureOverrides: new Map([[PHP_FEATURE_ID, phpServiceFeature]]),
  });
};

const resolvePhp = (overrides: Record<string, unknown> = {}, serviceType: ServiceType = php82ServiceType) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "php-xdebug",
    services: { web: { type: serviceType.id, ...overrides } },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return Effect.runPromise(
    serviceType.resolve({
      name: "web",
      service,
      appRoot: "/srv/apps/php-xdebug",
      appName: "php-xdebug",
      metadata,
    }),
  );
};

const buildStepsFor = (plan: ServicePlan) =>
  Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? [];

const expectRejectsToThrow = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
  let rejected = false;
  await promise.then(
    () => undefined,
    (error: unknown) => {
      rejected = true;
      expect(error).toBeInstanceOf(ServiceTypeError);
      if (!(error instanceof ServiceTypeError)) throw error;
      expect(error.issues).toEqual([
        { path: ["xdebug"], message: expect.any(String), suggestion: expect.any(String) },
      ]);
      expect([error.issues?.[0]?.message, error.issues?.[0]?.suggestion].join(" ")).toMatch(pattern);
    },
  );
  expect(rejected).toBe(true);
};

describe("PHP xdebug option", () => {
  test("preserves authored XDEBUG_CONFIG when Xdebug is enabled", async () => {
    // Given
    const XDEBUG_CONFIG = "client_host=host.docker.internal client_port=9005 start_with_request=yes";
    // When
    const plan = await composePhpPlan({ xdebug: true, environment: { XDEBUG_CONFIG } });
    // Then
    expect(plan.environment.XDEBUG_CONFIG).toBe(XDEBUG_CONFIG);
    expect(plan.hostAliases).toContainEqual({
      hostname: DEBUGGER_HOST_ALIAS,
      ip: HOST_GATEWAY_TARGET,
    });
  });
  test("Given no xdebug key, when planning, then it installs nothing and contributes no tooling", async () => {
    const plan = await composePhpPlan();
    const steps = buildStepsFor(plan);
    const resolution = await resolvePhp();

    expect(steps.map(({ id }) => id)).not.toContain("service-lando.php:xdebug");
    expect(plan.environment.XDEBUG_MODE).toBeUndefined();
    expect(plan.environment.XDEBUG_CONFIG).toBeUndefined();
    expect(resolution.tooling?.xdebug).toBeUndefined();
    expect(plan.hostAliases.some((alias) => alias.hostname === DEBUGGER_HOST_ALIAS)).toBe(false);
  });

  test("Given xdebug false, when planning, then it installs nothing", async () => {
    const plan = await composePhpPlan({ xdebug: false });
    const steps = buildStepsFor(plan);
    const resolution = await resolvePhp({ xdebug: false });

    expect(steps.map(({ id }) => id)).not.toContain("service-lando.php:xdebug");
    expect(plan.environment.XDEBUG_MODE).toBeUndefined();
    expect(resolution.tooling?.xdebug).toBeUndefined();
  });

  test("Given xdebug true, when planning, then it installs in debug mode with the debugger host alias", async () => {
    const plan = await composePhpPlan({ xdebug: true });
    const steps = buildStepsFor(plan);
    const xdebugStep = steps.find((step) => step.id === "service-lando.php:xdebug");
    const rawXdebug = (
      (plan.extensions["@lando/core/service-features"] as { buildSteps?: ReadonlyArray<object> } | undefined)
        ?.buildSteps ?? []
    ).find((step) => (step as { id?: string }).id === "service-lando.php:xdebug");
    const command = String(xdebugStep?.command);

    expect(xdebugStep?.user).toBe("root");
    expect("privileged" in (rawXdebug ?? {})).toBe(false);
    expect(command).toContain("xdebug.mode=debug");
    expect(command).toContain(`xdebug.client_host=${PHP_XDEBUG_CLIENT_HOST}`);
    expect(command).toContain(`xdebug.client_port=${PHP_XDEBUG_PORT}`);
    expect(command).not.toMatch(/[\r\n]/);
    expect(plan.environment.XDEBUG_MODE).toBeUndefined();
    expect(plan.environment.XDEBUG_CONFIG).toBe(
      `client_host=${PHP_XDEBUG_CLIENT_HOST} client_port=${PHP_XDEBUG_PORT}`,
    );
    expect(plan.hostAliases).toContainEqual({
      hostname: DEBUGGER_HOST_ALIAS,
      ip: HOST_GATEWAY_TARGET,
    });
  });

  test("Given an explicitly authored XDEBUG_CONFIG, when planning, then it remains untouched", async () => {
    const value = "client_host=debugger.example.test client_port=9003";
    const plan = await composePhpPlan({ xdebug: true, environment: { XDEBUG_CONFIG: value } });
    expect(plan.environment.XDEBUG_CONFIG).toBe(value);
    expect(plan.hostAliases).toContainEqual({
      hostname: DEBUGGER_HOST_ALIAS,
      ip: HOST_GATEWAY_TARGET,
    });
  });

  test("Given an explicit mode string, when planning, then xdebug.mode and buildKey use that mode", async () => {
    const plan = await composePhpPlan({ xdebug: "debug,develop" });
    const xdebugStep = buildStepsFor(plan).find((step) => step.id === "service-lando.php:xdebug");

    expect(String(xdebugStep?.command)).toContain("xdebug.mode=debug,develop");
    expect(String(xdebugStep?.command)).not.toMatch(/[\r\n]/);
    expect(xdebugStep?.buildKeyInputs).toMatchObject({
      xdebug: { mode: "debug,develop" },
    });
  });

  test("Given xdebug true, when resolving, then it contributes on/off/status tooling", async () => {
    const resolution = await resolvePhp({ xdebug: true });
    const task = resolution.tooling?.xdebug;

    expect(task).toBeDefined();
    expect(task?.service).toBe("web");
    const command = Array.isArray(task?.cmd) ? task.cmd.join(" ") : String(task?.cmd ?? "");
    expect(command).toMatch(/\bon\b/);
    expect(command).toMatch(/\boff\b/);
    expect(command).toMatch(/\bstatus\b/);
    expect(command).toMatch(/on\) write_ini "\$mode"; reload; status/);
    expect(command).toContain(`"${PHP_XDEBUG_CLIENT_HOST}" "${PHP_XDEBUG_PORT}"`);
    expect(command).toMatch(/off\) write_ini off; reload; status/);
    expect(command).toMatch(/status\) status/);
    expect(command).toContain("getent hosts");
    expect(command).toContain('printf "Client: %s:%s');
    expect(command).toContain("xdebug.client_host=");
    expect(command).toContain("xdebug.client_port=");
    expect(command).not.toContain("php -m");
    expect(command).toContain('ini_get("xdebug.client_host")');
    expect(command).toContain('ini_get("xdebug.client_port")');
  });

  test.each(["apache", "fpm", "cli"] as const)(
    "Given via %s and xdebug true, when resolving, then tooling reloads that serving mode",
    async (via) => {
      const resolution = await resolvePhp({ xdebug: true, via });
      const task = resolution.tooling?.xdebug;
      const command = Array.isArray(task?.cmd) ? task.cmd.join(" ") : String(task?.cmd ?? "");

      expect(task).toBeDefined();
      if (via === "apache") expect(command).toMatch(/apache2ctl|USR1/);
      if (via === "fpm") expect(command).toMatch(/USR2/);
      if (via === "cli") expect(command).toMatch(/status/);
    },
  );

  test("Given PHP 8.1 and 8.5, when xdebug is true, then each build key includes that PHP version", async () => {
    const php81 = buildStepsFor(await composePhpPlan({ xdebug: true }, php81ServiceType)).find(
      (step) => step.id === "service-lando.php:xdebug",
    );
    const php85 = buildStepsFor(await composePhpPlan({ xdebug: true }, php85ServiceType)).find(
      (step) => step.id === "service-lando.php:xdebug",
    );

    expect(php81?.buildKeyInputs).toMatchObject({ xdebug: { phpVersion: "8.1" } });
    expect(php85?.buildKeyInputs).toMatchObject({ xdebug: { phpVersion: "8.5" } });
    expect(php81?.buildKeyInputs).not.toEqual(php85?.buildKeyInputs);
  });

  test("Given composer false and xdebug true, when planning, then Xdebug still installs", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: false, xdebug: true }));

    expect(steps.map(({ id }) => id)).toEqual([
      "lando.boot:scaffold",
      "service-lando.php:baseline",
      "service-lando.php:prerequisites",
      "service-lando.php:xdebug",
      "service-lando.php:apache-default-site",
      "service-lando.http-errors:pages",
    ]);
  });

  test("Given an unknown mode, when planning, then it fails closed with remediation", async () => {
    const planned = composePhpPlan({ xdebug: "nope" });
    await expectRejectsToThrow(planned, /Unsupported Xdebug mode/);
    await expectRejectsToThrow(planned, /xdebug: true/);
    await expectRejectsToThrow(planned, /xdebug: false/);
  });

  test("Given xdebug off as a mode string, when planning, then it fails closed with remediation", async () => {
    const planned = composePhpPlan({ xdebug: "off" });
    await expectRejectsToThrow(planned, /runtime toggle/);
    await expectRejectsToThrow(planned, /xdebug: true/);
  });

  test("Given a custom image and invalid xdebug, when planning, then it still fails closed", async () => {
    const planned = composePhpPlan({ image: "registry.example.com/php:8.2-custom", xdebug: "nope" });
    await expectRejectsToThrow(planned, /Unsupported Xdebug mode/);
  });

  const phpTypes = {
    "8.1": php81ServiceType,
    "8.2": php82ServiceType,
    "8.3": php83ServiceType,
    "8.4": php84ServiceType,
    "8.5": php85ServiceType,
    "8.6": php86ServiceType,
  } satisfies Record<(typeof SUPPORTED_PHP_VERSIONS)[number], ServiceType>;

  test.each([...SUPPORTED_PHP_VERSIONS])(
    "Given php:%s and xdebug true, planning uses its committed pin",
    async (phpVersion) => {
      const { url, sha256, version } = pins.releases[phpVersion];
      const plan = await composePhpPlan({ xdebug: true }, phpTypes[phpVersion]);
      const step = buildStepsFor(plan).find(({ id }) => id === "service-lando.php:xdebug");

      expect(step?.acquisitions).toMatchObject([
        { kind: "file", url, sha256, path: `/tmp/lando-xdebug-${version}.tgz`, executable: false },
      ]);
      expect(step?.buildKeyInputs).toEqual({
        xdebug: { version, sha256, phpVersion, mode: "debug" },
      });
    },
  );

  test("Given a custom image and xdebug true, when planning, then it skips the install step without XDEBUG_MODE", async () => {
    const plan = await composePhpPlan({ image: "registry.example.com/php:8.2-custom", xdebug: true });
    const resolution = await resolvePhp({ image: "registry.example.com/php:8.2-custom", xdebug: true });

    expect(buildStepsFor(plan).map(({ id }) => id)).toEqual(["lando.boot:scaffold"]);
    expect(plan.environment.XDEBUG_MODE).toBeUndefined();
    expect(plan.environment.XDEBUG_CONFIG).toBe(
      `client_host=${PHP_XDEBUG_CLIENT_HOST} client_port=${PHP_XDEBUG_PORT}`,
    );
    expect(plan.hostAliases).toContainEqual({
      hostname: DEBUGGER_HOST_ALIAS,
      ip: HOST_GATEWAY_TARGET,
    });
    expect(resolution.tooling?.xdebug).toBeDefined();
  });

  test("Given xdebug false, when planning, then it does not request the debugger host alias", async () => {
    const plan = await composePhpPlan({ xdebug: false });
    expect(plan.hostAliases.some((alias) => alias.hostname === DEBUGGER_HOST_ALIAS)).toBe(false);
  });
});
