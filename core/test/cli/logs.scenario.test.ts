import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { followLogsApp, logsApp, renderLogsAppResult } from "@lando/core/cli/operations";
import { ProviderUnavailableError } from "@lando/core/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LogSource,
  LogSourceId,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/core/schema";
import {
  AppPlanner,
  FileSystem,
  GlobalAppService,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
  StateStore,
  StreamFrameSink,
} from "@lando/core/services";
import { makeTestStateStore } from "@lando/core/testing";
import { makeGlobalAppServiceForRoot } from "@lando/engine/global-app/service";
import { LogsAppResult, logsAppForTarget } from "@lando/engine/operations/logs";
import { HostProviderOverride } from "@lando/engine/providers/host-provider";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "@lando/engine/services/build-artifact-results";
import { BuildOwner } from "@lando/engine/services/build-results";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { outputRegisteredTestProvider } from "@lando/engine/testing/output-provider";
import { makeLandoPaths } from "@lando/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { StreamFrame } from "@lando/sdk/schema";
import type { LogChunk, LogOptions, LogTarget, RuntimeProviderShape } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Redacted, Schema, Stream, Struct } from "effect";
import { logsSpec } from "../../src/cli/command-specs/app-exec.ts";
import { appsScratchLogsSpec } from "../../src/cli/command-specs/apps-scratch.ts";
import { globalLogsSpec } from "../../src/cli/command-specs/meta-global.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import { type RunResult, runSource } from "./subprocess-support.ts";

const providerId = ProviderId.make("lando");

const capabilities: ProviderCapabilities = {
  ...Struct.omit(TestRuntimeProvider.capabilities, [
    "composeKnobs",
    "composeServiceFields",
    "authoredNetworks",
    "composeProjectFields",
  ]),
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  architectureEmulation: false,
  composeSpec: "portable",
};

const servicePlan = (name: "web" | "database"): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: name === "web" ? "node" : "postgres",
    provider: providerId,
    artifact: { kind: "ref", ref: name === "web" ? "node:22-alpine" : "postgres:16-alpine" },
    command: name === "web" ? ["node", "server.js"] : ["postgres"],
    endpoints:
      name === "web"
        ? [{ kind: "published", port: 3000, protocol: "http", name: "http", publication: { hostPort: 3000 } }]
        : [
            {
              kind: "published",
              port: 5432,
              protocol: "tcp",
              name: "database",
              publication: { hostPort: 5432 },
            },
          ],
  });

const web = servicePlan("web");
const database = servicePlan("database");
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("test-logs"),
  name: "test-logs",
  slug: "test-logs",
  root: AbsolutePath.make("/tmp/test-logs"),
  provider: providerId,
  services: { [web.name]: web, [database.name]: database },
  primaryService: undefined,
});

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-logs-scenario-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> =>
  runSource({ root: cwd }, args);

const makeLogsLayer = (
  overrides: {
    readonly appPlan?: AppPlan;
    readonly applied?: boolean;
    readonly serviceLogs?: boolean;
    readonly serviceLogSources?: boolean;
    readonly defaultProviderServiceLogs?: boolean;
    readonly providerValues?: readonly string[];
    readonly logs?: (target: LogTarget, options: LogOptions) => Stream.Stream<LogChunk, never>;
  } = {},
) => {
  const effectivePlan = overrides.appPlan ?? plan;
  const currentPlan = currentTestPlan(effectivePlan);
  const logCalls: Array<{ readonly target: LogTarget; readonly options: LogOptions }> = [];
  const effectiveCapabilities: ProviderCapabilities = {
    ...capabilities,
    ...(overrides.serviceLogs === undefined ? {} : { serviceLogs: overrides.serviceLogs }),
    ...(overrides.serviceLogSources === undefined ? {} : { serviceLogSources: overrides.serviceLogSources }),
  };
  const defaultProviderCapabilities: ProviderCapabilities = {
    ...effectiveCapabilities,
    ...(overrides.defaultProviderServiceLogs === undefined
      ? {}
      : { serviceLogs: overrides.defaultProviderServiceLogs }),
  };
  const provider: RuntimeProviderShape = {
    id: "lando",
    displayName: "Lando Runtime Provider",
    version: "0.0.0",
    platform: "linux",
    capabilities: effectiveCapabilities,
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "buildArtifact",
          message: "unavailable",
          remediation: "Install or start the `lando` provider and confirm it can perform `buildArtifact`.",
        }),
      ),
    pullArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "pullArtifact",
          message: "unavailable",
          remediation: "Install or start the `lando` provider and confirm it can perform `pullArtifact`.",
        }),
      ),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: () => Effect.succeed({ changed: false }),
    restart: () => Effect.void,
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    bringDown: () =>
      Effect.succeed({ kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } }),
    bringDownObserved: (observed) => Effect.succeed({ service: observed.service, action: "absent" as const }),
    readAppEnvironment: () =>
      Effect.succeed((overrides.providerValues ?? []).map((value) => Redacted.make(value))),
    exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    execStream: () => Stream.die("not used"),
    run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    runStream: () => Stream.die("not used"),
    logs: (target, options) => {
      logCalls.push({ target, options });
      if (overrides.logs !== undefined) return overrides.logs(target, options);
      const chunks: LogChunk[] = [
        { service: target.service, stream: "stdout", line: `${String(target.service)} line 1` },
        { service: target.service, stream: "stderr", line: `${String(target.service)} warn` },
      ];
      return Stream.fromIterable(chunks);
    },
    inspect: () =>
      Effect.succeed({
        app: effectivePlan.id,
        service: ServiceName.make("web"),
        providerId,
        status: "running",
        publications: { status: "present", bindings: [] },
      }),
    list: () => Effect.succeed([]),
    snapshotVolume: () => Effect.die("not used"),
    removeVolumeSnapshot: () => Effect.die("not used"),
    restoreVolume: () => Effect.die("not used"),
    locateVolume: () => Effect.die("not used"),
    volumeHolders: () => Effect.die("not used"),
    listVolumes: () => Effect.succeed([]),
    removeVolume: () => Effect.succeed({ outcome: "removed" as const }),
    copyToService: () => Effect.die("not used"),
    copyFromService: () => Stream.die("not used"),
    exportVolume: () => Stream.empty,
    importVolume: () => Effect.void,
    exportArtifact: () => Stream.die("not used"),
    importArtifact: () => Effect.die("not used"),
  };

  const layer = Layer.mergeAll(
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(literalLandofile({ name: "test-logs", services: {} }, effectivePlan.root)),
      }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentPlan) })),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        appliedPlansFor: () => Effect.succeed(overrides.applied ? [currentPlan] : []),
        list: Effect.succeed([providerId]),
        // The host provider, selected with no target, can differ from the plan's provider.
        select: (target) => {
          const registered = outputRegisteredTestProvider(provider, effectivePlan);
          return Effect.succeed(
            target === undefined ? { ...registered, capabilities: defaultProviderCapabilities } : registered,
          );
        },
      }),
    ),
  );

  return { layer, currentPlan, logCalls };
};

describe("lando logs", () => {
  test("collects log lines from every planned service via the provider", async () => {
    const harness = makeLogsLayer();
    const result = await Effect.runPromise(logsApp().pipe(Effect.provide(harness.layer)));

    expect(harness.logCalls.map((call) => String(call.target.service))).toEqual(["web", "database"]);
    expect(harness.logCalls.every((call) => call.target.plan === harness.currentPlan)).toBe(true);
    expect(harness.logCalls.every((call) => call.options.follow === false)).toBe(true);
    expect(result.lines.map((line) => `${line.service}/${line.stream}/${line.line}`)).toEqual([
      "web/stdout/web line 1",
      "web/stderr/web warn",
      "database/stdout/database line 1",
      "database/stderr/database warn",
    ]);
    const rendered = renderLogsAppResult(result);
    expect(rendered).toContain("web stdout: web line 1");
    expect(rendered).toContain("database stderr: database warn");
  });

  test.each([
    ["decorated TTY text", "lando", "text", true, logsSpec],
    ["plain text", "plain", "text", false, logsSpec],
    ["JSON frames", "json", "json", false, logsSpec],
    ["global JSON frames", "json", "json", false, globalLogsSpec],
  ] as const)(
    "masks a secret that spans collected log lines in %s",
    async (_label, mode, format, isTTY, spec) => {
      // Given a quoted password that a service writes across three log lines.
      const harness = makeLogsLayer({
        applied: spec === globalLogsSpec,
        logs: (target) =>
          Stream.fromIterable(
            ['password="first', "canary-spanning-log-secret", 'last"', "after"].map((line) => ({
              service: target.service,
              stream: "stdout" as const,
              line,
            })),
          ),
      });
      const io = createBufferedRendererIO({ isTTY, stdoutIsTTY: isTTY });
      const input = { flags: { service: "web" } };
      const globalApp = Layer.effect(
        GlobalAppService,
        Effect.gen(function* () {
          return makeGlobalAppServiceForRoot(Effect.succeed(plan.root), yield* FileSystem);
        }),
      ).pipe(Layer.provide(BunFileSystem.layer));

      // When the logs spec runs through the CLI boundary.
      await runWithRendererHandling(
        spec.run(input).pipe(Effect.provideService(HostProviderOverride, providerId)),
        {
          runtime: Layer.merge(harness.layer, globalApp) as Layer.Layer<unknown>,
          rendererMode: mode,
          resultFormat: format,
          command: spec.id,
          resultSchema: LogsAppResult,
          streaming: StreamFrame,
          ...(spec.streamFrames === undefined ? {} : { streamFrames: spec.streamFrames }),
          render: (result, context) => spec.render?.(result, input, context),
          formatError: ({ error }) => String(error),
          io,
        },
      );

      // Then every surface shows the masked value and keeps the following line.
      const output = io.stdout() + io.stderr();
      expect(output).not.toContain("canary-spanning-log-secret");
      expect(output).toContain("password=[redacted]");
      expect(output).toContain("after");
    },
  );

  test("bound-target logs preserve the requested follow option", async () => {
    const harness = makeLogsLayer();
    await Effect.runPromise(
      Stream.runDrain(
        logsAppForTarget(
          { follow: true, services: [ServiceName.make("web")] },
          { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
        ),
      ).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls).toHaveLength(1);
    expect(harness.logCalls[0]?.options.follow).toBe(true);
    expect(harness.logCalls[0]?.target.plan).toBe(plan);
  });

  test("filters by --service when set", async () => {
    const harness = makeLogsLayer();
    const result = await Effect.runPromise(
      logsApp({ services: [ServiceName.make("database")] }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls.map((call) => String(call.target.service))).toEqual(["database"]);
    expect(result.lines.every((line) => line.service === "database")).toBe(true);
  });

  test("forwards --tail options to the provider (snapshot mode)", async () => {
    const harness = makeLogsLayer();
    await Effect.runPromise(logsApp({ tail: 25 }).pipe(Effect.provide(harness.layer)));

    expect(harness.logCalls[0]?.options).toEqual({ follow: false, tail: 25, sources: [] });
  });

  test("passes each service plan's resolved log sources to the provider", async () => {
    const webLogSources = [
      Schema.decodeUnknownSync(LogSource)({
        id: "app-file",
        path: "/app/logs/app.log",
        stream: "stdout",
        strategy: "follow",
      }),
    ];
    const webWithSources: ServicePlan = makeServicePlanFixture({ ...web, logSources: webLogSources });
    const planWithSources: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [webWithSources.name]: webWithSources, [database.name]: database },
      primaryService: plan.primaryService,
    });
    const harness = makeLogsLayer({ appPlan: planWithSources });

    await Effect.runPromise(
      logsApp({ services: [ServiceName.make("web")] }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls[0]?.options.sources).toEqual(webLogSources);
  });

  test("does not pass follow sources when the provider cannot realize service log sources", async () => {
    const followSource = Schema.decodeUnknownSync(LogSource)({
      id: "app-file",
      path: "/app/logs/app.log",
      stream: "stdout",
      strategy: "follow",
    });
    const redirectSource = Schema.decodeUnknownSync(LogSource)({
      id: "redirected",
      path: "/app/logs/redirected.log",
      stream: "stderr",
      strategy: "redirect",
    });
    const webWithSources: ServicePlan = makeServicePlanFixture({
      ...web,
      logSources: [followSource, redirectSource],
    });
    const planWithSources: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [webWithSources.name]: webWithSources, [database.name]: database },
      primaryService: plan.primaryService,
    });
    const harness = makeLogsLayer({ appPlan: planWithSources, serviceLogSources: false });

    await Effect.runPromise(
      logsApp({ services: [ServiceName.make("web")] }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls[0]?.options.sources).toEqual([redirectSource]);
  });

  test("passes an empty log source list when a fresh plan has no resolved sources", async () => {
    const harness = makeLogsLayer();

    await Effect.runPromise(
      logsApp({ services: [ServiceName.make("web")] }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls[0]?.options.sources).toEqual([]);
  });

  const withWebSources = (sources: ServicePlan["logSources"]): AppPlan => {
    const webWithSources: ServicePlan = makeServicePlanFixture({
      ...web,
      ...(sources === undefined ? {} : { logSources: sources }),
    });
    return makeAppPlanFixture({
      ...plan,
      services: { [webWithSources.name]: webWithSources, [database.name]: database },
      primaryService: plan.primaryService,
    });
  };

  test("--source restricts resolved sources to one declared source and sets LogOptions.source", async () => {
    const appFile = Schema.decodeUnknownSync(LogSource)({
      id: "app-file",
      path: "/app/logs/app.log",
      stream: "stdout",
      strategy: "follow",
    });
    const other = Schema.decodeUnknownSync(LogSource)({
      id: "other",
      path: "/app/logs/other.log",
      stream: "stderr",
      strategy: "follow",
    });
    const harness = makeLogsLayer({ appPlan: withWebSources([appFile, other]) });

    await Effect.runPromise(
      logsApp({ services: [ServiceName.make("web")], source: "app-file" }).pipe(
        Effect.provide(harness.layer),
      ),
    );

    expect(harness.logCalls[0]?.options.sources).toEqual([appFile]);
    expect(harness.logCalls[0]?.options.source).toBe(LogSourceId.make("app-file"));
  });

  test("--source console restricts to the implicit console stream with no file sources", async () => {
    const appFile = Schema.decodeUnknownSync(LogSource)({
      id: "app-file",
      path: "/app/logs/app.log",
      stream: "stdout",
      strategy: "follow",
    });
    const harness = makeLogsLayer({ appPlan: withWebSources([appFile]) });

    await Effect.runPromise(
      logsApp({ services: [ServiceName.make("web")], source: "console" }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls[0]?.options.sources).toEqual([]);
    expect(harness.logCalls[0]?.options.source).toBeUndefined();
  });

  test.each([false, true])(
    "--source selects native aliases without file capability, follow=%s",
    async (follow) => {
      // Given an alias on web, but not on the database service.
      const access = Schema.decodeUnknownSync(LogSource)({
        id: "access",
        strategy: "console",
        stream: "stdout",
      });
      const harness = makeLogsLayer({ appPlan: withWebSources([access]), serviceLogSources: false });
      // When selecting that source across the app.
      await Effect.runPromise(
        (follow ? followLogsApp({ source: "access" }) : logsApp({ source: "access" })).pipe(
          Effect.provide(harness.layer),
        ),
      );
      // Then only web is subscribed, with the descriptor and selected logical id.
      expect(harness.logCalls.map((call) => String(call.target.service))).toEqual(["web"]);
      expect(harness.logCalls[0]?.options).toEqual({
        follow,
        sources: [access],
        source: LogSourceId.make("access"),
      });
    },
  );

  test("--source for a redirected source keeps its descriptor and logical selection", async () => {
    const access = Schema.decodeUnknownSync(LogSource)({
      id: "access",
      path: "/var/log/apache/access.log",
      stream: "stdout",
      strategy: "redirect",
    });
    const harness = makeLogsLayer({ appPlan: withWebSources([access]) });

    const result = await Effect.runPromise(
      logsApp({ services: [ServiceName.make("web")], source: "access" }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls[0]?.options.sources).toEqual([access]);
    expect(harness.logCalls[0]?.options.source).toBe(LogSourceId.make("access"));
    expect(result.lines.map((line) => line.line)).toContain("web line 1");
  });

  test("--source for an unavailable follow source fails before provider logs are opened", async () => {
    const appFile = Schema.decodeUnknownSync(LogSource)({
      id: "app-file",
      path: "/app/logs/app.log",
      stream: "stdout",
      strategy: "follow",
    });
    const harness = makeLogsLayer({ appPlan: withWebSources([appFile]), serviceLogSources: false });

    const exit = await Effect.runPromiseExit(
      logsApp({ services: [ServiceName.make("web")], source: "app-file" }).pipe(
        Effect.provide(harness.layer),
      ),
    );

    expect(harness.logCalls).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        const error = failure.value as { _tag: string; message: string; capability: string };
        expect(error._tag).toBe("CapabilityError");
        expect(error.message).toContain("app-file");
        expect(error.capability).toBe("serviceLogSources");
      }
    }
  });

  test.each([
    ["snapshot JSON", {}, "json"],
    ["followed JSON", { follow: true }, "json"],
    ["snapshot text", {}, "text"],
    ["followed text", { follow: true }, "text"],
  ] as const)(
    "%s reports a skipped file source once and still prints the console",
    async (_label, flags, format) => {
      // Given a service with an optional log file the provider cannot read.
      const appFile = Schema.decodeUnknownSync(LogSource)({
        id: "app-file",
        path: "/app/logs/app.log",
        stream: "stdout",
        strategy: "follow",
      });
      const harness = makeLogsLayer({ appPlan: withWebSources([appFile]), serviceLogSources: false });
      const io = createBufferedRendererIO({ isTTY: false });
      const input = { flags: { service: "web", ...flags } };

      // When the logs command runs through the CLI boundary.
      await runWithRendererHandling(logsSpec.run(input), {
        runtime: Layer.merge(harness.layer, LandoEventService.layerRuntime) as Layer.Layer<unknown>,
        rendererMode: format === "json" ? "json" : "plain",
        resultFormat: format,
        command: logsSpec.id,
        resultSchema: LogsAppResult,
        streaming: StreamFrame,
        ...("follow" in flags ? { streamingMode: "live" as const } : {}),
        ...(logsSpec.streamFrames === undefined ? {} : { streamFrames: logsSpec.streamFrames }),
        render: (result, context) => logsSpec.render?.(result, input, context),
        formatError: ({ error }) => String(error),
        io,
      });

      // Then the console lines arrive and the skipped source is reported once.
      expect(io.stdout()).toContain("web line 1");
      if (format === "json") {
        const terminal = Schema.decodeUnknownSync(StreamFrame)(JSON.parse(io.stdoutLines().at(-1) ?? "null"));
        if (terminal._tag !== "result") throw new Error("expected terminal result frame");
        expect(terminal.envelope.ok).toBe(true);
        expect(terminal.envelope.warnings).toMatchObject([
          { code: "LANDO_LOG_SOURCES_SKIPPED", context: { provider: "lando", sources: "web:app-file" } },
        ]);
      } else {
        expect(io.stderr().split("app-file (/app/logs/app.log)")).toHaveLength(2);
        expect(io.stderr()).toContain("--source console");
      }
    },
  );

  test("--source with an unknown id fails listing known sources and never calls the provider", async () => {
    const appFile = Schema.decodeUnknownSync(LogSource)({
      id: "app-file",
      path: "/app/logs/app.log",
      stream: "stdout",
      strategy: "follow",
    });
    const harness = makeLogsLayer({ appPlan: withWebSources([appFile]) });

    const exit = await Effect.runPromiseExit(
      logsApp({ services: [ServiceName.make("web")], source: "nope" }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        const error = failure.value as { _tag: string; message: string };
        expect(error._tag).toBe("ToolingExecError");
        expect(error.message).toContain("nope");
        expect(error.message).toContain("console");
        expect(error.message).toContain("app-file");
      }
    }
  });

  test("labels rendered lines by declared source while console lines stay unlabeled", () => {
    const rendered = renderLogsAppResult({
      app: "test-logs",
      lines: [
        { service: "database", stream: "stdout", line: "slow query", source: "slow-query" },
        { service: "database", stream: "stdout", line: "console line" },
      ],
    });

    expect(rendered).toContain("database stdout [slow-query]: slow query");
    expect(rendered).toContain("database stdout: console line");
  });

  test("reports empty build history without prescribing a forced rebuild", () => {
    const rendered = renderLogsAppResult({ app: "test-logs", lines: [] }, { buildOutput: true });

    expect(rendered).toContain("test-logs");
    expect(rendered).toContain("no recorded build output");
    expect(rendered).not.toContain("lando rebuild");
    expect(rendered).not.toContain("no log lines");
  });

  test("follow mode under --format json carries source on stdout/stderr frames", async () => {
    const appFile = Schema.decodeUnknownSync(LogSource)({
      id: "app-file",
      path: "/app/logs/app.log",
      stream: "stdout",
      strategy: "follow",
    });
    const harness = makeLogsLayer({
      appPlan: withWebSources([appFile]),
      logs: (target) =>
        Stream.fromIterable([
          {
            service: target.service,
            source: LogSourceId.make("app-file"),
            stream: "stdout" as const,
            line: "sourced line",
          },
        ]),
    });
    const io = createBufferedRendererIO({ isTTY: false });
    await runWithRendererHandling(
      followLogsApp({ follow: true, services: [ServiceName.make("web")], source: "app-file" }),
      {
        runtime: harness.layer,
        rendererMode: "json",
        resultFormat: "json",
        command: "app:logs",
        resultSchema: LogsAppResult,
        streaming: StreamFrame,
        streamingMode: "live",
        io,
        formatError: ({ error }) => String(error),
      },
    );

    const frames = io.stdoutLines().map((line) => JSON.parse(line) as { _tag: string; source?: string });
    const sourced = frames.find((frame) => frame._tag === "stdout" && frame.source === "app-file");
    expect(sourced).toBeDefined();
  });

  test("fails up front with CapabilityError when the provider cannot stream logs", async () => {
    const harness = makeLogsLayer({ serviceLogs: false });
    const exit = await Effect.runPromiseExit(logsApp().pipe(Effect.provide(harness.layer)));

    expect(harness.logCalls).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        const error = failure.value as { _tag: string; capability: string };
        expect(error._tag).toBe("CapabilityError");
        expect(error.capability).toBe("serviceLogs");
      }
    }
  });

  test("streams logs when the plan's provider supports serviceLogs even if the default provider does not", async () => {
    const harness = makeLogsLayer({ serviceLogs: true, defaultProviderServiceLogs: false });
    const result = await Effect.runPromise(logsApp().pipe(Effect.provide(harness.layer)));

    expect(harness.logCalls.map((call) => String(call.target.service))).toEqual(["web", "database"]);
    expect(result.lines.length).toBeGreaterThan(0);
  });

  test("fails with CapabilityError from the plan's provider even when the default provider advertises serviceLogs", async () => {
    const harness = makeLogsLayer({ serviceLogs: false, defaultProviderServiceLogs: true });
    const exit = await Effect.runPromiseExit(logsApp().pipe(Effect.provide(harness.layer)));

    expect(harness.logCalls).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        const error = failure.value as { _tag: string; capability: string; providerId: string };
        expect(error._tag).toBe("CapabilityError");
        expect(error.capability).toBe("serviceLogs");
        expect(error.providerId).toBe("lando");
      }
    }
  });

  test("normalizes a valid --since duration to a Unix-second cursor for the provider", async () => {
    const harness = makeLogsLayer();
    const before = Math.floor(Date.now() / 1000);
    await Effect.runPromise(logsApp({ since: "1h" }).pipe(Effect.provide(harness.layer)));
    const after = Math.floor(Date.now() / 1000);

    const forwarded = Number(harness.logCalls[0]?.options.since);
    expect(Number.isInteger(forwarded)).toBe(true);
    expect(forwarded).toBeGreaterThanOrEqual(before - 3600 - 1);
    expect(forwarded).toBeLessThanOrEqual(after - 3600 + 1);
  });

  test("normalizes a valid --since RFC3339 timestamp to a Unix-second cursor", async () => {
    const harness = makeLogsLayer();
    const ts = "2026-05-15T00:00:00Z";
    await Effect.runPromise(logsApp({ since: ts }).pipe(Effect.provide(harness.layer)));

    expect(harness.logCalls[0]?.options.since).toBe(String(Math.floor(Date.parse(ts) / 1000)));
  });

  for (const invalid of [
    "yesterday",
    "2026-05-15",
    "2026-05-15 00:00:00Z",
    "2026-05-15T00:00Z",
    "0",
    "2026-02-31T00:00:00Z",
    "2026-04-31T00:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-13-01T00:00:00Z",
  ]) {
    test(`rejects the invalid --since grammar "${invalid}" with remediation and no provider call`, async () => {
      const harness = makeLogsLayer();
      const exit = await Effect.runPromiseExit(
        logsApp({ since: invalid }).pipe(Effect.provide(harness.layer)),
      );

      expect(harness.logCalls).toEqual([]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value as { _tag: string; message: string };
          expect(error._tag).toBe("ToolingExecError");
          expect(error.message).toContain("since");
          expect(error.message).toContain("duration");
        }
      }
    });
  }

  test("followLogsApp streams each provider chunk live through the StreamFrameSink", async () => {
    const harness = makeLogsLayer();
    const emitted: Array<{ readonly _tag: string; readonly chunk: string; readonly service?: string }> = [];
    const sink = Layer.succeed(
      StreamFrameSink,
      StreamFrameSink.of({
        emit: (frame) =>
          Effect.sync(() => {
            emitted.push({
              _tag: frame._tag,
              chunk: typeof frame.chunk === "string" ? frame.chunk : new TextDecoder().decode(frame.chunk),
              ...(frame.service === undefined ? {} : { service: frame.service }),
            });
          }),
      }),
    );
    const result = await Effect.runPromise(
      followLogsApp({ follow: true }).pipe(Effect.provide(Layer.merge(harness.layer, sink))),
    );

    expect(result).toEqual({ app: harness.currentPlan.name });
    expect(harness.logCalls.every((call) => call.options.follow === true)).toBe(true);
    expect(harness.logCalls.every((call) => call.target.plan === harness.currentPlan)).toBe(true);
    expect(emitted.map((frame) => `${frame.service}/${frame._tag}/${frame.chunk}`).sort()).toEqual(
      [
        "database/stderr/database warn",
        "database/stdout/database line 1",
        "web/stderr/web warn",
        "web/stdout/web line 1",
      ].sort(),
    );
  });

  test("follow mode emits StreamFrame NDJSON lines + a terminal result frame under --format json", async () => {
    const harness = makeLogsLayer();
    const io = createBufferedRendererIO({ isTTY: false });
    await runWithRendererHandling(followLogsApp({ follow: true }), {
      runtime: harness.layer,
      rendererMode: "json",
      resultFormat: "json",
      command: "app:logs",
      resultSchema: LogsAppResult,
      streaming: StreamFrame,
      streamingMode: "live",
      io,
      formatError: ({ error }) => String(error),
    });

    const frames = io.stdoutLines().map((line) => JSON.parse(line) as { _tag: string });
    const tags = frames.map((frame) => frame._tag);
    expect(tags.filter((tag) => tag === "stdout").length).toBe(2);
    expect(tags.filter((tag) => tag === "stderr").length).toBe(2);
    expect(tags[tags.length - 1]).toBe("result");
    const terminal = Schema.decodeUnknownSync(StreamFrame)(JSON.parse(io.stdoutLines().at(-1) ?? "null"));
    if (terminal._tag !== "result") throw new Error("expected terminal result frame");
    expect(terminal.envelope.result).toEqual({ app: harness.currentPlan.name });
    expect(Schema.is(LogsAppResult)(terminal.envelope.result)).toBe(true);
  });

  test("follow mode interrupts the provider stream and runs Scope cleanup on abort", async () => {
    let released = false;
    const controller = new AbortController();
    const infinite = (target: LogTarget): Stream.Stream<LogChunk, never> =>
      Stream.fromEffectRepeat(
        Effect.succeed({ service: target.service, stream: "stdout" as const, line: "tick" }),
      ).pipe(
        Stream.ensuring(
          Effect.sync(() => {
            released = true;
          }),
        ),
      );
    const harness = makeLogsLayer({ serviceLogs: true, logs: infinite });
    let seen = 0;
    const sink = Layer.succeed(
      StreamFrameSink,
      StreamFrameSink.of({
        emit: () =>
          Effect.sync(() => {
            seen += 1;
            if (seen === 3) controller.abort();
          }),
      }),
    );

    const result = await Effect.runPromise(
      followLogsApp({ follow: true, signal: controller.signal }).pipe(
        Effect.provide(Layer.merge(harness.layer, sink)),
      ),
    );

    expect(result).toEqual({ app: harness.currentPlan.name });
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(released).toBe(true);
  });

  test("Ctrl+C on a CLI log follower cancels the command rather than returning a result", async () => {
    // Given a CLI follow whose run input and command boundary share one SIGINT signal, as the CLI wires them.
    let released = false;
    const controller = new AbortController();
    let ticks = 0;
    const infinite = (target: LogTarget): Stream.Stream<LogChunk, never> =>
      Stream.fromEffectRepeat(
        Effect.sync(() => {
          ticks += 1;
          if (ticks === 3) controller.abort("SIGINT");
          return { service: target.service, stream: "stdout" as const, line: "tick" };
        }),
      ).pipe(
        Stream.ensuring(
          Effect.sync(() => {
            released = true;
          }),
        ),
      );
    const harness = makeLogsLayer({ serviceLogs: true, logs: infinite });
    const io = createBufferedRendererIO({ isTTY: false });
    const codes: number[] = [];
    // When SIGINT arrives while the follow runs.
    await runWithRendererHandling(followLogsApp({ follow: true, signal: controller.signal }), {
      runtime: harness.layer,
      signal: controller.signal,
      rendererMode: "json",
      resultFormat: "json",
      command: "app:logs",
      resultSchema: LogsAppResult,
      streaming: StreamFrame,
      streamingMode: "live",
      io,
      setExitCode: (code) => codes.push(code),
      formatError: ({ error }) => String(error),
    });
    // Then the command ends as interrupted with exit 130 and the provider stream is released.
    const terminal = Schema.decodeUnknownSync(StreamFrame)(JSON.parse(io.stdoutLines().at(-1) ?? "null"));
    expect(terminal).toMatchObject({
      _tag: "result",
      envelope: { ok: false, error: { _tag: "CommandInterruptedError", signal: "SIGINT" } },
    });
    expect(codes).toEqual([130]);
    expect(released).toBe(true);
  });

  test("followLogsApp without options.signal stays cancellable via Effect interruption with Scope cleanup", async () => {
    let released = false;
    const infinite = (target: LogTarget): Stream.Stream<LogChunk, never> =>
      Stream.fromEffectRepeat(
        Effect.succeed({ service: target.service, stream: "stdout" as const, line: "tick" }),
      ).pipe(
        Stream.ensuring(
          Effect.sync(() => {
            released = true;
          }),
        ),
      );
    const harness = makeLogsLayer({ serviceLogs: true, logs: infinite });
    const controller = new AbortController();
    let seen = 0;
    const sink = Layer.succeed(
      StreamFrameSink,
      StreamFrameSink.of({
        emit: () =>
          Effect.sync(() => {
            seen += 1;
            if (seen === 3) controller.abort();
          }),
      }),
    );

    const exit = await Effect.runPromiseExit(
      followLogsApp({ follow: true }).pipe(Effect.provide(Layer.merge(harness.layer, sink))),
      { signal: controller.signal },
    );

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(released).toBe(true);
  });

  test("follow mode preserves stdout and stderr for live human lines under text format", async () => {
    const harness = makeLogsLayer();
    const io = createBufferedRendererIO({ isTTY: false });
    await runWithRendererHandling(followLogsApp({ follow: true }), {
      runtime: harness.layer,
      rendererMode: "plain",
      resultFormat: "text",
      command: "app:logs",
      resultSchema: LogsAppResult,
      streaming: StreamFrame,
      streamingMode: "live",
      io,
      formatError: ({ error }) => String(error),
    });

    expect(io.stdout().trim().split("\n").sort()).toEqual([
      "database stdout: database line 1",
      "web stdout: web line 1",
    ]);
    expect(io.stderr().trim().split("\n").sort()).toEqual([
      "database stderr: database warn",
      "web stderr: web warn",
    ]);
  });

  test("fails outside an app directory with init remediation", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["logs"], dir);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("No .lando.yml or .lando.ts found");
      expect(result.stderr).toContain("lando init");
    });
  });

  test("fails with available service list when --service does not match the plan", async () => {
    const harness = makeLogsLayer();
    const exit = await Effect.runPromiseExit(
      logsApp({ services: [ServiceName.make("nope")] }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        const error = failure.value as { _tag: string; message: string };
        expect(error._tag).toBe("ToolingExecError");
        expect(error.message).toContain("nope");
        expect(error.message).toContain("available: database, web");
      }
    }
  });

  test("source CLI accepts --follow on an empty-service app with exit 0 and no deferral", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: test-logs-follow\nservices: {}\n");
      const result = await runCli(["logs", "--follow"], dir);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).not.toContain("NotImplementedError");
      expect(result.stderr).not.toContain("deferred");
    });
  });

  test("native --build prints recorded build output as build-sourced lines", async () => {
    const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-logs-build-scenario-")));
    try {
      const state = makeTestStateStore();
      const transcript = join(
        dataRoot,
        "builds",
        "owners",
        BuildOwner.fromPlan(plan).key,
        "artifact",
        "web",
        "image.log",
      );
      await mkdir(dirname(transcript), { recursive: true });
      await writeFile(transcript, "built image\n");
      const bucket = await Effect.runPromise(openArtifactBuildResults(state.service));
      await Effect.runPromise(
        recordArtifactBuildResult(bucket, {
          owner: BuildOwner.fromPlan(plan).key,
          providerId: String(plan.provider),
          artifactRef: "web:built",
          buildKey: "image",
          service: web.name,
          phase: "artifact",
          outcome: "complete",
          durationMs: 1,
          transcriptPath: AbsolutePath.make(transcript),
        }),
      );
      const harness = makeLogsLayer();
      const layer = Layer.mergeAll(
        harness.layer,
        Layer.succeed(
          PathsService,
          makeLandoPaths({
            env: {},
            platform: "linux",
            userDataRoot: dataRoot,
            userCacheRoot: join(dataRoot, "cache"),
            userConfRoot: join(dataRoot, "conf"),
            systemPluginRoot: join(dataRoot, "plugins"),
          }),
        ),
        Layer.succeed(StateStore, state.service),
      );
      const io = createBufferedRendererIO({ isTTY: false });
      const input = { flags: { build: true } };

      await runWithRendererHandling(logsSpec.run(input), {
        // Match native dispatch: LandoCommandSpec erases the command's service requirement to unknown.
        runtime: layer as Layer.Layer<unknown>,
        rendererMode: "plain",
        resultFormat: "text",
        command: "app:logs",
        resultSchema: LogsAppResult,
        render: (result, context) => logsSpec.render?.(result, input, context),
        formatError: ({ error }) => String(error),
        io,
      });

      expect(io.stdout()).toContain("web stdout [build]: built image");
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  test.each(["follow", "since", "source", "timestamps"] as const)(
    "source CLI rejects --build with --%s as a usage error",
    async (flag) => {
      await withTempCwd(async (dir) => {
        await writeFile(join(dir, ".lando.yml"), "name: test-logs-build\nservices: {}\n");
        const value =
          flag === "follow" || flag === "timestamps" ? [] : [flag === "since" ? "15m" : "console"];
        const result = await runCli(["logs", "--build", `--${flag}`, ...value], dir);

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain(`Remove --${flag}`);
      });
    },
  );

  test("rejects --build with --follow outside an app directory as a usage error", async () => {
    await withTempCwd(async (dir) => {
      // Given a directory with no Landofile.
      const result = await runCli(["logs", "--build", "--follow"], dir);

      // Then the flag conflict is a usage error, not a missing-app failure.
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("logs: --build cannot be combined with --follow.");
      expect(result.stderr).toContain("Remove --follow when using --build.");
      expect(result.stderr).not.toContain("No .lando.yml");
    });
  });

  test("source CLI rejects an invalid --since grammar with remediation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: test-logs-since\nservices: {}\n");
      const result = await runCli(["logs", "--since", "yesterday"], dir);

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).not.toContain("NotImplementedError");
      expect(result.stderr).toContain("since");
    });
  });

  const cache: ServicePlan = makeServicePlanFixture({ ...database, name: ServiceName.make("cache") });
  const threeServicePlan: AppPlan = makeAppPlanFixture({
    ...plan,
    services: { [web.name]: web, [database.name]: database, [cache.name]: cache },
    primaryService: plan.primaryService,
  });

  /** Runs the logs spec through the CLI boundary and returns the IO it wrote to. */
  const runLogsSpec = async (
    harness: ReturnType<typeof makeLogsLayer>,
    flags: Readonly<Record<string, unknown>>,
    format: "text" | "json" | "yaml" = "text",
  ) => {
    const io = createBufferedRendererIO({ isTTY: false });
    const input = { flags };
    await runWithRendererHandling(logsSpec.run(input), {
      // Match native dispatch: LandoCommandSpec erases the command's service requirement to unknown.
      runtime: harness.layer as Layer.Layer<unknown>,
      rendererMode: format === "json" ? "json" : "plain",
      resultFormat: format,
      command: logsSpec.id,
      resultSchema: LogsAppResult,
      streaming: StreamFrame,
      ...(flags.follow === true ? { streamingMode: "live" as const } : {}),
      ...(logsSpec.streamFrames === undefined ? {} : { streamFrames: logsSpec.streamFrames }),
      render: (result, context) => logsSpec.render?.(result, input, context),
      formatError: ({ error }) => String(error),
      io,
    });
    return io;
  };

  const outputLines = (io: Awaited<ReturnType<typeof runLogsSpec>>): ReadonlyArray<string> =>
    [...io.stdoutLines(), ...io.stderrLines()].filter((line) => line.length > 0);

  const modes = [
    ["a collected read", {}],
    ["a follow", { follow: true }],
  ] as const;

  test.each(modes)("%s shows only the services a repeated --service names", async (_label, mode) => {
    // Given an app with three services.
    const harness = makeLogsLayer({ appPlan: threeServicePlan });

    // When two are named, out of plan order and one of them twice.
    const io = await runLogsSpec(harness, { ...mode, service: ["cache", "web", "cache"] });

    // Then each named service is read once, in plan order, and the third is left out.
    expect(harness.logCalls.map((call) => String(call.target.service))).toEqual(["web", "cache"]);
    expect([...outputLines(io)].sort()).toEqual([
      "cache stderr: cache warn",
      "cache stdout: cache line 1",
      "web stderr: web warn",
      "web stdout: web line 1",
    ]);
  });

  test("names the first unknown service among several and reads none of them", async () => {
    const harness = makeLogsLayer({ appPlan: threeServicePlan });
    const exit = await Effect.runPromiseExit(
      logsApp({ services: ["web", "nope", "also-missing"].map((name) => ServiceName.make(name)) }).pipe(
        Effect.provide(harness.layer),
      ),
    );

    expect(harness.logCalls).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    expect(Cause.findErrorOption(exit.cause)).toMatchObject({
      value: {
        _tag: "ToolingExecError",
        message: "logs: service nope is not in the app plan (available: cache, database, web).",
      },
    });
  });

  test("rejects an empty service name instead of reading every service", async () => {
    const harness = makeLogsLayer();
    const exit = await Effect.runPromiseExit(
      logsApp({ services: [ServiceName.make("")] }).pipe(Effect.provide(harness.layer)),
    );

    expect(harness.logCalls).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
  });

  const listeningAt = "2026-05-15T09:30:00.123Z";
  const stampedLogs = (target: LogTarget): Stream.Stream<LogChunk, never> =>
    Stream.fromIterable([
      {
        service: target.service,
        stream: "stdout" as const,
        line: "listening",
        timestamp: new Date(listeningAt),
      },
      { service: target.service, stream: "stdout" as const, line: "no clock" },
    ]);

  test.each(modes)("%s shows each line's timestamp only with --timestamps", async (_label, mode) => {
    // Given a service whose first line carries a timestamp and whose second does not.
    const flags = { ...mode, service: ["web"] };

    // When the logs are read with and without --timestamps.
    const stamped = await runLogsSpec(makeLogsLayer({ logs: stampedLogs }), { ...flags, timestamps: true });
    const plain = await runLogsSpec(makeLogsLayer({ logs: stampedLogs }), flags);

    // Then the timestamp sits between the label and the line, and a line without one is unchanged.
    expect(outputLines(stamped)).toEqual([`web stdout: ${listeningAt} listening`, "web stdout: no clock"]);
    expect(outputLines(plain)).toEqual(["web stdout: listening", "web stdout: no clock"]);
  });

  test.each([
    ["a collected JSON read", {}, "json"],
    ["a JSON follow", { follow: true }, "json"],
    ["a collected YAML read", {}, "yaml"],
  ] as const)("%s is unchanged by --timestamps", async (_label, mode, format) => {
    const flags = { ...mode, service: ["web"] };

    const stamped = await runLogsSpec(
      makeLogsLayer({ logs: stampedLogs }),
      { ...flags, timestamps: true },
      format,
    );
    const plain = await runLogsSpec(makeLogsLayer({ logs: stampedLogs }), flags, format);

    expect(stamped.stdout()).toContain("listening");
    expect(stamped.stdout()).toBe(plain.stdout());
  });

  test.each(modes)(
    "%s gives a masked multi-line secret its first line's timestamp and leaves later lines theirs",
    async (_label, mode) => {
      // Given a quoted password written across three lines, each a second apart, then one more line.
      const lines = ['password="first', "canary-spanning-log-secret", 'last"', "after"];
      const at = (second: number) => `2026-05-15T09:30:0${second}.000Z`;
      const harness = makeLogsLayer({
        logs: (target) =>
          Stream.fromIterable(
            lines.map((line, index) => ({
              service: target.service,
              stream: "stdout" as const,
              line,
              timestamp: new Date(at(index)),
            })),
          ),
      });

      // When the logs are read with timestamps.
      const io = await runLogsSpec(harness, { ...mode, service: ["web"], timestamps: true });

      // Then the masked value stands in for its three lines at the first one's time.
      expect(outputLines(io)).toEqual([
        `web stdout: ${at(0)} password=[redacted]`,
        `web stdout: ${at(3)} after`,
      ]);
    },
  );

  test.each([
    ...modes.map(([label, mode]) => [label, mode, "text"] as const),
    ["a collected JSON read", {}, "json"] as const,
  ])(
    "%s preserves timestamps after registered multiline values merge records",
    async (_label, mode, format) => {
      const lines = ["alpha123", "beta123 gamma123", "not-delta", "after"];
      const at = (second: number) => `2026-05-15T09:30:0${second}.000Z`;
      const harness = makeLogsLayer({
        providerValues: ["alpha123\nbeta123", "gamma123\ndelta123"],
        logs: (target) =>
          Stream.fromIterable(
            lines.map((line, index) => ({
              service: target.service,
              stream: "stdout" as const,
              line,
              timestamp: new Date(at(index)),
            })),
          ),
      });
      const io = await runLogsSpec(harness, { ...mode, service: ["web"], timestamps: true }, format);
      if (format === "json") {
        const terminal = Schema.decodeUnknownSync(StreamFrame)(JSON.parse(io.stdoutLines().at(-1) ?? "null"));
        if (terminal._tag !== "result") throw new Error("expected terminal result frame");
        const result = Schema.decodeUnknownSync(LogsAppResult)(terminal.envelope.result);
        expect(result.lines).toEqual([
          { service: "web", stream: "stdout", line: "[redacted] gamma123", timestamp: Date.parse(at(0)) },
          { service: "web", stream: "stdout", line: "not-delta", timestamp: Date.parse(at(2)) },
          { service: "web", stream: "stdout", line: "after", timestamp: Date.parse(at(3)) },
        ]);
        return;
      }
      expect(outputLines(io)).toEqual([
        `web stdout: ${at(0)} [redacted] gamma123`,
        `web stdout: ${at(2)} not-delta`,
        `web stdout: ${at(3)} after`,
      ]);
    },
  );

  test.each([
    ["global", globalLogsSpec],
    ["scratch", appsScratchLogsSpec],
  ] as const)("%s logs render an empty result as no log lines", (_label, spec) => {
    expect(spec.render?.({ app: "demo", lines: [] }, { flags: {} })).toBe("demo (no log lines)");
  });

  test.each([
    ["global", globalLogsSpec],
    ["scratch", appsScratchLogsSpec],
  ] as const)("%s logs render timestamps only with --timestamps", (_label, spec) => {
    const result = {
      app: "demo",
      lines: [
        { service: "web", stream: "stdout" as const, line: "listening", timestamp: Date.parse(listeningAt) },
      ],
    };

    expect(spec.render?.(result, { flags: { timestamps: true } })).toBe(
      `web stdout: ${listeningAt} listening`,
    );
    expect(spec.render?.(result, { flags: {} })).toBe("web stdout: listening");
  });
});

import { currentTestPlan, literalLandofile } from "../_support/value-contracts.ts";
