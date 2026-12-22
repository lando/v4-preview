import { describe, expect, test } from "bun:test";
import type { LogsAppOptions } from "@lando/sdk/app";
import { CapabilityError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LogSource,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  EventService,
  type LandoEvent,
  type LogOptions,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Result, Schema, Stream } from "effect";
import { followLogsForPlan, logsAppForTarget, logsForPlan } from "../../src/operations/logs.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";

const providerId = ProviderId.make("filesless");
const source = (input: typeof LogSource.Encoded): LogSource => Schema.decodeUnknownSync(LogSource)(input);
const file = (id: string, strategy: "follow" | "redirect" = "follow", required = false) =>
  source({ id, path: `/var/log/${id}.log`, stream: "stdout", strategy, required });
const alias = (id: string) => source({ id, stream: "stdout", strategy: "console" });

const service = (id: string, logSources: ReadonlyArray<LogSource>): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(id),
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22-alpine" },
    command: [],
    logSources,
  });

const planOf = (sources: Readonly<Record<string, ReadonlyArray<LogSource>>>, id = "files-app"): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make(id),
    name: id,
    slug: id,
    root: AbsolutePath.make(`/${id}`),
    provider: providerId,
    services: Object.fromEntries(Object.entries(sources).map(([name, list]) => [name, service(name, list)])),
    primaryService: undefined,
  });

const modes = {
  snapshot: (plan: AppPlan, options: LogsAppOptions) => logsForPlan(plan, options),
  follow: (plan: AppPlan, options: LogsAppOptions) => followLogsForPlan(plan, options),
  "library handle": (plan: AppPlan, options: LogsAppOptions) =>
    Stream.runDrain(
      logsAppForTarget(options, {
        plan,
        root: plan.root,
        app: { kind: "user", id: plan.id, root: plan.root },
      }),
    ),
} as const;
type Mode = keyof typeof modes;
const everyMode = ["snapshot", "follow", "library handle"] as const satisfies ReadonlyArray<Mode>;

const read = async (
  plan: AppPlan,
  options: LogsAppOptions = {},
  input: { readonly mode?: Mode; readonly serviceLogSources?: boolean } = {},
) => {
  const calls: Array<readonly [string, ReadonlyArray<string>]> = [];
  const events: LandoEvent[] = [];
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: String(providerId),
    capabilities: {
      ...TestRuntimeProvider.capabilities,
      serviceLogSources: input.serviceLogSources ?? false,
    },
    logs: (target, logOptions: LogOptions) => {
      calls.push([String(target.service), (logOptions.sources ?? []).map(({ id }) => String(id))]);
      return Stream.empty;
    },
  };
  const layer = Layer.merge(
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
      }),
    ),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) => Effect.sync(() => void events.push(event)),
        subscribe: () => Stream.empty,
        subscribeQueue: Effect.die("not used"),
        subscribeWithHistory: () => Effect.die("not used"),
        waitFor: () => Effect.never,
        waitForAny: () => Effect.never,
        query: () => Effect.succeed([]),
      }),
    ),
  );
  const outcome = await Effect.runPromise(
    Effect.result(modes[input.mode ?? "snapshot"](plan, options)).pipe(Effect.provide(layer)),
  );
  return { outcome, calls, warnings: events.filter((event) => event._tag === "message.warn") };
};

const capabilityFailure = (outcome: Awaited<ReturnType<typeof read>>["outcome"]): CapabilityError => {
  if (!Result.isFailure(outcome) || !(outcome.failure instanceof CapabilityError))
    throw new Error("expected a CapabilityError");
  return outcome.failure;
};

describe("log sources a provider without file-log support cannot read", () => {
  test.each(everyMode)("%s skips optional file sources and names them all in one warning", async (mode) => {
    const plan = planOf({
      web: [file("app"), file("redirected", "redirect")],
      database: [file("slow"), file("general")],
    });

    const { outcome, calls, warnings } = await read(plan, {}, { mode });

    expect(Result.isSuccess(outcome)).toBe(true);
    expect(calls).toEqual([
      ["web", ["redirected"]],
      ["database", []],
    ]);
    expect(warnings).toMatchObject([
      {
        code: "LANDO_LOG_SOURCES_SKIPPED",
        body: expect.stringMatching(
          /filesless.*web app \(\/var\/log\/app\.log\).*database slow \(\/var\/log\/slow\.log\).*database general \(\/var\/log\/general\.log\)/u,
        ),
        remediation: expect.stringContaining("--source console"),
        context: { provider: "filesless", sources: "web:app,database:slow,database:general" },
      },
    ]);
  });

  test.each(everyMode)("%s fails on a required file source before it reads any service", async (mode) => {
    const plan = planOf({ web: [file("app")], database: [file("audit", "follow", true)] });

    const { outcome, calls, warnings } = await read(plan, {}, { mode });

    const error = capabilityFailure(outcome);
    expect(error).toMatchObject({
      service: "database",
      capability: "serviceLogSources",
      providerId: "filesless",
    });
    expect(error.message).toMatch(/database.*audit.*filesless/u);
    expect(error.remediation).toContain("lando logs -s database --source console");
    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("an optional file source named with --source fails instead of being skipped", async () => {
    const { outcome, calls, warnings } = await read(planOf({ web: [file("app")] }), { source: "app" });

    expect(capabilityFailure(outcome).message).toMatch(/web.*app.*filesless/u);
    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("--source reads the services that can serve the id and reports the one that cannot", async () => {
    const plan = planOf({ web: [alias("error"), file("app")], worker: [file("error")] });

    const { outcome, calls, warnings } = await read(plan, { source: "error" });

    expect(Result.isSuccess(outcome)).toBe(true);
    expect(calls).toEqual([["web", ["error"]]]);
    expect(warnings).toMatchObject([{ context: { sources: "worker:error" } }]);
  });

  test.each([
    ["--source console", { source: "console" }, false],
    ["a redirected source", { source: "redirected" }, false],
    ["a service without file sources", { services: [ServiceName.make("cache")] }, false],
    ["a provider that reads log files", {}, true],
  ] as const)("%s reads without a warning or a failure", async (_label, options, serviceLogSources) => {
    const plan = planOf({
      web: [file("app"), file("audit", "follow", true), file("redirected", "redirect")],
      cache: [],
    });

    const { outcome, calls, warnings } = await read(plan, options, { serviceLogSources });

    expect(Result.isSuccess(outcome)).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(warnings).toEqual([]);
  });

  test.each([
    ["global", planOf({ web: [file("audit", "follow", true)] }, "global")],
    [
      "scratch",
      makeAppPlanFixture({
        ...planOf({ web: [file("audit", "follow", true)] }),
        extensions: { [SCRATCH_EXTENSION_KEY]: {} },
        primaryService: undefined,
      }),
    ],
  ] as const)("a %s app's advice never names a flag its logs command lacks", async (_kind, plan) => {
    const { outcome } = await read(plan);

    expect(capabilityFailure(outcome).remediation).not.toContain("--source");
  });
});
