import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactBuildError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import { BuildOrchestrator } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
} from "@lando/sdk/test";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { readCachedAppPlan, writeCachedAppPlan } from "../../src/cache/app-plan.ts";
import * as AppCacheService from "../../src/cache/service.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { buildKeyForService } from "../../src/services/build-key.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const mountedWeb: ServicePlan = makeServicePlanFixture({
  ...web,
  mounts: [
    {
      type: "bind",
      origin: "authored",
      source: plan.root,
      realization: "passthrough",
      target: PortablePath.make("/usr/local/bin"),
      readOnly: false,
    },
  ],
});
const worker: ServicePlan = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("worker"),
  endpoints: [],
});
const mountedPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  services: { [web.name]: mountedWeb, [worker.name]: worker },
  primaryService: plan.primaryService,
});

const buildFailure = new ArtifactBuildError({
  providerId: "lando",
  operation: "buildArtifact",
  message: "step failed",
  remediation: "Fix the failing build step.",
});

const relaunch = (input: {
  readonly operation: "restart" | "rebuild";
  readonly services?: ReadonlyArray<ServiceName>;
  readonly failBuild?: boolean;
  readonly plannedApp?: AppPlan;
}) => {
  const plannedApp = input.plannedApp ?? mountedPlan;
  const trace: string[] = [];
  const warnings = makeCommandWarnings();
  const harness = makeHarness({
    plannedApp,
    onPublish: (event) =>
      Effect.sync(() => {
        if (["message.warn", "pre-restart", "pre-rebuild"].includes(event._tag)) trace.push(event._tag);
      }),
    onApply: () => trace.push("apply"),
  });
  const operation = (input.operation === "restart" ? restartApp : rebuildApp)(
    input.services === undefined ? {} : { services: input.services },
    {
      plan: plannedApp,
      root: plannedApp.root,
      app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
    },
  ).pipe(
    Effect.provideService(CommandWarnings, warnings),
    Effect.provideService(BuildOrchestrator, {
      build: (appPlan) =>
        Effect.suspend(() => {
          trace.push("build");
          return input.failBuild === true
            ? Effect.fail(buildFailure)
            : Effect.succeed({ plan: appPlan, artifacts: new Map() });
        }),
      buildApp: () => Effect.void,
    }),
    Effect.provide(harness.layer),
  );
  return { trace, warnings, harness, operation };
};

test("a selected restart reports the helper-command warning once, before its hooks and builds", async () => {
  // Given a started app whose selected service mounts over Lando's helper commands.
  const run = relaunch({ operation: "restart", services: [web.name] });
  // When only that service restarts.
  await Effect.runPromise(run.operation);
  // Then the warning is recorded once and printed before the pre-restart hook and the build.
  const recorded = await Effect.runPromise(run.warnings.list);
  expect(recorded.map(({ code, context }) => [code, context?.service])).toEqual([
    ["LANDO_HELPER_COMMANDS_UNAVAILABLE", "web"],
  ]);
  expect(run.trace.slice(0, 3)).toEqual(["message.warn", "pre-restart", "build"]);
  expect(byTag(run.harness.events, "message.warn")).toHaveLength(1);
});

test("a whole restart reports the warning once although its relaunch announces it again", async () => {
  // Given the same app restarted as a whole, which halts and launches it again.
  const run = relaunch({ operation: "restart" });
  // When it restarts.
  await Effect.runPromise(run.operation);
  // Then the launch's own announcement does not repeat the warning.
  expect(await Effect.runPromise(run.warnings.list)).toHaveLength(1);
  expect(byTag(run.harness.events, "message.warn")).toHaveLength(1);
  expect(run.trace[0]).toBe("message.warn");
});

test("a restart warns about tied wildcard routes once and still runs", async () => {
  // Given two services whose wildcard hostnames match some of the same hosts.
  const route = (hostname: string, service: ServiceName) => ({
    hostname,
    scheme: "https" as const,
    priority: 3,
    service,
    backend: { service, protocol: "http" as const, port: 80 },
  });
  const run = relaunch({
    operation: "restart",
    plannedApp: makeAppPlanFixture({
      ...plan,
      services: { [web.name]: web, [worker.name]: worker },
      routes: [route("*.app.lndo.site", web.name), route("w*.app.lndo.site", worker.name)],
    }),
  });
  // When the app restarts.
  await Effect.runPromise(run.operation);
  // Then the warning names both routes and nothing is refused.
  const recorded = await Effect.runPromise(run.warnings.list);
  expect(recorded.map(({ code }) => code)).toEqual(["LANDO_ROUTE_WILDCARD_TIE"]);
  expect(recorded[0]?.message).toContain("*.app.lndo.site");
  expect(recorded[0]?.message).toContain("w*.app.lndo.site");
  expect(run.trace).toContain("apply");
});

test("a selected rebuild whose build fails still reports the warning first", async () => {
  // Given a selected rebuild whose artifact build fails.
  const run = relaunch({ operation: "rebuild", services: [web.name], failBuild: true });
  // When it runs.
  const exit = await Effect.runPromiseExit(run.operation);
  // Then the failure carries the recorded warning, printed before the build began.
  expect(Exit.isFailure(exit)).toBe(true);
  const recorded = await Effect.runPromise(run.warnings.list);
  expect(recorded.map(({ code }) => code)).toEqual(["LANDO_HELPER_COMMANDS_UNAVAILABLE"]);
  expect(run.trace).toEqual(["message.warn", "pre-rebuild", "build"]);
});

test("a selected restart rechecks stock PHP support on the same cached plan at midnight UTC", async () => {
  // The unselected worker has already expired. The next minor must not depend on key order.
  const support = {
    "8.1": "2025-12-31",
    "8.2": "2026-12-31",
    invalid: "2030-12-31",
    "8.0": "2030-12-31",
    "8.10": "2030-12-31",
    "8.3": "2027-12-31",
  };
  const php = (name: ServiceName, version: string) =>
    makeServicePlanFixture({
      name,
      type: `php:${version}`,
      artifact: { kind: "ref", ref: `php:${version}-cli-bookworm` },
      extensions: { "@lando/php-security-support": support },
    });
  const plannedApp = makeExecutableAppPlanFixture({
    ...plan,
    services: { [web.name]: php(web.name, "8.2"), [worker.name]: php(worker.name, "8.1") },
  });
  const cache = { cacheRoot: plan.root, appRoot: plan.root, appName: plan.name, key: "php-eol" };
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-31T23:59:59.999Z"));
      yield* writeCachedAppPlan({ ...cache, plan: plannedApp });
      const cached = yield* readCachedAppPlan(cache);
      const service = cached?.services[web.name];
      if (!cached || !service) throw new Error("Expected the cached web service");
      const restart = () => relaunch({ operation: "restart", services: [web.name], plannedApp: cached });
      const key = yield* buildKeyForService(TestRuntimeProvider, service);
      const before = restart();
      yield* before.operation;
      expect(yield* before.warnings.list).toEqual([]);

      yield* TestClock.adjust(1);
      const after = restart();
      yield* after.operation;
      expect(yield* after.warnings.list).toEqual([
        expect.objectContaining({
          code: "LANDO_PHP_EOL",
          context: { service: web.name, version: "8.2", eolDate: "2026-12-31" },
          remediation: expect.stringContaining("php:8.3"),
        }),
      ]);
      expect(yield* buildKeyForService(TestRuntimeProvider, service)).toBe(key);
    }).pipe(Effect.provide(AppCacheService.layer), Effect.provide(TestClock.layer())),
  );
});

test("a worker-only restart reports PHP EOL at the source and covered helper commands at the worker", async () => {
  const source = makeServicePlanFixture({
    ...web,
    type: "php:8.1",
    extensions: { "@lando/php-security-support": { "8.1": "2025-12-31" } },
    mounts: [
      {
        type: "bind",
        origin: "authored",
        source: plan.root,
        realization: "passthrough",
        target: PortablePath.make("/usr/local/bin"),
        readOnly: false,
      },
    ],
  });
  const derived = makeServicePlanFixture({
    ...source,
    name: worker.name,
    endpoints: [],
    provenance: { derivedFrom: source.name },
  });
  const run = relaunch({
    operation: "restart",
    services: [derived.name],
    plannedApp: makeExecutableAppPlanFixture({
      ...plan,
      services: { [source.name]: source, [derived.name]: derived },
    }),
  });

  const recorded = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00Z"));
      yield* run.operation;
      return yield* run.warnings.list;
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(recorded.map(({ code, context }) => [code, context?.service])).toEqual([
    ["LANDO_HELPER_COMMANDS_UNAVAILABLE", "worker"],
    ["LANDO_PHP_EOL", "web"],
  ]);
});

test("a restart reports a phpunit.xml shadow warning read from the app root", async () => {
  // Given a PHP app whose service environment shadows its phpunit.xml.
  const root = mkdtempSync(join(tmpdir(), "lando-phpunit-restart-"));
  try {
    writeFileSync(
      join(root, "phpunit.xml"),
      '<phpunit><php><env name="DB_CONNECTION" value="sqlite"/></php></phpunit>',
    );
    const phpPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      id: AppId.make("phpunit-restart"),
      name: "phpunit-restart",
      slug: "phpunit-restart",
      root: AbsolutePath.make(root),
      identity: {
        appRoot: AbsolutePath.make(root),
        ownerKey: appIdentityKey("owner", root),
        dataName: "phpunit-restart",
      },
      services: {
        [ServiceName.make("appserver")]: makeServicePlanFixture({
          ...web,
          name: ServiceName.make("appserver"),
          type: "php:8.3",
          environment: { DB_CONNECTION: "mysql" },
          endpoints: [],
        }),
      },
      primaryService: plan.primaryService,
    });
    const warnings = makeCommandWarnings();
    const harness = makeHarness({ plannedApp: phpPlan });
    // When the whole app restarts.
    await Effect.runPromise(
      restartApp(
        {},
        { plan: phpPlan, root: phpPlan.root, app: { kind: "user", id: phpPlan.id, root: phpPlan.root } },
      ).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(harness.layer)),
    );
    // Then one warning names the shadowed variable and the file it was read from.
    expect(await Effect.runPromise(warnings.list)).toEqual([
      {
        code: "LANDO_PHPUNIT_ENV_SHADOWED",
        message:
          "phpunit.xml sets DB_CONNECTION for tests, but services.appserver sets it in the container environment, where it wins, so tests read the container's value.",
        remediation:
          "Move DB_CONNECTION into services.appserver.dotenv.values, which Lando writes to .env where phpunit.xml overrides it, or remove it from the service's environment.",
        context: { service: "appserver", name: "DB_CONNECTION", file: join(root, "phpunit.xml") },
      },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
