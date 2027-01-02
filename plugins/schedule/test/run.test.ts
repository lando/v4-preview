import { describe, expect, onTestFinished, spyOn, test } from "bun:test";
import {
  AppPlacementError,
  type AppliedStateVersionError,
  PlanReplanRequiredError,
  appliedStateVersionError,
} from "@lando/sdk/errors";
import { AbsolutePath, type EngineIdentity, LoadScopedLandofile, ServiceName } from "@lando/sdk/schema";
import {
  EventService,
  type ExecChunk,
  type ExecTarget,
  type LandoEvent,
  type CommandSpec as ProviderCommandSpec,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StreamFrameSink,
  type StreamFrameSinkFrame,
  UserAppResolver,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";

import { spec } from "../src/commands/run.ts";
import { ScheduleJobAmbiguousError, ScheduleJobNotFoundError } from "../src/errors.ts";
import { runScheduleJob } from "../src/run-job.ts";
import { scheduleStatePath } from "../src/scheduler-argv.ts";
import {
  APPLIED_APP_ROOT,
  type AppliedJob,
  type PlannedService,
  engineIdentity as identity,
  scheduleAppPlan,
  storageIdentity,
} from "./applied-plan-fixture.ts";

const appRoot = AbsolutePath.make("/tmp/schedule-run");

const landofile = LoadScopedLandofile.make({
  stage: "load-scoped",
  pendingSites: [],
  context: { appRoot, env: {} },
  document: {
    name: "demo",
    services: {
      [ServiceName.make("web")]: {
        type: "compose",
        schedule: [
          { name: "ok", every: "@yearly", run: "echo ok" },
          { name: "argv", every: "@yearly", run: ["echo", "ok"] },
          { name: "fail", every: "@yearly", run: "exit 3", user: "1002" },
          { name: "dup", every: "@yearly", run: "true" },
        ],
      },
      [ServiceName.make("db")]: {
        type: "compose",
        schedule: [{ name: "dup", every: "@yearly", run: "true" }],
      },
    },
  },
});

// A manual run asks the sidecar's scheduler, at the state directory it was started with, to admit the job.
const manualRun = (job: string, sidecar = "web-schedule") => [
  "/run/lando/helper/engines/lando-scheduler",
  "schedule-run",
  "--state",
  scheduleStatePath(APPLIED_APP_ROOT, sidecar, "default"),
  "--job",
  job,
  "--",
];

/** The Landofile with the web service's `ok` job replaced, as an edit made after the last restart. */
const withWebJob = (job: AppliedJob) =>
  LoadScopedLandofile.make({
    ...landofile,
    document: {
      ...landofile.document,
      services: {
        ...landofile.document.services,
        [ServiceName.make("web")]: {
          type: "compose",
          schedule: [job, ...webJobs.filter((entry) => entry.name !== "ok" && entry.name !== job.name)],
        },
      },
    },
  });

const webJobs: ReadonlyArray<AppliedJob> = [
  { name: "ok", every: "@yearly", run: "echo ok" },
  { name: "argv", every: "@yearly", run: ["echo", "ok"] },
  { name: "dup", every: "@yearly", run: "true" },
];

const makePlan = (
  services: ReadonlyArray<PlannedService> = [
    { name: "web" },
    { name: "web-schedule", clonedFrom: "web", jobs: webJobs },
    {
      name: "web-schedule-1002",
      clonedFrom: "web",
      jobs: [{ name: "fail", every: "@yearly", run: "exit 3" }],
    },
  ],
  recordedRoot?: AbsolutePath,
  recordedEngine?: EngineIdentity,
) =>
  scheduleAppPlan({
    root: appRoot,
    services,
    ...(recordedRoot === undefined ? {} : { recordedRoot }),
    ...(recordedEngine === undefined ? {} : { recordedEngine }),
  });

const makeRuntime = (
  options: {
    readonly document?: typeof landofile;
    readonly applied?: boolean;
    readonly planServices?: ReadonlyArray<PlannedService>;
    readonly protection?: AppliedStateVersionError;
    readonly recordedRoot?: AbsolutePath;
    readonly recordedEngine?: EngineIdentity;
    readonly engineIdentity?: EngineIdentity;
    readonly readEngineIdentity?: RuntimeProviderShape["readEngineIdentity"];
    readonly omitExit?: boolean;
    readonly ended?: { readonly state: "running" | "exited" };
  } = {},
) => {
  const execs: Array<{ readonly target: ExecTarget; readonly command: ProviderCommandSpec }> = [];
  const plan = makePlan(options.planServices, options.recordedRoot, options.recordedEngine);
  const order: string[] = [];
  const encoder = new TextEncoder();
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: String(plan.provider),
    ...(options.engineIdentity === undefined ? {} : { engineIdentity: options.engineIdentity }),
    ...(options.readEngineIdentity === undefined ? {} : { readEngineIdentity: options.readEngineIdentity }),
    execStream: (target, command) =>
      Stream.suspend(() => {
        execs.push({ target, command });
        const failed = command.command.includes("exit 3");
        const output: ReadonlyArray<ExecChunk> = [
          { kind: "stdout", chunk: encoder.encode("job-stdout\n") },
          ...(failed ? [{ kind: "stderr" as const, chunk: encoder.encode("job-stderr\n") }] : []),
        ];
        if (options.omitExit === true) return Stream.fromIterable(output);
        // The job exits only after its output was consumed, as a running process would.
        const exit = Stream.fromEffect(
          Effect.sync((): ExecChunk => {
            order.push("exit");
            if (options.ended === undefined) return { exitCode: failed ? 3 : 0 };
            return { exitCode: 137, containerEnded: options.ended };
          }),
        );
        return Stream.concat(Stream.fromIterable(output), exit);
      }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    appliedPlansFor: () => Effect.die("unused"),
    select: () => Effect.succeed(provider),
    resolveAppliedPlan: (_root, _app, lookup) =>
      lookup === "exact"
        ? Effect.succeed(options.applied === false ? undefined : plan)
        : Effect.die("schedule run must ask for the exact app"),
    readAppliedPlanStrict: () =>
      options.protection === undefined ? Effect.succeed(plan) : Effect.fail(options.protection),
  });
  const teardown = spyOn(registry, "resolveTeardownEvidence");
  onTestFinished(() => {
    try {
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      teardown.mockRestore();
    }
  });
  const published: LandoEvent[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(
      UserAppResolver,
      UserAppResolver.of({
        current: Effect.succeed(options.document ?? landofile),
        load: () => Effect.succeed(options.document ?? landofile),
      }),
    ),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.mock(EventService, { publish: (event) => Effect.sync(() => void published.push(event)) }),
  );
  return {
    execs,
    order,
    published,
    run: (name: string, service?: string) =>
      Effect.runPromise(
        runScheduleJob({ name, ...(service === undefined ? {} : { service }) }).pipe(Effect.provide(layer)),
      ),
    runFailure: (name: string) =>
      Effect.runPromise(runScheduleJob({ name }).pipe(Effect.provide(layer), Effect.flip)),
    runLive: (name: string) => {
      const frames: StreamFrameSinkFrame[] = [];
      const sink = StreamFrameSink.of({
        emit: (frame) =>
          Effect.sync(() => {
            frames.push(frame);
            order.push(`frame:${frame._tag}`);
          }),
      });
      return Effect.runPromise(
        runScheduleJob({ name }).pipe(Effect.provide(layer), Effect.provideService(StreamFrameSink, sink)),
      ).then((result) => ({ result, frames }));
    },
  };
};

describe("schedule:run", () => {
  test("refuses a newer receipt before executing a scheduled job", async () => {
    const protection = appliedStateVersionError({
      providerId: "test",
      operation: "applied-state.read",
      path: "/state/demo.json",
      storedVersion: 12,
      supportedVersion: 11,
      scope: "app",
      appId: "demo",
    });
    const runtime = makeRuntime({ protection });
    await expect(runtime.run("fail")).rejects.toMatchObject({ _tag: "AppliedStateVersionError" });
    expect(runtime.execs).toEqual([]);
  });
  test("refuses a job recorded on another engine before executing it", async () => {
    const runtime = makeRuntime({
      recordedEngine: identity("first"),
      engineIdentity: identity("second"),
    });

    const failure = await runtime.runFailure("ok");

    expect(failure).toBeInstanceOf(AppPlacementError);
    if (failure instanceof AppPlacementError) {
      expect(failure.message).toContain(identity("first").endpoint);
      expect(failure.message).toContain(identity("second").endpoint);
    }
    expect(runtime.execs).toEqual([]);
  });

  test("runs a job when the provider has no engine identity", async () => {
    const runtime = makeRuntime({ recordedEngine: identity("first") });

    const result = await runtime.run("ok");

    expect(result.exitCode).toBe(0);
    expect(runtime.execs).toHaveLength(1);
  });

  test("runs a job when the managed engine proves ownership on demand", async () => {
    const recordedEngine = storageIdentity("a");
    const runtime = makeRuntime({
      recordedEngine,
      readEngineIdentity: Effect.succeed(recordedEngine),
    });

    expect(await runtime.run("ok")).toMatchObject({ name: "ok", exitCode: 0 });
  });

  test("runs a job when the applied record names the canonical form of the app root", async () => {
    // Given: the Landofile reports the root as written while the record holds its canonical form,
    // as on Windows, where the drive letter and separators can differ.
    const runtime = makeRuntime({ recordedRoot: AbsolutePath.make("/canonical/schedule-run") });

    // When / Then: the exact lookup and the strict reread agree, so the job runs.
    const result = await runtime.run("ok");
    expect(result.exitCode).toBe(0);
    expect(runtime.execs).toHaveLength(1);
  });

  test("returns the completed result and classifies a nonzero exit through completion", async () => {
    const runtime = makeRuntime();
    const result = await runtime.run("fail");
    expect(result).toEqual({
      service: "web",
      name: "fail",
      exitCode: 3,
      stdout: "job-stdout\n",
      stderr: "job-stderr\n",
    });
    expect(spec.completion?.(result)).toEqual({ ok: false, exitCode: 3 });

    const success = await runtime.run("ok");
    expect(success.exitCode).toBe(0);
    expect(spec.completion?.(success)).toEqual({ ok: true, exitCode: 0 });
  });

  test("streams the job's output to a live sink as it runs and leaves it out of the result", async () => {
    // Given: a caller that streams the command's output.
    const runtime = makeRuntime();

    // When: the job runs.
    const { result, frames } = await runtime.runLive("fail");

    // Then: each chunk reached the sink before the job exited, and the result carries only the status.
    expect(runtime.order).toEqual(["frame:stdout", "frame:stderr", "exit"]);
    const text = (chunk: string | Uint8Array) =>
      typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    expect(frames.map((frame) => [frame._tag, text(frame.chunk)])).toEqual([
      ["stdout", "job-stdout\n"],
      ["stderr", "job-stderr\n"],
    ]);
    expect(result).toEqual({ service: "web", name: "fail", exitCode: 3 });
    expect(spec.streamingMode, "the spec must declare live output so the CLI provides the sink").toBe("live");
  });

  test("preserves live output but fails without an observed job exit", async () => {
    const runtime = makeRuntime({ omitExit: true });
    await expect(runtime.runLive("ok")).rejects.toMatchObject({
      _tag: "ServiceExecError",
      service: "web-schedule",
    });
    expect(runtime.order).toEqual(["frame:stdout"]);
    expect(runtime.execs).toHaveLength(1);
  });

  test("omits containerEnded and publishes LANDO_EXEC_CONTAINER_ENDED when the sidecar container ends", async () => {
    const runtime = makeRuntime({ ended: { state: "running" } });

    const result = await runtime.run("ok");

    expect(result).toEqual({
      service: "web",
      name: "ok",
      exitCode: 137,
      stdout: "job-stdout\n",
      stderr: "",
    });
    expect(result).not.toHaveProperty("containerEnded");
    expect(runtime.published).toMatchObject([
      {
        _tag: "message.warn",
        code: "LANDO_EXEC_CONTAINER_ENDED",
        body: expect.stringMatching(/restarted/u),
        context: { service: "web-schedule", state: "running" },
        remediation: expect.stringContaining("`lando logs -s web-schedule`"),
      },
    ]);
  });

  test("executes through the scheduler's client in the sidecar that runs the job, without a user or cwd override", async () => {
    const runtime = makeRuntime();
    await runtime.run("ok");
    const inherit = runtime.execs[0];
    expect(String(inherit?.target.service), "an inherit job must run in the unsuffixed sidecar").toBe(
      "web-schedule",
    );
    expect(
      inherit === undefined || "user" in inherit.target,
      "the sidecar already runs as the job user",
    ).toBe(false);
    expect(inherit?.command.command, "a manual run waits on and records through the scheduler").toEqual([
      ...manualRun("ok"),
      "sh",
      "-c",
      "echo ok",
    ]);
    expect(inherit?.command.raw, "a job is a user payload, so its exec stays supervised").toBeUndefined();
    expect(
      inherit === undefined || "cwd" in inherit.command,
      "the sidecar default cwd is the timer cwd",
    ).toBe(false);

    await runtime.run("argv");
    expect(runtime.execs[1]?.command.command, "a list job must run as argv").toEqual([
      ...manualRun("argv"),
      "echo",
      "ok",
    ]);

    await runtime.run("fail");
    expect(String(runtime.execs[2]?.target.service), "a user group must use its suffix name").toBe(
      "web-schedule-1002",
    );
    expect(runtime.execs[2]?.command.command).toEqual([
      ...manualRun("fail", "web-schedule-1002"),
      "sh",
      "-c",
      "exit 3",
    ]);
  });

  test("runs the Landofile's current command when only the job's run text changed", async () => {
    const runtime = makeRuntime({
      document: withWebJob({ name: "ok", every: "@hourly", run: "echo edited" }),
    });
    await runtime.run("ok");
    expect(runtime.execs[0]?.command.command.slice(-3)).toEqual(["sh", "-c", "echo edited"]);
  });

  test("refuses a job whose overlap changed since the schedule was applied", async () => {
    const runtime = makeRuntime({
      document: withWebJob({ name: "ok", every: "@yearly", run: "echo ok", overlap: "allow" }),
    });
    const error = await runtime.runFailure("ok");
    expect(error).toBeInstanceOf(PlanReplanRequiredError);
    expect(error).toMatchObject({
      operation: "schedule run",
      remediation: expect.stringContaining("lando restart"),
    });
    if (error instanceof PlanReplanRequiredError) expect(error.message).toContain("overlap: allow");
    expect(runtime.execs, "a changed policy must not reach the provider").toEqual([]);
  });

  test("refuses a job the running sidecar does not schedule", async () => {
    const runtime = makeRuntime({ document: withWebJob({ name: "added", every: "@yearly", run: "true" }) });
    const error = await runtime.runFailure("added");
    expect(error).toBeInstanceOf(PlanReplanRequiredError);
    if (error instanceof PlanReplanRequiredError) expect(error.message).toContain("web.added");
    expect(runtime.execs).toEqual([]);
  });

  test("refuses a sidecar whose scheduler an earlier Lando started", async () => {
    const runtime = makeRuntime({
      planServices: [
        { name: "web" },
        {
          name: "web-schedule",
          clonedFrom: "web",
          entrypoint: ["/usr/local/bin/supercronic", "/usr/local/etc/supercronic/crontab"],
        },
      ],
    });
    const error = await runtime.runFailure("ok");
    expect(error).toBeInstanceOf(PlanReplanRequiredError);
    expect(error).toMatchObject({ remediation: expect.stringContaining("lando restart") });
    expect(runtime.execs).toEqual([]);
  });

  test("refuses a same-named clone another feature created", async () => {
    const runtime = makeRuntime({
      planServices: [
        { name: "web" },
        { name: "web-schedule", clonedFrom: "web", jobs: webJobs, feature: "other" },
      ],
    });
    await expect(runtime.runFailure("ok")).resolves.toBeInstanceOf(PlanReplanRequiredError);
    expect(runtime.execs).toEqual([]);
  });

  test("fails when the applied plan predates the job's sidecar", async () => {
    const runtime = makeRuntime({ planServices: [{ name: "web" }] });
    const error = await runtime.run("ok").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlanReplanRequiredError);
    if (!(error instanceof PlanReplanRequiredError)) return;
    expect(error.message, "the message must name the job and its missing sidecar").toContain("web.ok");
    expect(error.message).toContain("web-schedule");
    expect(error).toMatchObject({ app: "demo", providerId: "lando", operation: "schedule run" });
    expect(runtime.execs, "a missing sidecar must not reach the provider").toEqual([]);
  });

  test("fails when the same-named applied service was not cloned from the job's service", async () => {
    const runtime = makeRuntime({ planServices: [{ name: "web" }, { name: "web-schedule" }] });
    const error = await runtime.run("ok").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlanReplanRequiredError);
    if (!(error instanceof PlanReplanRequiredError)) return;
    expect(error.message).toContain("web.ok");
    expect(error.message).toContain("web-schedule");
    expect(error).toMatchObject({ app: "demo", providerId: "lando", operation: "schedule run" });
    expect(runtime.execs, "an unprovenanced service must not reach the provider").toEqual([]);
  });

  test("fails when the sidecar was cloned from a different service", async () => {
    const runtime = makeRuntime({
      planServices: [{ name: "web" }, { name: "web-schedule", clonedFrom: "db" }],
    });
    const error = await runtime.run("ok").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlanReplanRequiredError);
    expect(error).toMatchObject({ app: "demo", providerId: "lando", operation: "schedule run" });
    expect(runtime.execs, "a foreign clone must not reach the provider").toEqual([]);
  });

  test("fails with the not-found and ambiguous errors before touching the provider", async () => {
    const runtime = makeRuntime();
    await expect(runtime.run("missing")).rejects.toBeInstanceOf(ScheduleJobNotFoundError);
    await expect(runtime.run("dup")).rejects.toBeInstanceOf(ScheduleJobAmbiguousError);
    const scoped = await runtime.run("dup", "web");
    expect(scoped.service).toBe("web");
    expect(runtime.execs).toHaveLength(1);
    expect(String(runtime.execs[0]?.target.service)).toBe("web-schedule");
  });
});
