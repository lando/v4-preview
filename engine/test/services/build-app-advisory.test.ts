import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { StateStoreError } from "@lando/sdk/errors";
import { type AppPlan, GlobalConfig, LandofileShape, ServiceName } from "@lando/sdk/schema";
import { ConfigService, type LandoEvent, PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Exit, Layer, Schema, Stream } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { planWith, withTempRoots } from "./build-app-runner-test-support.ts";
import {
  captureBuild,
  retainedProvider,
  settlementStore,
  taskDispositions,
} from "./build-app-settlement-support.ts";

const advisory = {
  code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED",
  message: "Service web could not add the local Lando CA to its system trust store.",
  remediation: "Point clients at $LANDO_LOCAL_CA_CERT.",
} as const;

const trust = { id: "trust", phase: "app", command: ["trust"], user: "root", advisory };
const install = { id: "install", phase: "app", command: { command: ["install"] } };

const provider = (calls: string[], exitCodes: Readonly<Record<string, number>> = {}) => ({
  ...retainedProvider,
  execStream: (_target: unknown, command: { readonly command: readonly string[] }) => {
    const name = command.command[0] ?? "";
    calls.push(name);
    return Stream.make(
      { kind: "stdout" as const, chunk: new TextEncoder().encode(`${name} output\n`) },
      { exitCode: exitCodes[name] ?? 0 },
    );
  },
});

/** Events a start renders for the build phase: the task tree, its rows and output, and skip notices. */
const buildPhaseEvents = (events: readonly LandoEvent[]) =>
  events.filter((event) => event._tag.startsWith("task.") || event._tag === "build-step-skip");

const warningCodes = (events: readonly LandoEvent[]) =>
  events.flatMap((event) => (event._tag === "message.warn" ? [event.code] : []));

test("a failing advisory step shows nothing but its warning, and the build phase runs as before", async () => {
  await withTempRoots(async () => {
    const calls: string[] = [];
    const plan = planWith({ web: [trust, install] });
    const result = await Effect.runPromise(
      captureBuild(provider(calls, { trust: 1 }), settlementStore(), plan),
    );

    expect(Exit.isSuccess(result.exit)).toBe(true);
    expect(calls).toEqual(["trust", "install"]);
    expect(result.warnings).toEqual([
      {
        code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED",
        message: `${advisory.message} Build step web:app:trust for service web exited with code 1.`,
        remediation: advisory.remediation,
        context: { service: "web", step: "web:app:trust", transcriptPath: expect.any(String) },
      },
    ]);
    const phase = buildPhaseEvents(result.events);
    expect(phase.filter((event) => "taskId" in event && event.taskId === "web:app:trust")).toEqual([]);
    expect(phase.find((event) => event._tag === "task.tree.start")).toMatchObject({
      children: [{ id: "web:app:install" }],
    });
    taskDispositions(result.events, { "web:app:install": "task.complete" });
    expect(result.entries?.map((entry) => [entry.step, entry.outcome])).toEqual([
      ["web:app:trust", "fail"],
      ["web:app:install", "complete"],
    ]);
  });
});

test("an app whose only app steps are advisory has no build phase at all", async () => {
  await withTempRoots(async () => {
    const calls: string[] = [];
    const plan = planWith({ web: [trust], db: [{ ...trust, id: "trust" }] });

    const passing = await Effect.runPromise(captureBuild(provider(calls), settlementStore(), plan));
    const failing = await Effect.runPromise(
      captureBuild(provider(calls, { trust: 1 }), settlementStore(), plan),
    );

    expect(buildPhaseEvents(passing.events)).toEqual([]);
    expect(passing.warnings).toEqual([]);
    expect(buildPhaseEvents(failing.events)).toEqual([]);
    expect(warningCodes(failing.events)).toEqual([
      "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED",
      "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED",
    ]);
  });
});

test("an advisory step waits on no dependency gate", async () => {
  await withTempRoots(async () => {
    const calls: string[] = [];
    const inspected: string[] = [];
    const plan = planWith(
      { web: [trust], db: [] },
      {
        db: {
          healthcheck: {
            kind: "command",
            command: ["probe"],
            intervalSeconds: 0,
            timeoutSeconds: 5,
            retries: 1,
          },
        },
        web: {
          dependsOn: [{ service: ServiceName.make("db"), condition: "service_healthy", required: true }],
        },
      },
    );
    const gated = {
      ...provider(calls),
      exec: () =>
        Effect.sync(() => {
          calls.push("healthcheck");
          return { exitCode: 1, stdout: "", stderr: "" };
        }),
      inspect: (target: Parameters<typeof retainedProvider.inspect>[0]) => {
        inspected.push(String(target.service));
        return retainedProvider.inspect(target);
      },
    };

    const result = await Effect.runPromise(captureBuild(gated, settlementStore(), plan));

    expect(Exit.isSuccess(result.exit)).toBe(true);
    expect(calls).toEqual(["trust"]);
    expect(inspected).toEqual(["web"]);
  });
});

test("a failed advisory step runs again on the next start, while completed steps are reused", async () => {
  await withTempRoots(async () => {
    const calls: string[] = [];
    const store = settlementStore();
    const plan = planWith({ web: [trust, install] });
    await Effect.runPromise(captureBuild(provider(calls, { trust: 1 }), store, plan));
    calls.length = 0;

    const second = await Effect.runPromise(captureBuild(provider(calls, { trust: 1 }), store, plan));

    expect(Exit.isSuccess(second.exit)).toBe(true);
    expect(calls).toEqual(["trust"]);
    expect(second.warnings.map((warning) => warning.code)).toEqual(["LANDO_SERVICE_CA_TRUST_NOT_INSTALLED"]);
  });
});

test("an advisory step that succeeds is recorded as done and not run again for the same container", async () => {
  await withTempRoots(async () => {
    const calls: string[] = [];
    const store = settlementStore();
    const plan = planWith({ web: [trust, install] });
    const first = await Effect.runPromise(captureBuild(provider(calls), store, plan));
    calls.length = 0;

    const second = await Effect.runPromise(captureBuild(provider(calls), store, plan));

    expect(first.warnings).toEqual([]);
    expect(first.entries?.map((entry) => [entry.step, entry.outcome])).toEqual([
      ["web:app:trust", "complete"],
      ["web:app:install", "complete"],
    ]);
    expect(Exit.isSuccess(second.exit)).toBe(true);
    expect(calls).toEqual([]);
    expect(second.warnings).toEqual([]);
  });
});

test("a build-results cache that cannot be read or written only warns", async () => {
  await withTempRoots(async () => {
    const storageFailure = new StateStoreError({
      reason: "io",
      operation: "update",
      path: "/private/build-results.bin",
      remediation: "Restore access to the build-results cache.",
    });
    const plan = planWith({ web: [trust] });
    const unreadable = settlementStore({ read: () => Effect.fail(storageFailure) });
    const unwritable = settlementStore({
      update: () => Effect.fail(storageFailure),
      mutate: () => Effect.fail(storageFailure),
    });
    const readCalls: string[] = [];
    const writeCalls: string[] = [];

    const read = await Effect.runPromise(captureBuild(provider(readCalls), unreadable, plan));
    const write = await Effect.runPromise(captureBuild(provider(writeCalls), unwritable, plan));

    for (const result of [read, write]) {
      expect(Exit.isSuccess(result.exit)).toBe(true);
      expect(result.warnings).toEqual([
        expect.objectContaining({
          code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED",
          message: expect.stringContaining("build-results cache for step web:app:trust"),
        }),
      ]);
      expect(buildPhaseEvents(result.events)).toEqual([]);
    }
    // Neither cache let the step run, so neither warning gives the step-failure remediation, which points at its transcript.
    for (const result of [read, write]) {
      expect(result.warnings[0]?.remediation).not.toBe(advisory.remediation);
    }
    // An unreadable cache leaves nothing to decide reuse with, so the step waits for the next start.
    expect(readCalls).toEqual([]);
  });
});

test("a failed step whose result cannot be recorded keeps the transcript its warning names", async () => {
  await withTempRoots(async () => {
    // Given: the cache takes the step's invalidation, then refuses to record its result.
    const storageFailure = new StateStoreError({
      reason: "io",
      operation: "update",
      path: "/private/build-results.bin",
      remediation: "Restore access to the build-results cache.",
    });
    let writes = 0;
    const failAfterFirstWrite = () => {
      writes += 1;
      return writes > 1 ? Effect.fail(storageFailure) : Effect.void;
    };
    const store = settlementStore({ update: failAfterFirstWrite, mutate: failAfterFirstWrite });
    const calls: string[] = [];

    // When
    const result = await Effect.runPromise(
      captureBuild(provider(calls, { trust: 1 }), store, planWith({ web: [trust] })),
    );

    // Then
    expect(calls).toEqual(["trust"]);
    expect(result.warnings.map(({ code }) => code)).toEqual([
      "LANDO_BUILD_RESULT_NOT_RECORDED",
      "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED",
    ]);
    const transcript = result.warnings[1]?.context?.transcriptPath;
    expect(typeof transcript === "string" && existsSync(transcript)).toBe(true);
  });
});

const planHttpsApp = async (root: string): Promise<AppPlan> => {
  const appRoot = join(root, "app");
  await mkdir(appRoot, { recursive: true });
  const config = Schema.decodeUnknownSync(GlobalConfig)({});
  const dependencies = Layer.mergeAll(
    PluginRegistryLayer.layer,
    BunFileSystem.layer,
    Layer.succeed(
      ConfigService,
      ConfigService.of({
        load: Effect.succeed(config),
        get: <K extends keyof GlobalConfig>(key: K) => Effect.succeed(config[key]),
      }),
    ),
    Layer.succeed(
      PathsService,
      makeLandoPaths({ platform: "linux", home: appRoot, env: {}, userCacheRoot: join(root, "cache") }),
    ),
  );
  return Effect.runPromise(
    planWithCapabilities(
      literalTestLandofile(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "https-app",
          runtime: 4,
          services: { web: { type: "node:22" }, db: { type: "postgres" } },
        }),
        appRoot,
      ),
      TestRuntimeProvider.capabilities,
    ).pipe(Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(dependencies)))),
  );
};

test("starting an HTTPS app with no build.app steps shows no build phase; a failed trust install only warns", async () => {
  await withTempRoots(async () => {
    const root = await mkdtemp(join(process.env.LANDO_USER_CACHE_ROOT ?? "", "https-app-"));
    try {
      const plan = await planHttpsApp(root);
      expect(plan.routes.map((route) => route.scheme)).toEqual(["https"]);
      const calls: string[] = [];

      const installed = await Effect.runPromise(captureBuild(provider(calls), settlementStore(), plan));
      const failed = await Effect.runPromise(
        captureBuild(provider(calls, { sh: 1 }), settlementStore(), plan),
      );

      expect(Exit.isSuccess(installed.exit)).toBe(true);
      expect(calls.length).toBeGreaterThan(0);
      expect(buildPhaseEvents(installed.events)).toEqual([]);
      expect(warningCodes(installed.events)).toEqual([]);
      expect(Exit.isSuccess(failed.exit)).toBe(true);
      expect(buildPhaseEvents(failed.events)).toEqual([]);
      expect(new Set(warningCodes(failed.events))).toEqual(new Set(["LANDO_SERVICE_CA_TRUST_NOT_INSTALLED"]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
