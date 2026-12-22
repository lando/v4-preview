import { describe, expect, test } from "bun:test";
import { LandofileParseError, ToolingExecError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan, type LogSource, LogSourceId, ServiceName } from "@lando/sdk/schema";
import { LandofileService, type LogOptions, type LogTarget } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Cause, Deferred, Effect, Fiber, Layer, Option, Stream } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import {
  type LogsAppOptions,
  followLogsApp,
  followLogsForPlan,
  logsApp,
  logsAppForTarget,
  logsForPlan,
} from "../../src/operations/logs.ts";
import { startApp } from "../../src/operations/start.ts";
import { applied, container, desired, leftoverHarness, serviceNamed, strangers } from "./leftover-support.ts";

type Read = {
  readonly target: Pick<LogTarget, "service" | "containerId">;
  readonly options: LogOptions;
};
type HarnessOptions = Parameters<typeof leftoverHarness>[1];

const names = (...services: string[]) => services.map((name) => ServiceName.make(name));
const handle = (plan: AppPlan) => ({
  plan,
  root: plan.root,
  app: { kind: "user" as const, id: plan.id, root: plan.root },
});

// Every way a user app's logs are read. A follow without a live sink returns the lines it drained.
const readers = {
  "the CLI": (options: LogsAppOptions) => withResolvedCwd(applied.root, logsApp(options)),
  "the CLI with --follow": (options: LogsAppOptions) => withResolvedCwd(applied.root, followLogsApp(options)),
  "a handle holding the desired plan": (options: LogsAppOptions) =>
    logsAppForTarget(options, handle(desired)),
  "a handle holding the applied plan": (options: LogsAppOptions) =>
    logsAppForTarget(options, handle(applied)),
  "a recorded plan": (options: LogsAppOptions) => logsForPlan(applied, options),
  "a recorded plan with --follow": (options: LogsAppOptions) => followLogsForPlan(applied, options),
};
const callers = Object.entries(readers).map(([caller, read]) => ({ caller, read }));

const readLogs = async (
  options: LogsAppOptions,
  read: (typeof readers)[keyof typeof readers] = readers["the CLI"],
  observed = [container("web", { status: "running" }), container("worker"), ...strangers],
  harnessOptions: HarnessOptions = {},
  override: Layer.Layer<LandofileService> | undefined = undefined,
) => {
  const reads: Read[] = [];
  const harness = leftoverHarness(observed, {
    logs: ({ service, containerId }, options) => {
      reads.push({ target: { service, ...(containerId === undefined ? {} : { containerId }) }, options });
      return Stream.make({ service, stream: "stdout" as const, line: `${service} line` });
    },
    ...harnessOptions,
  });
  const layer = override === undefined ? harness.layer : Layer.merge(harness.layer, override);
  const exit = await Effect.runPromiseExit(read(options).pipe(Effect.provide(layer)));
  return {
    exit,
    reads,
    listed: harness.listed,
    applies: harness.applies,
    lines: exit._tag === "Success" ? exit.value.lines?.map(({ service, line }) => `${service}: ${line}`) : [],
    error: exit._tag === "Failure" ? Option.getOrThrow(Cause.findErrorOption(exit.cause)) : undefined,
  };
};

describe("logs after a start that failed partway", () => {
  test.each(callers)("reads recorded services, then leftovers, for $caller", async ({ read }) => {
    const { exit, lines, reads, listed, applies } = await readLogs({}, read);

    expect(exit._tag).toBe("Success");
    expect(lines).toEqual(["web: web line", "worker: worker line"]);
    expect(reads.map(({ target }) => target)).toEqual([
      { service: ServiceName.make("web") },
      { service: ServiceName.make("worker"), containerId: "cid-worker" },
    ]);
    expect(listed).toHaveLength(1);
    expect(applies).toEqual([]);
  });

  test.each(callers)("reads a named leftover by its container for $caller", async ({ read }) => {
    const { lines, reads } = await readLogs({ services: names("worker"), tail: 20 }, read);

    expect(lines).toEqual(["worker: worker line"]);
    expect(reads).toMatchObject([{ target: { containerId: "cid-worker" }, options: { tail: 20 } }]);
  });

  test("does not list containers when every named service is recorded", async () => {
    const { lines, listed } = await readLogs({ services: names("web") });

    expect(lines).toEqual(["web: web line"]);
    expect(listed).toEqual([]);
  });

  test("reads leftovers when the Landofile no longer loads", async () => {
    const broken = Effect.fail(
      new LandofileParseError({
        message: "broken",
        filePath: `${applied.root}/.lando.yml`,
        line: 1,
        column: 1,
        layer: "canonical",
        remediation: "Fix it.",
      }),
    );
    const { lines } = await readLogs(
      { services: names("web", "worker") },
      readers["the CLI"],
      undefined,
      {},
      Layer.succeed(LandofileService, {
        discover: broken,
        discoverAt: () => broken,
      } as unknown as LandofileService["Service"]),
    );

    expect(lines).toEqual(["web: web line", "worker: worker line"]);
  });

  test("reads what each of two failed starts left, whatever the Landofile says now", async () => {
    const { lines } = await readLogs({}, undefined, [
      container("web", { status: "running" }),
      container("worker"),
      container("cron", { status: "running" }),
    ]);

    expect(lines).toEqual(["web: web line", "cron: cron line", "worker: worker line"]);
  });

  test("reads a generated job while the start that created it is still running", async () => {
    // The start is held inside the provider's apply, with the job's container already created.
    const program = Effect.gen(function* () {
      const applying = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = leftoverHarness(
        [container("web", { status: "running" }), container("python-env", { status: "running" })],
        {
          onApply: () => Deferred.succeed(applying, undefined).pipe(Effect.andThen(Deferred.await(release))),
          logs: ({ service }) => Stream.make({ service, stream: "stdout", line: "installing" }),
        },
      );
      const start = yield* Effect.forkChild(
        startApp({}, handle(desired)).pipe(Effect.provide(harness.layer), Effect.exit),
      );
      yield* Deferred.await(applying);
      const logs = yield* readers["the CLI"]({ services: names("python-env") }).pipe(
        Effect.provide(harness.layer),
      );
      const running = start.pollUnsafe() === undefined;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(start);
      return { logs, running };
    });
    const { logs, running } = await Effect.runPromise(Effect.scoped(program));

    expect(running).toBe(true);
    expect(logs.lines).toEqual([{ service: "python-env", stream: "stdout", line: "installing" }]);
  });

  test.each(["nope", ...strangers.map(({ service }) => String(service))])(
    "refuses %s, which has no container of this app, before reading anything",
    async (name) => {
      const { error, reads } = await readLogs({ services: names("web", "worker", name) });

      expect(reads).toEqual([]);
      expect(error).toBeInstanceOf(ToolingExecError);
      expect(error).toMatchObject({
        message: `logs: no logs to read for service ${name} (available: web, worker).`,
        remediation: `Choose one of: web, worker. If you just added ${name} to the Landofile, run \`lando start\` first.`,
      });
    },
  );

  test("keeps the desired plan for an app with no record", async () => {
    const { lines, reads } = await readLogs({}, readers["the CLI"], [container("worker")], {
      record: null,
    });

    expect(lines).toEqual(["web: web line", "worker: worker line"]);
    expect(reads.every(({ target }) => target.containerId === undefined)).toBe(true);
  });
});

describe("log sources of a leftover", () => {
  const access: LogSource = {
    id: LogSourceId.make("access"),
    strategy: "redirect",
    path: AbsolutePath.make("/var/log/access.log"),
    stream: "stdout",
    required: false,
    timestamps: false,
  };
  const recorded = makeAppPlanFixture({
    ...applied,
    services: { [ServiceName.make("web")]: serviceNamed("web", { logSources: [access] }) },
  });
  const options = { record: recorded };

  test("offers its console", async () => {
    const { lines, reads } = await readLogs(
      { services: names("worker"), source: "console" },
      undefined,
      undefined,
      options,
    );

    expect(lines).toEqual(["worker: worker line"]);
    expect(reads[0]?.options.sources).toEqual([]);
  });

  test("refuses any other source when only leftovers are named", async () => {
    const { error, reads } = await readLogs(
      { services: names("worker"), source: "access" },
      undefined,
      undefined,
      options,
    );

    expect(reads).toEqual([]);
    expect(error).toMatchObject({
      message: 'logs: log source "access" is not available for worker, which has only console output.',
    });
  });

  test("is left out when another named service has the requested source", async () => {
    const { lines, listed } = await readLogs({ source: "access" }, undefined, undefined, options);

    expect(lines).toEqual(["web: web line"]);
    expect(listed).toEqual([]);
  });
});
