import { describe, expect, test } from "bun:test";
import { ProviderUnavailableError, ServiceCopyError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  LoadScopedLandofile,
  type MountPlan,
  PortablePath,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  type ExecTarget,
  Renderer,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
  UserAppResolver,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { formatPlainUiDocument } from "@lando/sdk/ui";
import { Deferred, Duration, Effect, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";

import { buildScheduleListDocument, spec } from "../src/commands/list.ts";
import { scheduleStatePath } from "../src/scheduler-argv.ts";
import type { ScheduleListResult } from "../src/schemas.ts";
import {
  APPLIED_APP_ROOT,
  type AppliedJob,
  scheduleAppPlan,
  storageIdentity,
} from "./applied-plan-fixture.ts";

const appRoot = AbsolutePath.make("/tmp/schedule-list");
const appliedJobs: ReadonlyArray<AppliedJob> = [
  { name: "sync", every: "@hourly", run: "true" },
  { name: "report", every: "@daily", run: "true" },
];
const recordPath = `${scheduleStatePath(APPLIED_APP_ROOT, "web-schedule", "default")}/status.json`;
const PLAN_SECRET = "hunter2-plan-value";
const SCHEDULER_NEXT_RUN = "2030-01-01T00:00:00Z";
/** The scheduler's due time as the list spells every `nextRun`. */
const LISTED_NEXT_RUN = "2030-01-01T00:00:00.000Z";

const landofile = (jobs: ReadonlyArray<AppliedJob>) =>
  LoadScopedLandofile.make({
    stage: "load-scoped",
    pendingSites: [],
    context: { appRoot, env: {} },
    document: { name: "demo", services: { [ServiceName.make("web")]: { type: "compose", schedule: jobs } } },
  });

const output = (stderr: string, stderrTruncated = false) => ({
  stdout: "",
  stderr,
  stdoutTruncated: false,
  stderrTruncated,
});

/** What the scheduler wrote to its record in this sidecar. */
const recordText = (stderr = "boom\n", stderrTruncated = false) =>
  JSON.stringify({
    version: 1,
    jobs: {
      sync: {
        nextRun: SCHEDULER_NEXT_RUN,
        running: [{ runId: "r2", trigger: "manual", startedAt: "2026-11-03T12:05:00Z" }],
        lastResult: {
          runId: "r1",
          trigger: "timer",
          startedAt: "2026-11-03T12:00:00Z",
          finishedAt: "2026-11-03T12:00:02Z",
          outcome: "failed",
          exitCode: 3,
          output: output(stderr, stderrTruncated),
        },
        skipped: { count: 2, lastAt: "2026-11-03T12:01:00Z" },
      },
    },
  });

interface Fixture {
  readonly jobs?: ReadonlyArray<AppliedJob>;
  readonly applied?: boolean;
  readonly run?: "running" | "exited" | "created";
  readonly inspectFails?: boolean;
  readonly selectFails?: boolean;
  readonly replacedEngine?: boolean;
  readonly idleEngine?: boolean;
  /** The record the sidecar holds; absent as in a sidecar whose scheduler never started. */
  readonly record?: string;
  readonly copy?: "missing" | "stalls" | "replaced" | "removed";
  readonly inspectStalls?: boolean;
  readonly sidecarMounts?: ReadonlyArray<MountPlan>;
}

const unavailableRuntime = (operation: string, details?: { readonly status: number }) =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation,
    message: "The runtime is not running.",
    remediation: "Run `lando start`.",
    ...(details === undefined ? {} : { details }),
  });

const list = async (fixture: Fixture = {}) => {
  const calls: string[] = [];
  const stalled = Deferred.makeUnsafe<void>();
  const stall = Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never));
  const copies: Array<{ readonly target: ExecTarget; readonly path: string }> = [];
  const plan = scheduleAppPlan({
    root: appRoot,
    ...(fixture.replacedEngine === true || fixture.idleEngine === true
      ? { recordedEngine: storageIdentity("a") }
      : {}),
    services: [
      { name: "web", environment: { DB_PASSWORD: PLAN_SECRET } },
      {
        name: "web-schedule",
        clonedFrom: "web",
        jobs: appliedJobs,
        ...(fixture.sidecarMounts === undefined ? {} : { mounts: fixture.sidecarMounts }),
      },
    ],
  });
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: "lando",
    ...(fixture.replacedEngine === true
      ? {
          engineIdentity: storageIdentity("a"),
          readEngineIdentity: Effect.succeed(storageIdentity("b")),
        }
      : {}),
    ...(fixture.idleEngine === true
      ? {
          getStatus: Effect.succeed({ state: "idle" as const }),
          ensureReady: Effect.die("schedule:list must never start the runtime"),
          readEngineIdentity: Effect.succeed(undefined),
        }
      : {}),
    inspect: (target) => {
      calls.push(`inspect:${target.service}`);
      if (fixture.inspectStalls === true) return stall;
      if (fixture.inspectFails === true) return Effect.fail(unavailableRuntime("inspect"));
      const base = {
        app: plan.id,
        service: target.service,
        providerId: ProviderId.make("lando"),
        containerId: "c1",
        publications: { status: "unknown" as const },
      };
      return Effect.succeed<ServiceRuntimeInfo>(
        fixture.run === "exited"
          ? { ...base, status: "exited", exitCode: 137 }
          : { ...base, status: fixture.run ?? "running" },
      );
    },
    exec: () => Effect.die("schedule:list must read the record without an exec"),
    copyFromService: (target, copySpec) => {
      copies.push({ target, path: copySpec.sourcePath });
      switch (fixture.copy ?? "present") {
        case "missing":
          return Stream.fail(unavailableRuntime("copyFromService", { status: 404 }));
        case "stalls":
          return Stream.fromEffect(stall);
        case "replaced":
          return Stream.fail(
            new ServiceCopyError({
              providerId: "lando",
              operation: "copyFromService",
              message: "The sidecar's container was replaced.",
              remediation: "Retry.",
            }),
          );
        case "removed":
          // The engine's inspection of the vanished container answered 404 too.
          return Stream.fail(
            new ServiceCopyError({
              providerId: "lando",
              operation: "copyFromService",
              message: "The sidecar's container was removed.",
              remediation: "Retry.",
              details: { status: 404, reason: "container-identity-changed", expectedContainerId: "c1" },
            }),
          );
        case "present":
          return Stream.make(new TextEncoder().encode(fixture.record ?? recordText()));
      }
    },
  };
  const registry = makeTestRuntimeProviderRegistry({
    appliedPlansFor: () => {
      calls.push("appliedPlansFor");
      return Effect.succeed(fixture.applied === false ? [] : [plan]);
    },
    select: () => {
      calls.push("select");
      return fixture.selectFails === true
        ? Effect.fail(unavailableRuntime("select"))
        : Effect.succeed(provider);
    },
    resolveAppliedPlan: () => Effect.die("schedule:list must not resolve plans through the runtime"),
  });
  const layer = Layer.mergeAll(
    Layer.succeed(
      UserAppResolver,
      UserAppResolver.of({
        current: Effect.succeed(landofile(fixture.jobs ?? appliedJobs)),
        load: () => Effect.succeed(landofile(fixture.jobs ?? appliedJobs)),
      }),
    ),
    Layer.succeed(RuntimeProviderRegistry, registry),
  );
  const input = { argv: [], parsedArgv: [], flags: {}, args: {} };
  const listed = spec.run(input).pipe(Effect.provide(layer));
  // A stalled step is observed on a test clock moved past its budget.
  const stalls = fixture.copy === "stalls" || fixture.inspectStalls === true;
  const result: ScheduleListResult = await Effect.runPromise(
    stalls
      ? Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(listed);
          yield* Deferred.await(stalled);
          yield* TestClock.adjust(Duration.seconds(10));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer()))
      : listed,
  );
  const job = (name: string) => result.jobs.find((entry) => entry.name === name);
  const render = async () => {
    let text = "";
    const renderer = Renderer.of({
      id: "test",
      capabilities: { color: false, interactive: false, animation: false, notifications: false },
      message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
      output: {
        stdout: (chunk) =>
          Effect.sync(() => {
            text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          }),
        stderr: () => Effect.void,
        document: (doc, options) =>
          Effect.sync(() => {
            const body = options?.plain ?? formatPlainUiDocument(doc);
            text += body.endsWith("\n") ? body : `${body}\n`;
          }),
      },
    });
    await Effect.runPromise(
      spec
        .render({ input, result, stdout: "", stderr: "", exitCode: 0 })
        .pipe(Effect.provideService(Renderer, renderer)),
    );
    return text;
  };
  return { result, job, calls, copies, render };
};

describe("schedule:list", () => {
  test("an app with no scheduled jobs contacts no provider", async () => {
    const { result, calls } = await list({ jobs: [] });
    expect(result.jobs).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("an app that was never started lists its jobs with the default overlap and no runtime calls", async () => {
    const { job, calls } = await list({
      applied: false,
      jobs: [{ name: "sync", every: "@hourly", run: "true" }],
    });
    expect(job("sync")).toMatchObject({ overlap: "skip", scheduler: { state: "not-started" } });
    expect(job("sync")).not.toHaveProperty("applied");
    expect(calls).toEqual(["appliedPlansFor"]);
  });

  test("a running sidecar's record is read by one copy bound to the inspected container", async () => {
    const { job, copies } = await list();
    expect(job("sync")).toMatchObject({
      applied: "current",
      scheduler: { state: "running" },
      running: [{ runId: "r2", trigger: "manual" }],
      lastRun: { runId: "r1", outcome: "failed", exitCode: 3, output: output("boom\n") },
      skipped: { count: 2 },
    });
    expect(Object.keys(job("sync")?.lastRun ?? {}).at(-1), "output is the last field of lastRun").toBe(
      "output",
    );
    // A job with no runs yet has no history fields.
    expect(job("report")).toEqual(expect.not.objectContaining({ lastRun: expect.anything() }));
    expect(copies.map(({ target, path }) => [target.service, target.expectedContainerId, path])).toEqual([
      ["web-schedule", "c1", recordPath],
    ]);
  });

  test("an exited scheduler keeps its history readable, bound to the inspected container, with runs in progress interrupted", async () => {
    const { job, copies } = await list({ run: "exited" });
    expect(job("sync")).toMatchObject({
      scheduler: { state: "exited", exitCode: 137, remediation: expect.stringContaining("lando start") },
      lastRun: { runId: "r2", outcome: "interrupted" },
      skipped: { count: 2 },
    });
    expect(job("sync")).not.toHaveProperty("running");
    expect(job("sync")?.nextRun, "a stopped scheduler's due time is not shown").not.toBe(LISTED_NEXT_RUN);
    expect(copies.map(({ target, path }) => [target.expectedContainerId, path])).toEqual([
      ["c1", recordPath],
    ]);
  });

  test("the scheduler's due time shows only while it runs the job as declared", async () => {
    const { job } = await list({
      jobs: [
        { name: "sync", every: "@daily", run: "true" },
        { name: "report", every: "@daily", run: "true" },
      ],
    });
    expect(job("sync")).toMatchObject({ applied: "pending-restart", scheduler: { state: "running" } });
    expect(job("sync")?.nextRun).toEqual(expect.any(String));
    expect(job("sync")?.nextRun).not.toBe(LISTED_NEXT_RUN);
  });

  test("spells the scheduler's due time and a projected one the same way", async () => {
    // Given a running scheduler whose record holds a due time for sync only.
    const { job } = await list();

    // Then sync shows the record's instant and report the projection, both with milliseconds.
    expect(job("sync")?.nextRun).toBe(LISTED_NEXT_RUN);
    expect(job("report")?.nextRun).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test("marks a changed job and a job the running schedule lacks as pending a restart", async () => {
    const { job } = await list({
      jobs: [
        { name: "sync", every: "@hourly", run: "true", overlap: "allow" },
        { name: "report", every: "@daily", run: "true" },
        { name: "added", every: "@daily", run: "true", overlap: "skip" },
      ],
    });
    expect(job("sync")).toMatchObject({ applied: "pending-restart", scheduler: { state: "running" } });
    expect(job("report")).toMatchObject({ applied: "current" });
    expect(job("added")).toMatchObject({ applied: "pending-restart", scheduler: { state: "running" } });
  });

  test("a provider failure leaves the list intact with the scheduler unavailable", async () => {
    const { result, job } = await list({ inspectFails: true });
    expect(result.jobs.map((entry) => entry.name)).toEqual(["sync", "report"]);
    expect(job("sync")).toMatchObject({
      scheduler: { state: "unavailable", detail: "The runtime is not running." },
      nextRun: expect.any(String),
    });
  });

  test("a provider that cannot be selected still reports each job against the applied plan", async () => {
    const { job, calls } = await list({
      selectFails: true,
      jobs: [
        { name: "sync", every: "@hourly", run: "true", overlap: "allow" },
        { name: "report", every: "@daily", run: "true" },
      ],
    });
    expect(job("sync")).toMatchObject({ applied: "pending-restart", scheduler: { state: "unavailable" } });
    expect(job("report")).toMatchObject({
      applied: "current",
      scheduler: { state: "unavailable", detail: "The runtime is not running." },
    });
    expect(calls).toEqual(["appliedPlansFor", "select"]);
  });

  test("a replaced engine leaves applied schedule state visible without reading foreign history", async () => {
    const { job, copies } = await list({ replacedEngine: true });

    expect(job("sync")).toMatchObject({ applied: "current", scheduler: { state: "unavailable" } });
    expect(job("sync")).not.toHaveProperty("lastRun");
    expect(copies).toEqual([]);
  });

  test("an idle engine leaves applied schedule state visible without suggesting retirement", async () => {
    const { job, copies } = await list({ idleEngine: true });

    expect(job("sync")).toMatchObject({ applied: "current", scheduler: { state: "unavailable" } });
    expect(job("sync")?.scheduler?.remediation).not.toContain("lando destroy");
    expect(copies).toEqual([]);
  });

  test("a sidecar created but never started has no history and no read error", async () => {
    const { job, copies } = await list({ run: "created", copy: "missing" });
    expect(job("sync")?.scheduler).toEqual({
      state: "created",
      remediation: "Run `lando start` to start the scheduler again.",
    });
    expect(job("sync")).not.toHaveProperty("lastRun");
    expect(copies).toHaveLength(1);
  });

  test("a running sidecar without a record file lists no history and no detail", async () => {
    const { job } = await list({ copy: "missing" });
    expect(job("sync")?.scheduler).toEqual({ state: "running" });
    expect(job("sync")).not.toHaveProperty("lastRun");
  });

  test("a container replaced before the copy keeps the inspected state and reports the history unavailable", async () => {
    const { job } = await list({ copy: "replaced" });
    expect(job("sync")?.scheduler).toEqual({
      state: "running",
      detail: "Run history unavailable: The sidecar's container was replaced.",
    });
    expect(job("sync")).not.toHaveProperty("lastRun");
  });

  test("a container removed before the copy reports the history unavailable, not absent", async () => {
    const { job } = await list({ copy: "removed" });
    expect(job("sync")?.scheduler).toEqual({
      state: "running",
      detail: "Run history unavailable: The sidecar's container was removed.",
    });
  });

  test("a slow history read keeps the inspected state and reports only the history as unavailable", async () => {
    const { job } = await list({ copy: "stalls" });
    expect(job("sync")?.scheduler).toEqual({
      state: "running",
      detail: "Run history unavailable: the sidecar did not answer within 10 seconds.",
    });
    expect(job("sync")).toMatchObject({ applied: "current" });
  });

  test("an inspection that never answers reports the sidecar unavailable without reading history", async () => {
    const { job, copies } = await list({ inspectStalls: true });
    expect(job("sync")?.scheduler).toEqual({
      state: "unavailable",
      detail: "The container engine did not report the sidecar within 5 seconds.",
    });
    expect(copies).toEqual([]);
  });

  test("a tmpfs over the state directory skips the read and says why", async () => {
    const { job, copies } = await list({
      sidecarMounts: [{ type: "tmpfs", target: PortablePath.make("/tmp"), readOnly: false }],
    });
    expect(job("sync")?.scheduler).toMatchObject({
      state: "running",
      detail: expect.stringContaining("tmpfs mounted at /tmp"),
    });
    expect(copies).toEqual([]);
  });

  test("a tail cut mid-assignment loses its partial first line", async () => {
    // Given a tail that starts inside an assignment, past its name.
    const { job } = await list({ record: recordText("-ASSIGNED-VALUE-123\nsecond line\n", true) });

    // Then the fragment, which no longer looks like a secret, is gone.
    expect(job("sync")?.lastRun?.output?.stderr).toBe("second line\n");
  });

  test("a plan value and an assignment are masked before the display cut", async () => {
    // Given a failed run whose stderr opens a multi-line quoted assignment and later prints a
    // plan value, so the last five raw lines start inside the assignment's value.
    const stderr = [
      "starting",
      'API_TOKEN="first-secret-line',
      "second-secret-line",
      'third-secret-line"',
      "step one",
      "step two",
      `connecting with ${PLAN_SECRET}`,
      "",
      "failed",
      "",
    ].join("\n");
    const { result, job, render } = await list({ record: recordText(stderr) });

    // When / Then: neither the JSON nor the cut human lines show either secret.
    const shown = job("sync")?.lastRun?.output?.stderr ?? "";
    const human = await render();
    for (const text of [shown, human]) {
      expect(text).not.toContain(PLAN_SECRET);
      expect(text).not.toContain("second-secret-line");
      expect(text).not.toContain("third-secret-line");
    }
    expect(human).toContain("sidecar=web-schedule");
    expect(human).toContain("    last stderr lines:\n");
    const stderrLines = human.split("\n").filter((line) => line.startsWith("    | "));
    expect(stderrLines).toHaveLength(5);
    expect(stderrLines.at(-1)).toBe("    | failed");

    const doc = buildScheduleListDocument(result);
    const docPlain = formatPlainUiDocument(doc);
    expect(docPlain).toContain("SIDECAR");
    expect(docPlain).toContain("web-schedule");
    expect(docPlain).toContain("Last stderr · web.sync:");
    expect(docPlain).not.toContain(PLAN_SECRET);
  });
});
