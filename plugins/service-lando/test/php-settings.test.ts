import { describe, expect, test } from "bun:test";
import { PortablePath, ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { Schema } from "effect";
import { planMysqlApp as planApp } from "./support/mysql-planner.ts";

const web = ServiceName.make("web");
const TARGET = PortablePath.make("/usr/local/etc/php/conf.d/zzz-landofile.ini");
const HEADER =
  "; Lando writes this file from the ini: settings of this service in the Landofile.\n; Change them there, then run lando restart.\n";

const phpConfig = (input: Readonly<Record<string, unknown>>) =>
  Schema.decodeUnknownSync(ServiceConfig)({ type: "php:8.3", home: false, ...input });

const planWeb = async (input: Readonly<Record<string, unknown>>): Promise<ServicePlan> => {
  const service = (await planApp({ [web]: phpConfig(input) })).services[web];
  if (service === undefined) throw new Error("planned PHP service missing");
  return service;
};

const settingsMounts = (plan: ServicePlan) => plan.mounts.filter((mount) => mount.target === TARGET);

/** The issues a refused plan reports, as path, reason pairs. */
const refusal = async (input: Readonly<Record<string, unknown>>) => {
  const error: unknown = await planWeb(input).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(typeof error === "object" && error !== null && "issues" in error && Array.isArray(error.issues)))
    throw new Error(`expected planning to fail with issues, got ${String(error)}`);
  return error.issues.map((issue: { path: unknown; reason?: unknown }) => ({
    path: issue.path,
    reason: issue.reason,
  }));
};

const ini = { "date.timezone": "UTC", memory_limit: "1G", display_errors: false, extension: ["redis"] };
const RENDERED = `${HEADER}date.timezone = 'UTC'\ndisplay_errors = Off\nextension = 'redis'\nmemory_limit = 1G\n`;

describe("PHP ini settings", () => {
  test.each(["apache", "fpm", "cli"])("mount a read-only drop-in on stock %s", async (via) => {
    // Given / When
    const plan = await planWeb({ via, ini });
    // Then
    expect(settingsMounts(plan)).toEqual([
      { type: "inline", target: TARGET, content: RENDERED, mode: 0o444, readOnly: true, origin: "service" },
    ]);
  });

  test.each([
    ["apache", "php:8.2-apache-bookworm"],
    ["fpm", "docker.io/library/php:8.4-fpm-bullseye"],
  ])("mount the drop-in on an official %s image", async (via, image) => {
    // Given / When
    const plan = await planWeb({ via, image, ini });
    // Then
    expect(settingsMounts(plan).map((mount) => mount.type === "inline" && mount.content)).toEqual([RENDERED]);
  });

  test.each([{}, { ini: {} }])("mount nothing for %j", async (input) => {
    // Given / When
    const plan = await planWeb(input);
    // Then
    expect(settingsMounts(plan)).toEqual([]);
  });

  test.each([{ image: "example/php:custom" }, { image: "php:8.3-apache" }, { build: { context: "." } }])(
    "refuse ini on a runtime with an unproven layout %j",
    async (ownership) => {
      // Given / When
      const issues = await refusal({ ...ownership, ini });
      // Then
      expect(issues).toEqual([{ path: ["services", "web", "ini"], reason: "settings.unproven-runtime" }]);
    },
  );

  test("still plans an unproven layout without ini", async () => {
    // Given / When
    const plan = await planWeb({ image: "example/php:custom", ini: {} });
    // Then
    expect(settingsMounts(plan)).toEqual([]);
  });

  test.each([TARGET, "/usr/local/etc/php/conf.d", "/usr/local/etc/php/conf.d/", "/usr/local/etc"])(
    "refuse an authored mount at %s",
    async (target) => {
      // Given / When
      const issues = await refusal({ ini, mounts: [`./php:${target}`] });
      // Then
      expect(issues).toEqual([{ path: ["services", "web", "ini"], reason: "settings.reserved-mount" }]);
    },
  );

  test("keep an authored drop-in beside the generated file", async () => {
    // Given / When
    const plan = await planWeb({ ini, mounts: ["./custom.ini:/usr/local/etc/php/conf.d/zz-custom.ini"] });
    // Then
    expect(settingsMounts(plan)).toHaveLength(1);
  });

  test("refuse the directives xdebug: manages while it is enabled", async () => {
    // Given
    const input = {
      xdebug: true,
      ini: { "xdebug.mode": "profile", "xdebug.client_port": 9000, "xdebug.start_with_request": "yes" },
    };
    // When
    const issues = await refusal(input);
    // Then
    expect(issues).toEqual([
      { path: ["services", "web", "ini", "xdebug.client_port"], reason: "settings.managed-key" },
      { path: ["services", "web", "ini", "xdebug.mode"], reason: "settings.managed-key" },
    ]);
  });

  test("leave xdebug directives to the author when xdebug: is off", async () => {
    // Given / When
    const plan = await planWeb({ xdebug: false, ini: { "xdebug.mode": "debug" } });
    // Then
    expect(settingsMounts(plan).map((mount) => mount.type === "inline" && mount.content)).toEqual([
      `${HEADER}xdebug.mode = 'debug'\n`,
    ]);
  });

  test("report every value PHP cannot read literally, at its path", async () => {
    // Given
    const input = { ini: { "x.a": "it's $${HOME}", memory_limit: ["1G"], error_reporting: "E_ALL &" } };
    // When
    const issues = await refusal(input);
    // Then
    expect(issues).toEqual([
      { path: ["services", "web", "ini", "error_reporting"], reason: "settings.value" },
      { path: ["services", "web", "ini", "memory_limit"], reason: "settings.not-repeatable" },
      { path: ["services", "web", "ini", "x.a"], reason: "settings.unrepresentable" },
    ]);
  });
});
