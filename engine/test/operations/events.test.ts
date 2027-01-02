import { describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";

import {
  LandofileEventLifecycleReentryError,
  LandofileEventStepFailedError,
  ProviderInternalError,
  SecretNotFoundError,
  ServiceExecError,
  ServiceNotFoundError,
  ToolingCommandLookupError,
  ToolingCompileError,
} from "@lando/sdk/errors";
import { PostStartEvent, PreStartEvent } from "@lando/sdk/events";
import {
  AbsolutePath,
  AppId,
  type AppLifecycleEventName,
  type AppPlan,
  type HostEvents,
  LANDO_HOST_EVENT_ENV,
  PortNumber,
  PortablePath,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  BuildOrchestrator,
  type CommandSpec,
  type EphemeralServiceTarget,
  EventService,
  type ExecChunk,
  HostEnvironment,
  LandofileService,
  type ProviderError,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ShellRunner,
  SshService,
  ToolingEngine,
  type ToolingInvocation,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { heldVolumeLocks } from "@lando/state-store/volume-lock";
import { Cause, Context, DateTime, Effect, Exit, Layer, Stream } from "effect";
import * as composition from "../../src/composition.ts";
import { userAppRef } from "../../src/landofile/app-resolution.ts";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import * as workerCleanup from "../../src/operations/destroy-provider.ts";
import {
  publishAndRunAppEvent,
  publishAndRunPostAppEvent,
  runAppEvent,
  runPostAppEvent,
  skipEphemeralSteps,
} from "../../src/operations/events.ts";
import { retainAppWorkers } from "../../src/operations/retained-app-workers.ts";
import * as gpgAgentModule from "../../src/operations/start-gpg-agent.ts";
import { adoptStepRelays, withStepRelayHandoff } from "../../src/operations/step-relay-handoff.ts";
import {
  compileEffectiveEvents,
  withEventsPlan,
  withProjectEvents,
} from "../../src/planner/effective-events.ts";
import { attachEffectiveTooling } from "../../src/planner/effective-tooling.ts";
import { PluginContributionGraph } from "../../src/plugins/contribution-graph.ts";
import {
  EventCommandExecutor,
  type EventCommandExecutorInput,
} from "../../src/services/event-command-executor.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import * as ProviderExec from "../../src/services/tooling-engine.ts";
import { GPG_AGENT_PLAN_EXTENSION_KEY } from "../../src/subsystems/gpg-agent/intent.ts";
import * as hostProxyWorker from "../../src/subsystems/host-proxy/worker.ts";
import {
  HOST_PROXY_WORKER_PROTOCOL_VERSION,
  type HostProxyWorkerRecord,
} from "../../src/subsystems/host-proxy/worker-records.ts";
import { SSH_AGENT_PLAN_EXTENSION_KEY } from "../../src/subsystems/ssh/intent.ts";
import * as relayWorker from "../../src/subsystems/ssh-agent/detached-worker.ts";
import type { AgentRelaySession } from "../../src/subsystems/ssh-agent/session.ts";
import {
  AGENT_RELAY_WORKER_PROTOCOL_VERSION,
  type AgentRelayWorkerRecord,
} from "../../src/subsystems/ssh-agent/worker-protocol.ts";
import { stubContainerHelper } from "../../src/testing/container-helper.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { withFixtureProcess } from "../_support/process-transport-fixture.ts";
import { approvedAgentFixture } from "../_support/project-agent-approval.ts";
import { approvedToolingFixture } from "../_support/project-tooling-approval.ts";
import { compileAuthoredEventPlan } from "../authored-invocations.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer, testPaths } from "../paths-service.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import * as BunShellRunner from "../shell-runner.ts";

const eventPlan = (): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("event-reentry"),
    name: "event-reentry",
    slug: "event-reentry",
    root: AbsolutePath.make("/tmp/event-reentry"),
    services: {},
    metadata: { resolvedAt: DateTime.makeUnsafe("2026-08-16T00:00:00Z"), source: "test", runtime: 4 },
  });

test("publishes the supplied event before running its steps", async () => {
  // Given
  const plan = withProjectEvents(eventPlan(), { "pre-start": [{ lando: "info" }] });
  const event = PreStartEvent.make({
    scope: "app",
    triggeredBy: "app:start",
    app: { kind: "user", id: plan.id, root: plan.root },
    plan,
    timestamp: DateTime.makeUnsafe("2026-08-16T00:00:00Z"),
  });
  const order: string[] = [];
  // When
  await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      yield* publishAndRunAppEvent(plan, "pre-start", event).pipe(
        Effect.provideService(EventCommandExecutor, {
          run: () =>
            Effect.gen(function* () {
              const published = yield* events.query("pre-start");
              order.push(...published.map((value) => value._tag), "step");
              return { exitCode: 0, stdout: "", stderr: "" };
            }),
        }),
      );
    }).pipe(Effect.provide(eventRuntime([]))),
  );
  // Then
  expect(order).toEqual(["pre-start", "step"]);
});

test("an event service template names the authored field and source of an unknown target", async () => {
  const plan = await compileAuthoredEventPlan(eventPlan(), {
    "post-start": [{ cmd: ":", service: "svc-{{ event.target }}" }],
  });
  const result = await Effect.runPromise(
    runAppEvent(plan, "post-start", { target: "nosuch" }).pipe(
      Effect.provide(
        ProviderExec.layer.pipe(Layer.provide(testEnvironmentResolverLayerFor(makeRedactionService()))),
      ),
      Effect.provide(eventRuntime([])),
      Effect.result,
    ),
  );

  expect(result._tag).toBe("Failure");
  expect(result._tag === "Failure" && result.failure._tag).toBe("LandofileEventStepFailedError");
  if (result._tag !== "Failure" || result.failure._tag !== "LandofileEventStepFailedError") return;
  expect({ ...result.failure }).toMatchObject({
    outputTail: expect.stringContaining("svc-nosuch"),
    remediation: expect.stringContaining("events.post-start[0].service"),
  });
  expect(result.failure.outputTail).toContain("events.post-start[0].service");
  expect(result.failure.outputTail).toContain("event.target");
});

test("publishes a post event and warns instead of failing when its step fails", async () => {
  // Given
  const plan = withProjectEvents(eventPlan(), { "post-start": ["fatal"] });
  const event = PostStartEvent.make({
    scope: "app",
    app: { kind: "user", id: plan.id, root: plan.root },
    plan,
    timestamp: DateTime.makeUnsafe("2026-08-16T00:00:00Z"),
  });
  const invocations: ToolingInvocation[] = [];
  // When
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      yield* publishAndRunPostAppEvent(plan, "post-start", event);
      return { post: yield* events.query("post-start"), warnings: yield* events.query("message.warn") };
    }).pipe(Effect.provide(eventRuntime(invocations, [], new Set(["fatal"])))),
  );
  // Then the warning says why the step failed, not just which one
  expect(observed.post).toEqual([event]);
  expect(observed.warnings).toMatchObject([
    {
      _tag: "message.warn",
      code: "LANDO_EVENT_STEP_FAILED",
      // The 4,000-byte output tail drops the leading byte of the fake's 4,001-byte output.
      body: `Event post-start step 1 failed with exit code 7. ecret-output${"x".repeat(3_988)}`,
      remediation: "Fix post-start step 1, then rerun the lifecycle command.",
      context: {
        app: String(plan.id),
        event: "post-start",
        error: "LandofileEventStepFailedError",
        source: "project",
        index: "0",
      },
    },
  ]);
  expect(invocations).toHaveLength(1);
});

test("attributes a failing loop selector to its own authored step", async () => {
  // Given a second post-start step whose loop selector resolves an object where it needs a scalar.
  const plan = await compileAuthoredEventPlan(eventPlan(), {
    "post-start": [{ cmd: "first" }, { for: ["{{ event.app }}"], cmd: "second-{{ item }}" }],
  });
  const event = PostStartEvent.make({
    scope: "app",
    app: { kind: "user", id: plan.id, root: plan.root },
    plan,
    timestamp: DateTime.makeUnsafe("2026-08-16T00:00:00Z"),
  });
  const invocations: ToolingInvocation[] = [];
  // When the post event runs.
  const warnings = await Effect.runPromise(
    Effect.gen(function* () {
      yield* publishAndRunPostAppEvent(plan, "post-start", event);
      const events = yield* EventService;
      return yield* events.query("message.warn");
    }).pipe(Effect.provide(eventRuntime(invocations))),
  );
  // Then the warning names the second authored step, which is where the selector failed.
  expect(warnings).toMatchObject([
    {
      code: "LANDO_EVENT_STEP_FAILED",
      context: { app: String(plan.id), event: "post-start", source: "project", index: "1" },
    },
  ]);
  expect(invocations).toHaveLength(1);
});

test("a post event that reenters itself warns with its invocation chain", async () => {
  // Given: post-start runs a canonical command that starts the same event again
  const plan = withProjectEvents(eventPlan(), { "post-start": [{ lando: "app:start" }] });
  // When
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      yield* runPostAppEvent(plan, "post-start").pipe(
        Effect.provideService(EventCommandExecutor, {
          run: () => runAppEvent(plan, "post-start").pipe(Effect.as({ exitCode: 0, stdout: "", stderr: "" })),
        }),
      );
      return yield* events.query("message.warn");
    }).pipe(Effect.provide(eventRuntime([]))),
  );
  // Then: the warning carries the cycle, not a failed step that never ran
  expect(observed).toMatchObject([
    {
      _tag: "message.warn",
      code: "LANDO_EVENT_STEP_FAILED",
      context: {
        app: String(plan.id),
        event: "post-start",
        error: "LandofileEventLifecycleReentryError",
        chain: JSON.stringify(["post-start", "app:start", "post-start"]),
      },
    },
  ]);
  expect(observed[0]?.body).toContain("reentered event post-start");
  expect(observed[0]).not.toHaveProperty("context.index");
});

const noPlugins = PluginContributionGraph.of({
  plugins: [],
  globalPlugins: [],
  certificateAuthorities: [],
  commands: [],
  hostContext: Context.empty(),
});

const runWithFakes = (
  plan: AppPlan,
  event: AppLifecycleEventName,
  enterEvent: AppLifecycleEventName,
  shellRuns: { count: number },
) => {
  const redaction = makeRedactionService();
  const resolver = testEnvironmentResolverLayerFor(redaction);
  const services = Layer.mergeAll(
    resolver,
    LandoEventService.layer.pipe(Layer.provide(resolver)),
    Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
    Layer.succeed(PluginContributionGraph, noPlugins),
    Layer.succeed(
      RedactionService,
      RedactionService.of({
        ...redaction,
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("test")]),
      }),
    ),
    Layer.succeed(
      ToolingEngine,
      ToolingEngine.of({
        id: "test",
        run: (invocation) =>
          Effect.sync(() => {
            shellRuns.count += 1;
            return { tool: invocation.tool, service: ":lando", exitCode: 0, stdout: "", stderr: "" };
          }),
      }),
    ),
    Layer.succeed(
      EventCommandExecutor,
      EventCommandExecutor.of({
        run: () => runAppEvent(plan, enterEvent).pipe(Effect.as({ exitCode: 0, stdout: "", stderr: "" })),
      }),
    ),
  );

  return runAppEvent(plan, event).pipe(Effect.provide(services));
};

describe("runAppEvent lifecycle reentry", () => {
  test("rejects lifecycle reentry before replaying earlier event steps", async () => {
    // Given
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": ["echo earlier", { lando: "start" }],
    });
    const shellRuns = { count: 0 };

    // When
    const exit = await Effect.runPromiseExit(runWithFakes(plan, "pre-start", "pre-start", shellRuns));

    // Then
    expect(exit._tag).toBe("Failure");
    expect(shellRuns.count).toBe(1);
  });

  test("names the invoking canonical command in the reentry error", async () => {
    // Given
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ lando: "start" }],
    });
    const shellRuns = { count: 0 };

    // When
    const error = await Effect.runPromise(
      Effect.flip(runWithFakes(plan, "pre-start", "pre-start", shellRuns)),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventLifecycleReentryError);
    if (error._tag !== "LandofileEventLifecycleReentryError") throw error;
    expect(error.command).toBe("start");
    expect(error.event).toBe("pre-start");
    expect(error.chain).toEqual(["pre-start", "start", "pre-start"]);
  });

  test("allows a canonical command step to enter a different lifecycle event", async () => {
    // Given
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ lando: "stop" }],
      "pre-stop": ["echo nested"],
    });
    const shellRuns = { count: 0 };

    // When
    await Effect.runPromise(runWithFakes(plan, "pre-start", "pre-stop", shellRuns));

    // Then
    expect(shellRuns.count).toBe(1);
  });
});

const eventRuntime = (
  invocations: ToolingInvocation[],
  canonical: EventCommandExecutorInput[] = [],
  failures: ReadonlySet<string> = new Set(),
  canonicalFailure?: ToolingCompileError | ToolingCommandLookupError,
  output?: (invocation: ToolingInvocation) => string,
) => {
  const redaction = makeRedactionService();
  const resolver = testEnvironmentResolverLayerFor(redaction);
  return Layer.mergeAll(
    BunProcessRunner.layer,
    resolver,
    LandoEventService.layer.pipe(Layer.provide(resolver)),
    Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
    Layer.succeed(PluginContributionGraph, noPlugins),
    Layer.succeed(
      RedactionService,
      RedactionService.of({
        ...redaction,
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("test")]),
      }),
    ),
    Layer.succeed(
      ToolingEngine,
      ToolingEngine.of({
        id: "test",
        run: (invocation) =>
          Effect.sync(() => {
            invocations.push(invocation);
            const label = invocation.commands[0]?.[2] ?? invocation.tool;
            return {
              tool: invocation.tool,
              service: invocation.service ?? ":lando",
              exitCode: failures.has(label) ? 7 : 0,
              stdout: failures.has(label)
                ? `secret-output${"x".repeat(3_988)}`
                : (output?.(invocation) ?? label),
              stderr: "",
            };
          }),
      }),
    ),
    Layer.succeed(
      EventCommandExecutor,
      EventCommandExecutor.of({
        validate: () => (canonicalFailure === undefined ? Effect.void : Effect.fail(canonicalFailure)),
        run: (input) =>
          canonicalFailure !== undefined
            ? Effect.fail(canonicalFailure)
            : Effect.sync(() => {
                canonical.push(input);
                return { exitCode: failures.has(input.command) ? 9 : 0, stdout: input.command, stderr: "" };
              }),
      }),
    ),
  );
};

const hostShellRunnerLayer = BunShellRunner.layer(() => {
  throw new TypeError("Interactive shell IO was not expected in this test.");
});

describe("runAppEvent tooling-step kernel", () => {
  test("bounds nested command events at the attempted seventeenth event", async () => {
    // Given
    const plan = withProjectEvents(
      eventPlan(),
      Object.fromEntries(
        Array.from({ length: 20 }, (_, index) => [
          `pre-t${index + 1}`,
          [{ lando: `app:t${index + 2}`, ignoreError: true }],
        ]),
      ),
    );
    // When
    const exit = await Effect.runPromiseExit(
      runAppEvent(plan, "pre-t1").pipe(
        Effect.provideService(EventCommandExecutor, {
          run: (input) =>
            runAppEvent(plan, `pre-${input.command.slice(4)}`).pipe(
              Effect.as({ exitCode: 0, stdout: "", stderr: "" }),
            ),
        }),
        Effect.provide(eventRuntime([])),
      ),
    );
    // Then
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") throw new Error("Expected depth failure");
    expect(Cause.findErrorOption(exit.cause)).toMatchObject({
      _tag: "Some",
      value: {
        _tag: "LandofileEventInvocationDepthError",
        limit: 16,
        depth: 17,
        chain: [
          ...Array.from({ length: 16 }, (_, index) => [`pre-t${index + 1}`, `app:t${index + 2}`]).flat(),
          "pre-t17",
        ],
      },
    });
  });

  test("blames the immediately preceding edge of a multi-event cycle", async () => {
    // Given
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ lando: "app:build" }],
      "pre-build": [{ lando: "app:start" }],
    });
    // When
    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-start").pipe(
          Effect.provideService(EventCommandExecutor, {
            run: (input) =>
              runAppEvent(plan, input.command === "app:build" ? "pre-build" : "pre-start").pipe(
                Effect.as({ exitCode: 0, stdout: "", stderr: "" }),
              ),
          }),
          Effect.provide(eventRuntime([])),
        ),
      ),
    );
    // Then
    expect(error).toMatchObject({
      _tag: "LandofileEventLifecycleReentryError",
      command: "app:start",
      chain: ["pre-start", "app:build", "pre-build", "app:start", "pre-start"],
    });
  });

  test("does not ignore a nested cycle when ignoreError is authored", async () => {
    // Given
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ lando: "start", ignoreError: true }],
    });
    // When
    const exit = await Effect.runPromiseExit(runWithFakes(plan, "pre-start", "pre-start", { count: 0 }));
    // Then
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") throw new Error("Expected cycle failure");
    expect(Cause.findErrorOption(exit.cause)).toMatchObject({
      _tag: "Some",
      value: { _tag: "LandofileEventLifecycleReentryError" },
    });
  });

  test("allows the same command under different simultaneously active events", async () => {
    // Given
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ lando: "app:info" }],
      "pre-build": [{ lando: "app:info" }],
    });
    const commands: string[] = [];
    // When
    await Effect.runPromise(
      runAppEvent(plan, "pre-start").pipe(
        Effect.provideService(EventCommandExecutor, {
          run: Effect.fnUntraced(function* (input) {
            commands.push(input.command);
            if (commands.length === 1) yield* runAppEvent(plan, "pre-build");
            return { exitCode: 0, stdout: "", stderr: "" };
          }),
        }),
        Effect.provide(eventRuntime([])),
      ),
    );
    // Then
    expect(commands).toEqual(["app:info", "app:info"]);
  });

  test("runs steps attached to a dynamic tooling event name", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = withProjectEvents(eventPlan(), { "pre-build": ["echo build"] });
    // When
    await Effect.runPromise(runAppEvent(plan, "pre-build").pipe(Effect.provide(eventRuntime(invocations))));
    // Then
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.commands[0]?.[2]).toBe("echo build");
  });

  test("preserves the resolved user and working directory on direct command event steps", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const name = ServiceName.make("appserver");
    const plan = withProjectEvents(
      { ...eventPlan(), services: { [name]: makeServicePlanFixture({ name }) } },
      {
        "pre-start": [
          {
            cmd: "whoami",
            service: "appserver",
            user: "www-data",
            dir: PortablePath.make("/workspace/subdir"),
          },
        ],
      },
    );

    // When
    await Effect.runPromise(runAppEvent(plan, "pre-start").pipe(Effect.provide(eventRuntime(invocations))));

    // Then
    expect(invocations).toHaveLength(1);
    expect({ user: invocations[0]?.user, cwd: invocations[0]?.cwd }).toEqual({
      user: "www-data",
      cwd: "/workspace/subdir",
    });
  });

  test("preserves working directories on looped and deferred cmd variants", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = await compileAuthoredEventPlan(eventPlan(), {
      "pre-start": [
        { cmd: "inspect-{{ item }}", for: ["web", "db"], dir: PortablePath.make("/workspace/loop") },
        { defer: "cleanup", dir: PortablePath.make("/workspace/deferred") },
      ],
    });

    // When
    await Effect.runPromise(runAppEvent(plan, "pre-start").pipe(Effect.provide(eventRuntime(invocations))));

    // Then
    expect(invocations.map(({ cwd }) => cwd)).toEqual([
      "/workspace/loop",
      "/workspace/loop",
      "/workspace/deferred",
    ]);
    for (const [index, value] of ["web", "db"].entries()) {
      const invocation = invocations[index];
      const binding = Object.entries(invocation?.env ?? {}).find(([, candidate]) => candidate === value);
      expect(binding).toBeDefined();
      expect(invocation?.commands[0]?.[2]).toContain(binding?.[0] ?? "<missing>");
    }
    expect(invocations[2]?.commands[0]?.[2]).toBe("cleanup");
  });

  test("publishes resolved task output only after redacting task variables", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = await compileAuthoredEventPlan(
      attachEffectiveTooling(eventPlan(), { named: { cmd: "{{ vars.API_TOKEN }}" } }),
      { "pre-start": [{ task: "named", vars: { API_TOKEN: "resolved-secret-value" } }] },
    );
    const runtime = eventRuntime(invocations, [], new Set(), undefined, (invocation) => {
      const binding = Object.values(invocation.env ?? {}).find(
        (value) => typeof value === "string" && value === "resolved-secret-value",
      );
      return typeof binding === "string" ? binding : "<missing>";
    });

    // When
    const details = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* runAppEvent(plan, "pre-start");
        return yield* events.query("task.detail");
      }).pipe(Effect.provide(runtime)),
    );

    // Then
    const published = JSON.stringify(details);
    expect(published).not.toContain("resolved-secret-value");
    expect(details).toHaveLength(1);
    expect(details[0]?.line).toContain("[redacted]");
    const invocation = invocations[0];
    const binding = Object.entries(invocation?.env ?? {}).find(
      ([, candidate]) => candidate === "resolved-secret-value",
    );
    expect(binding).toBeDefined();
    expect(invocation?.commands[0]?.[2]).toContain(binding?.[0] ?? "<missing>");
  });

  test("redacts resolved task variables from host shell lifecycle events", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const secret = "resolved-host-secret";
    const root = await mkdtemp(join(tmpdir(), "lando-event-redaction-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const plan = await compileAuthoredEventPlan(
      attachEffectiveTooling(
        { ...eventPlan(), root: AbsolutePath.make(root) },
        {
          named: {
            cmd: `printf '{{ vars.EVENT_TASK_TOKEN }}'; printf '{{ vars.EVENT_TASK_TOKEN }}' 1>&2; printf ':%s' "{{ default(env.EVENT_TASK_TOKEN, 'unset') }}"`,
            service: ":host",
          },
        },
      ),
      { "pre-start": [{ task: "named", vars: { EVENT_TASK_TOKEN: secret } }] },
    );

    // When
    const published = await Effect.runPromise(
      withFixtureProcess(
        Effect.gen(function* () {
          const events = yield* EventService;
          yield* runAppEvent(plan, "pre-start");
          return {
            pre: yield* events.query("pre-shell-exec"),
            post: yield* events.query("post-shell-exec"),
            details: yield* events.query("task.detail"),
          };
        }).pipe(
          Effect.provide(
            Layer.mergeAll(eventRuntime(invocations), hostShellRunnerLayer, approvedToolingFixture(root)),
          ),
        ),
        (_argv, env) => {
          expect(Object.values(env)).toContain(secret);
          expect(env.EVENT_TASK_TOKEN).toBeUndefined();
          return { stdout: `${secret}:unset`, stderr: secret };
        },
      ),
    );

    // Then
    expect(published.pre).toHaveLength(1);
    expect(published.post).toHaveLength(1);
    expect(published.details.map((detail) => detail.line)).toEqual(["[redacted]:unset", "[redacted]"]);
    expect(published.pre[0]?.command).not.toContain(secret);
    expect(published.post[0]?.command).not.toContain(secret);
    expect(JSON.stringify(published.pre[0]?.env)).toContain("[redacted]");
    expect(published.post[0]?.stdout).toBe("");
    expect(published.post[0]?.stderr).toBe("");
    const payload = JSON.stringify(published);
    expect(payload).not.toContain(secret);
    expect(payload).toContain("[redacted]");
    expect(payload).toContain(":unset");
    expect(invocations).toEqual([]);
  });

  test("routes host-targeted event commands through ShellRunner", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const hostCommands: Array<{ readonly command: string; readonly argv?: ReadonlyArray<string> }> = [];
    const root = await mkdtemp(join(tmpdir(), "lando-host-event-routing-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const plan = withProjectEvents(
      { ...eventPlan(), root: AbsolutePath.make(root) },
      {
        "pre-start": [{ cmd: "printf host", service: ":host" }],
      },
    );
    const shell = {
      exec: (command: string, options) =>
        Effect.sync(() => {
          hostCommands.push({ command, ...(options?.argv === undefined ? {} : { argv: options.argv }) });
          return { exitCode: 0, stdout: "host", stderr: "" };
        }),
      run: (command: string) => Effect.succeed({ exitCode: 0, stdout: command, stderr: "" }),
      runScript: (path: string) => Effect.succeed({ exitCode: 0, stdout: path, stderr: "" }),
      interactive: () => Effect.die("unused"),
    } satisfies Context.Service.Shape<typeof ShellRunner>;

    // When
    await Effect.runPromise(
      runAppEvent(plan, "pre-start").pipe(
        Effect.provide(Layer.merge(eventRuntime(invocations), approvedToolingFixture(root))),
        Effect.provideService(ShellRunner, shell),
      ),
    );

    // Then
    expect(hostCommands).toEqual([{ command: "printf host", argv: [] }]);
    expect(invocations).toEqual([]);
  });

  test("rejects host shell positional references before execution", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const hostCommands: string[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ cmd: 'printf "%s" "$1"', service: ":host" }],
    });
    const shell = {
      exec: (command: string) =>
        Effect.sync(() => {
          hostCommands.push(command);
          return { exitCode: 0, stdout: "", stderr: "" };
        }),
      run: (command: string) => Effect.succeed({ exitCode: 0, stdout: command, stderr: "" }),
      runScript: (path: string) => Effect.succeed({ exitCode: 0, stdout: path, stderr: "" }),
      interactive: () => Effect.die("unused"),
    } satisfies Context.Service.Shape<typeof ShellRunner>;

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-start").pipe(
          Effect.provide(eventRuntime(invocations)),
          Effect.provideService(ShellRunner, shell),
        ),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    // The step never ran, so it has no exit code or output, only the refusal.
    expect(error.message).toContain("$1 is not bound to forwarded arguments");
    expect(error.exitCode).toBeUndefined();
    expect(error.outputTail).toBe("");
    expect(error.remediation).toContain("forwarded arguments");
    expect(hostCommands).toEqual([]);
    expect(invocations).toEqual([]);
  });

  test("runs mixed leaves in authored order and deferred leaves LIFO", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const canonical: EventCommandExecutorInput[] = [];
    const plan = withProjectEvents(
      attachEffectiveTooling(eventPlan(), { named: { cmds: ["named-one", "named-two"] } }),
      {
        "pre-start": [
          { defer: "cleanup-first" },
          "body",
          { lando: "info", args: { target: "one" }, raw: ["two"] },
          { defer: "cleanup-second" },
          { task: "named" },
        ],
      },
    );

    // When
    await Effect.runPromise(
      runAppEvent(plan, "pre-start").pipe(Effect.provide(eventRuntime(invocations, canonical))),
    );

    // Then
    expect(invocations.map(({ commands }) => commands.map((argv) => argv[2] ?? argv[0]).join("|"))).toEqual([
      "body",
      "named-one",
      "named-two",
      "cleanup-second",
      "cleanup-first",
    ]);
    expect(canonical).toHaveLength(1);
    expect(canonical[0]).toMatchObject({ command: "info", args: { target: "one" } });
  });

  const resetPlan = (steps: Parameters<typeof withProjectEvents>[1]) =>
    withProjectEvents(
      attachEffectiveTooling(eventPlan(), { reset: { cmd: "wipe", destructive: true } }),
      steps,
    );

  test("a task step runs a destructive task only when the step itself approves it", async () => {
    // Given
    const refused: ToolingInvocation[] = [];
    const approved: ToolingInvocation[] = [];
    // When
    const error = await Effect.runPromise(
      runAppEvent(resetPlan({ "post-start": [{ task: "reset" }, "after"] }), "post-start").pipe(
        Effect.provide(eventRuntime(refused)),
        Effect.flip,
      ),
    );
    await Effect.runPromise(
      runAppEvent(resetPlan({ "post-start": [{ task: "reset", flags: { yes: true } }] }), "post-start").pipe(
        Effect.provide(eventRuntime(approved)),
      ),
    );
    // Then
    expect(error).toMatchObject({
      _tag: "LandofileEventStepFailedError",
      kind: "task",
      message:
        "Event post-start step 1 did not run: app:reset is destructive, and this step does not approve it.",
      remediation:
        "Set flags.yes to true on this step to approve it. The outer command's --yes does not reach event steps.",
    });
    expect(refused).toEqual([]);
    expect(approved).toHaveLength(1);
  });

  test("ignoreError does not hide a destructive step nobody approved", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    // When
    const exit = await Effect.runPromiseExit(
      runAppEvent(
        resetPlan({ "post-start": [{ task: "reset", ignoreError: true, flags: { yes: false } }, "after"] }),
        "post-start",
      ).pipe(Effect.provide(eventRuntime(invocations))),
    );
    // Then
    expect(exit._tag).toBe("Failure");
    expect(invocations).toEqual([]);
  });

  test("passes repeated secret-bearing canonical inputs as executor redaction tokens", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const canonical: EventCommandExecutorInput[] = [];
    const secrets = ["canonical-event-secret-one", "canonical-event-secret-two"] as const;
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [
        {
          lando: "info",
          flags: {
            API_TOKENS: [...secrets],
            key: "public-storage-name",
            API_KEY: "private-event-api-key",
            apiToken: "private-camel-event-token",
          },
        },
      ],
    });

    // When
    await Effect.runPromise(
      runAppEvent(plan, "pre-start").pipe(Effect.provide(eventRuntime(invocations, canonical))),
    );

    // Then
    const input = canonical[0];
    expect(input !== undefined && "redactionTokens" in input ? input.redactionTokens : undefined).toEqual([
      ...secrets,
      "private-event-api-key",
      "private-camel-event-token",
    ]);
  });

  test("evaluates for, task vars, and the exact supplied event payload", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const payload = { _tag: "pre-start", nested: { value: "exact" }, sequence: 17 };
    const name = ServiceName.make("svc-17");
    const plan = await compileAuthoredEventPlan(
      attachEffectiveTooling(
        { ...eventPlan(), services: { [name]: makeServicePlanFixture({ name }) } },
        {
          named: {
            cmds: ["first-{{ vars.selected }}", "second-{{ vars.selected }}"],
            service: "svc-{{ vars.selected }}",
            dir: PortablePath.make("/tmp/{{ vars.selected }}"),
            env: { VALUE: "{{ vars.selected }}" },
          },
        },
      ),
      {
        "pre-start": [
          { for: ["a", "b"], cmd: "{{ event.nested.value }}-{{ item }}" },
          { task: "named", vars: { selected: "{{ event.sequence }}" } },
        ],
      },
    );

    // When
    await Effect.runPromise(
      runAppEvent(plan, "pre-start", payload).pipe(Effect.provide(eventRuntime(invocations))),
    );

    // Then
    expect(invocations).toHaveLength(4);
    expect(invocations.map(({ service, cwd }) => ({ service, cwd }))).toEqual([
      { service: undefined, cwd: undefined },
      { service: undefined, cwd: undefined },
      { service: "svc-17", cwd: "/tmp/17" },
      { service: "svc-17", cwd: "/tmp/17" },
    ]);
    for (const [index, expected] of [
      { exact: "exact", item: "a" },
      { exact: "exact", item: "b" },
      { VALUE: "17", selected: "17" },
      { VALUE: "17", selected: "17" },
    ].entries()) {
      const invocation = invocations[index];
      const command = invocation?.commands[0]?.[2] ?? "";
      for (const value of Object.values(expected)) {
        const binding = Object.entries(invocation?.env ?? {}).find(([, candidate]) => candidate === value);
        expect(binding).toBeDefined();
        expect(command).toContain(binding?.[0] ?? "<missing>");
      }
      if (index < 2) expect(invocation?.env).toMatchObject({ LANDO_BOUND_VALUE_0: "exact" });
      else expect(invocation?.env).toMatchObject({ VALUE: "17", LANDO_BOUND_VALUE_0: "17" });
    }
  });

  test("does not borrow an event-step payload from mutable event history", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = await compileAuthoredEventPlan(eventPlan(), {
      "pre-start": ["echo {{ event.sequence }}"],
    });

    // When
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* events.publish({ _tag: "pre-start", sequence: 99 });
        return yield* Effect.flip(runAppEvent(plan, "pre-start"));
      }).pipe(Effect.provide(eventRuntime(invocations))),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    expect(invocations).toEqual([]);
  });

  test("wraps canonical lookup failures with the authored event-step identity", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": ["echo earlier", { lando: "missing", args: {} }],
    });
    const lookupFailure = new ToolingCompileError({
      message: "Unknown canonical command missing.",
      tool: "missing",
    });

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-start").pipe(
          Effect.provide(eventRuntime(invocations, [], new Set(), lookupFailure)),
        ),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect({ index: error.index, kind: error.kind, message: error.message }).toEqual({
      index: 1,
      kind: "command",
      message: "Event pre-start step 2 did not run: Unknown canonical command missing.",
    });
  });

  test("preserves lookup detail and gives its remediation as the advice", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ lando: "app:confgi", args: {} }],
    });
    const lookupFailure = new ToolingCommandLookupError({
      message: "Unknown canonical command app:confgi.",
      target: "app:confgi",
      targetKind: "built-in",
      remediation: "Did you mean app:config?",
    });

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-start").pipe(
          Effect.provide(eventRuntime(invocations, [], new Set(), lookupFailure)),
        ),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect(error.message).toContain("Unknown canonical command app:confgi.");
    expect(error.remediation).toBe("Did you mean app:config?");
  });

  test("reports a :host step refused at compile time with its diagnostic and no exit code", async () => {
    // Given a :host event cmd that fails the Bun Shell dialect check at compile time
    const invocations: ToolingInvocation[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ cmd: "echo $?", service: ":host" }],
    });

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-start").pipe(
          Effect.provide(Layer.mergeAll(eventRuntime(invocations), hostShellRunnerLayer)),
        ),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect(error.remediation).toMatch(/Branch on the exit status|&&|\|\|/u);
    expect(error.service).toBe(":host");
    expect(error.message).toContain("Bun Shell");
    expect(error.exitCode).toBeUndefined();
    expect(error.outputTail).toBe("");
    expect(invocations).toHaveLength(0);
  });

  test("reports the authored identity of a compile failure in the second event step", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": ["echo earlier", { for: { sources: true }, task: "scan" }],
    });

    // When
    const error = await Effect.runPromise(
      Effect.flip(runAppEvent(plan, "pre-start").pipe(Effect.provide(eventRuntime(invocations)))),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect({ index: error.index, kind: error.kind }).toEqual({ index: 1, kind: "task" });
  });

  test("rejects an invalid literal canonical input before earlier event steps run", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": ["echo earlier", { lando: "app:info", flags: { bogus: true } }],
    });
    const literalFailure = new ToolingCompileError({
      message: "Unknown flag bogus for app:info.",
      tool: "app:info",
    });

    // When
    await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-start").pipe(
          Effect.provide(eventRuntime(invocations, [], new Set(), literalFailure)),
        ),
      ),
    );

    // Then
    expect(invocations).toEqual([]);
  });

  test("gives a step the event's times as text, the same in every run", async () => {
    // Given
    const timestamp = "2026-08-16T01:02:03.456Z";
    const resolvedAt = "2026-08-15T00:00:00.000Z";
    const invocations: ToolingInvocation[] = [];
    const canonical: EventCommandExecutorInput[] = [];
    const app = eventPlan();
    const plan = await compileAuthoredEventPlan(
      { ...app, metadata: { ...app.metadata, resolvedAt: DateTime.makeUnsafe(resolvedAt) } },
      {
        "pre-start": [
          { for: ["a", "b"], cmd: "{{ event.timestamp }}" },
          { cmd: "{{ event.plan.metadata.resolvedAt }}" },
          { cmd: "later", if: "{{ event.timestamp > '2026-08-16' && event.timestamp < '2026-08-17' }}" },
          { cmd: "earlier", if: "{{ event.timestamp < '2026-08-16' }}" },
          {
            lando: "app:info",
            args: {
              file: "backups/{{ replace(event.timestamp, ':', '-') }}.sql",
              at: "{{ event.timestamp }}",
            },
          },
        ],
      },
    );
    const event = PreStartEvent.make({
      scope: "app",
      triggeredBy: "app:start",
      app: { kind: "user", id: plan.id, root: plan.root },
      plan,
      timestamp: DateTime.makeUnsafe(timestamp),
    });

    // When
    const published = await Effect.runPromise(
      Effect.gen(function* () {
        yield* publishAndRunAppEvent(plan, "pre-start", event);
        return yield* (yield* EventService).query("pre-start");
      }).pipe(Effect.provide(eventRuntime(invocations, canonical))),
    );

    // Then
    expect(invocations.map(({ commands, env }) => env?.LANDO_BOUND_VALUE_0 ?? commands[0]?.[2])).toEqual([
      timestamp,
      timestamp,
      resolvedAt,
      "later",
    ]);
    expect(canonical.map(({ args }) => args)).toEqual([
      { file: "backups/2026-08-16T01-02-03.456Z.sql", at: timestamp },
    ]);
    expect(published).toEqual([event]);
  });

  test("rejects an invalid canonical input after its expression resolves and before invocation", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const canonical: EventCommandExecutorInput[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ lando: "app:info", args: { target: ["{{ event.target }}"] } }],
    });
    const resolvedFailure = new ToolingCompileError({
      message: "argument target for app:info must be a string.",
      tool: "app:info",
    });

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-start", { target: { nested: true } }).pipe(
          Effect.provide(eventRuntime(invocations, canonical, new Set(), resolvedFailure)),
        ),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    expect(canonical).toEqual([]);
    expect(invocations).toEqual([]);
  });

  test.each(["API_TOKENS", "DB_PASS", "REDISCLI_AUTH", "dbPassword"])(
    "registers step env %s with the env-name recognizer",
    async (name) => {
      // Given
      const plan = withProjectEvents(eventPlan(), {
        "pre-start": [{ cmd: "fatal", env: { [name]: "secret-output" }, silent: true }],
      });

      // When
      const error = await Effect.runPromise(
        Effect.flip(
          runAppEvent(plan, "pre-start").pipe(Effect.provide(eventRuntime([], [], new Set(["fatal"])))),
        ),
      );

      // Then
      if (error._tag !== "LandofileEventStepFailedError") throw error;
      expect(error.outputTail).not.toContain("secret-output");
      expect(error.outputTail).toContain("[redacted]");
    },
  );

  test("masks invocation-only values in a failed event step's output", async () => {
    const plan = withProjectEvents(eventPlan(), { "pre-start": [{ cmd: "fatal", silent: true }] });
    const error = await Effect.runPromise(
      Effect.flip(runAppEvent(plan, "pre-start")).pipe(
        Effect.provide(eventRuntime([], [], new Set(["fatal"]))),
        Effect.provideService(HostEnvironment, { DEPLOY_TOKEN: "secret-output" }),
      ),
    );
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect(error.outputTail).not.toContain("secret-output");
    expect(error.outputTail).toContain("[redacted]");
  });

  test("redacts a secret straddling the output-tail cutoff while preserving failure identity", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [
        { cmd: "ignored", ignoreError: true, silent: true },
        { for: ["x"], cmd: "fatal", env: { SECRET: "secret-output" }, silent: true },
      ],
    });

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-start").pipe(
          Effect.provide(eventRuntime(invocations, [], new Set(["ignored", "fatal"]))),
        ),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect({ index: error.index, kind: error.kind, exitCode: error.exitCode }).toEqual({
      index: 1,
      kind: "cmd",
      exitCode: 7,
    });
    expect(error.outputTail).not.toContain("secret-output");
    expect(error.outputTail).not.toContain("ecret-output");
    expect(error.outputTail).toContain("[redacted]");
    expect(invocations).toHaveLength(2);
  });

  test("does not publish task detail for a failing silent event step", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-start": [{ cmd: "quiet-fail", silent: true }],
    });

    // When
    const details = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* Effect.flip(runAppEvent(plan, "pre-start"));
        return yield* events.query("task.detail");
      }).pipe(Effect.provide(eventRuntime(invocations, [], new Set(["quiet-fail"])))),
    );

    // Then
    expect(details).toEqual([]);
  });
});

describe("hostEvents runtime", () => {
  const hostPlan = (events: HostEvents, extras: { readonly skipHostEvents?: boolean } = {}) =>
    withEventsPlan(
      {
        ...eventPlan(),
        primaryService: ServiceName.make("web"),
        services: {
          web: {
            name: ServiceName.make("web"),
            type: "test",
            provider: ProviderId.make("test"),
            image: "alpine:3",
            mounts: [],
            environment: {},
            processUser: { source: "image" as const },
            endpoints: [],
            routes: [],
            dependsOn: [],
            hostAliases: [],
            metadata: eventPlan().metadata,
            extensions: {},
          },
        },
      },
      compileEffectiveEvents({
        landofile: { events: {} },
        hostEvents: events,
        services: { web: {} },
        primary: "web",
        ...(extras.skipHostEvents === true ? { skipHostEvents: true } : {}),
      }),
    );

  test.each(["exited", "paused", "removing"] as const)(
    "skips a %s container step with an info notice",
    async (status) => {
      const invocations: ToolingInvocation[] = [];
      const provider = makeTestRuntimeProvider();
      const inspecting = {
        ...provider,
        inspect: (target: Parameters<typeof provider.inspect>[0]) =>
          provider.inspect(target).pipe(
            Effect.map((info) => ({
              app: info.app,
              service: info.service,
              providerId: info.providerId,
              publications: info.publications,
              status,
            })),
          ),
      };
      const plan = hostPlan({ "post-start": [{ cmd: "echo web" }] });
      await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
      const notices = await Effect.runPromise(
        Effect.gen(function* () {
          const events = yield* EventService;
          yield* runAppEvent(plan, "post-start");
          return yield* events.query("message.info");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              eventRuntime(invocations),
              Layer.succeed(
                RuntimeProviderRegistry,
                makeTestRuntimeProviderRegistry({
                  list: Effect.succeed([ProviderId.make("test")]),
                  select: () => Effect.succeed(inspecting),
                }),
              ),
            ),
          ),
        ),
      );
      expect(notices.map((notice) => notice.body)).toContain(
        `Skipped config.yml hostEvents.post-start[0]: service web is ${status}.`,
      );
      expect(invocations).toHaveLength(0);
    },
  );

  test("points a host-step failure at config.yml hostEvents.<event>[i]", async () => {
    const invocations: ToolingInvocation[] = [];
    const plan = hostPlan({ "pre-stop": [{ cmd: "fatal", service: ":host" }] });
    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "pre-stop").pipe(Effect.provide(eventRuntime(invocations, [], new Set(["fatal"])))),
      ),
    );
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect(error.message).toContain("config.yml hostEvents.pre-stop[0]");
    expect(error.index).toBe(0);
  });

  test("warns for a failed host post-start step with its authored source and index", async () => {
    // Given: two host steps where the second one fails.
    const invocations: ToolingInvocation[] = [];
    const plan = hostPlan({
      "post-start": [{ lando: "app:info" }, { lando: "fatal:cmd" }],
    });
    const event = PostStartEvent.make({
      scope: "app",
      app: { kind: "user", id: plan.id, root: plan.root },
      plan,
      timestamp: DateTime.makeUnsafe("2026-08-16T00:00:00Z"),
    });
    // When
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* publishAndRunPostAppEvent(plan, "post-start", event);
        return yield* events.query("message.warn");
      }).pipe(Effect.provide(eventRuntime(invocations, [], new Set(["fatal:cmd"])))),
    );
    // Then: the warning names the authored host position, not the runnable index.
    expect(observed).toMatchObject([
      {
        code: "LANDO_EVENT_STEP_FAILED",
        context: {
          app: String(plan.id),
          event: "post-start",
          error: "LandofileEventStepFailedError",
          source: "host",
          index: "1",
        },
      },
    ]);
  });

  test("skips hostEvents when LANDO_HOST_EVENT=1 and still warns on post-start failure policy", async () => {
    const invocations: ToolingInvocation[] = [];
    const plan = hostPlan(
      { "post-start": [{ cmd: "echo host", service: ":host" }] },
      { skipHostEvents: true },
    );
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* runAppEvent(plan, "post-start");
        return {
          info: yield* events.query("message.info"),
          warnings: yield* events.query("message.warn"),
        };
      }).pipe(Effect.provide(eventRuntime(invocations))),
    );
    expect(observed.info.map((item) => item.body)).toEqual([
      `Skipping hostEvents because ${LANDO_HOST_EVENT_ENV}=1.`,
    ]);
    expect(invocations).toEqual([]);
    expect(observed.warnings).toEqual([]);
  });

  test("sets LANDO_HOST_EVENT=1 on host-step children without mutating process.env", async () => {
    const invocations: ToolingInvocation[] = [];
    const seen: Array<string | undefined> = [];
    const before = process.env[LANDO_HOST_EVENT_ENV];
    const plan = hostPlan({ "pre-stop": [{ cmd: "echo host", service: ":host" }] });
    const shell = {
      exec: (_command: string, options) =>
        Effect.sync(() => {
          seen.push(options?.env?.[LANDO_HOST_EVENT_ENV]);
          return { exitCode: 0, stdout: "ok", stderr: "" };
        }),
      run: (command: string) => Effect.succeed({ exitCode: 0, stdout: command, stderr: "" }),
      runScript: (path: string) => Effect.succeed({ exitCode: 0, stdout: path, stderr: "" }),
      interactive: (spec) =>
        Effect.sync(() => {
          seen.push(spec.env?.[LANDO_HOST_EVENT_ENV]);
          return { exitCode: 0 };
        }),
    } satisfies Context.Service.Shape<typeof ShellRunner>;
    await Effect.runPromise(
      runAppEvent(plan, "pre-stop").pipe(
        Effect.provide(eventRuntime(invocations)),
        Effect.provideService(ShellRunner, shell),
      ),
    );
    expect(seen).toEqual(["1"]);
    expect(process.env[LANDO_HOST_EVENT_ENV]).toBe(before);
    expect(invocations).toEqual([]);
  });

  test("does not set LANDO_HOST_EVENT on a hostEvents container step", async () => {
    const invocations: ToolingInvocation[] = [];
    const plan = hostPlan({ "post-start": [{ cmd: "echo web" }] });
    const registry = makeTestRuntimeProviderRegistry({ list: Effect.succeed([ProviderId.make("test")]) });
    const provider = await Effect.runPromise(registry.select(plan));
    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    await Effect.runPromise(
      runAppEvent(plan, "post-start").pipe(
        Effect.provide(
          Layer.mergeAll(eventRuntime(invocations), Layer.succeed(RuntimeProviderRegistry, registry)),
        ),
      ),
    );
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.env?.[LANDO_HOST_EVENT_ENV]).toBeUndefined();
  });

  test("skips when inspect reports the service is missing", async () => {
    const invocations: ToolingInvocation[] = [];
    const inspecting = {
      ...TestRuntimeProvider,
      inspect: () =>
        Effect.fail(
          new ServiceNotFoundError({
            providerId: "test",
            operation: "inspect",
            message: "no container",
            service: "web",
            remediation:
              "Add service `web` to the Landofile or correct the service name, then re-run the command.",
          }),
        ),
    };
    const plan = hostPlan({ "post-start": [{ cmd: "echo web" }] });
    const notices = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* runAppEvent(plan, "post-start");
        return yield* events.query("message.info");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            eventRuntime(invocations),
            Layer.succeed(
              RuntimeProviderRegistry,
              makeTestRuntimeProviderRegistry({
                list: Effect.succeed([ProviderId.make("test")]),
                select: () => Effect.succeed(inspecting),
              }),
            ),
          ),
        ),
      ),
    );
    expect(notices.map((notice) => notice.body)).toContain(
      "Skipped config.yml hostEvents.post-start[0]: service web is not running.",
    );
    expect(invocations).toHaveLength(0);
  });

  test("refuses a host event step recorded on another engine before inspecting it", async () => {
    const invocations: ToolingInvocation[] = [];
    const inspected: string[] = [];
    const engine = (host: string) => ({ fingerprint: host, endpoint: `unix:///${host}/podman.sock` });
    const inspecting = {
      ...TestRuntimeProvider,
      engineIdentity: engine("second"),
      inspect: () => {
        inspected.push("inspect");
        return Effect.die("A foreign engine must not be inspected.");
      },
    };
    const plan = hostPlan({ "post-start": [{ cmd: "echo web" }] });

    const error = await Effect.runPromise(
      Effect.flip(
        runAppEvent(plan, "post-start").pipe(
          Effect.provide(
            Layer.mergeAll(
              eventRuntime(invocations),
              Layer.succeed(
                RuntimeProviderRegistry,
                makeTestRuntimeProviderRegistry({
                  readAppliedPlanStrict: () => Effect.succeed({ ...plan, engineIdentity: engine("first") }),
                  select: () => Effect.succeed(inspecting),
                }),
              ),
            ),
          ),
        ),
      ),
    );

    expect(error._tag).toBe("LandofileEventStepFailedError");
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect(error.outputTail).toContain("unix:///first/podman.sock");
    expect(error.remediation).toContain("lando destroy --provider=test --keep-data --yes");
    expect(inspected).toEqual([]);
    expect(invocations).toEqual([]);
  });

  test("redacts registered and invocation secrets when inspect fails instead of skipping", async () => {
    // Given
    const secret = "host-inspect-secret-1237";
    const invocations: ToolingInvocation[] = [];
    const inspecting = {
      ...TestRuntimeProvider,
      inspect: () =>
        Effect.fail(
          new ProviderInternalError({
            providerId: "test",
            operation: "inspect",
            message: `inspect exploded: ${secret} and inspect-fixture-51833`,
            remediation:
              "Re-run the command after checking `test` logs for the `inspect` failure; if it persists, report the error with that operation name.",
          }),
        ),
    };
    const plan = hostPlan({ "post-start": [{ cmd: "echo web" }] });
    // When
    const error = await Effect.runPromise(
      Effect.flip(
        Effect.andThen(
          Effect.flatMap(RedactionService, (service) => service.registerValues([secret])),
          runAppEvent(plan, "post-start"),
        ).pipe(
          Effect.provideService(HostEnvironment, { DEPLOY_TOKEN: "inspect-fixture-51833" }),
          Effect.provide(
            Layer.mergeAll(
              eventRuntime(invocations),
              Layer.succeed(
                RuntimeProviderRegistry,
                makeTestRuntimeProviderRegistry({
                  list: Effect.succeed([ProviderId.make("test")]),
                  select: () => Effect.succeed(inspecting),
                }),
              ),
            ),
          ),
        ),
      ),
    );
    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect(error.message).toContain("config.yml hostEvents.post-start[0]");
    expect(error.outputTail).toContain("inspect exploded");
    expect(error.outputTail).toContain("[redacted]");
    expect(error.outputTail).not.toContain(secret);
    expect(error.outputTail).not.toContain("inspect-fixture-51833");
    expect(invocations).toHaveLength(0);
  });

  test("reports project compile failures separately from preceding host steps", async () => {
    // Given
    const invocations: ToolingInvocation[] = [];
    const plan = withEventsPlan(
      eventPlan(),
      compileEffectiveEvents({
        hostEvents: { "pre-start": [{ cmd: "echo host", service: ":host" }] },
        landofile: { events: { "pre-start": [{ for: { sources: true }, task: "scan" }] } },
      }),
    );
    // When
    const error = await Effect.runPromise(
      Effect.flip(runAppEvent(plan, "pre-start").pipe(Effect.provide(eventRuntime(invocations)))),
    );
    // Then
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect(error.message).toBe(
      "Event pre-start step 1 did not run: The sources selector is unavailable for root event tooling steps.",
    );
    expect(error).not.toHaveProperty("exitCode");
    expect(error.remediation).not.toContain("config.yml");
    expect(invocations).toEqual([]);
  });

  test.each(["created", "dead", "paused"] as const)("skips a %s container", async (status) => {
    const invocations: ToolingInvocation[] = [];
    const inspecting = {
      ...TestRuntimeProvider,
      inspect: () =>
        Effect.succeed({
          app: AppId.make("event-reentry"),
          service: ServiceName.make("web"),
          providerId: ProviderId.make("test"),
          status,
          publications: { status: "unknown" as const },
        }),
    };
    const plan = hostPlan({ "post-start": [{ cmd: "echo web" }] });
    const notices = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* runAppEvent(plan, "post-start");
        return yield* events.query("message.info");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            eventRuntime(invocations),
            Layer.succeed(
              RuntimeProviderRegistry,
              makeTestRuntimeProviderRegistry({
                list: Effect.succeed([ProviderId.make("test")]),
                select: () => Effect.succeed(inspecting),
              }),
            ),
          ),
        ),
      ),
    );
    expect(notices.map((notice) => notice.body)).toContain(
      `Skipped config.yml hostEvents.post-start[0]: service web is ${status}.`,
    );
    expect(invocations).toHaveLength(0);
  });
});

import { testEnvironmentResolverLayerFor } from "../environment-values.ts";

describe("scoped start events", () => {
  const service = (name: string) => ({
    name: ServiceName.make(name),
    type: "test",
    provider: ProviderId.make("test"),
    image: "alpine:3",
    mounts: [],
    environment: {},
    processUser: { source: "image" as const },
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: eventPlan().metadata,
    extensions: {},
  });
  const twoServicePlan = (
    landofileEvents: NonNullable<Parameters<typeof compileEffectiveEvents>[0]["landofile"]["events"]>,
    hostEvents: HostEvents = {},
  ) =>
    withEventsPlan(
      {
        ...eventPlan(),
        primaryService: ServiceName.make("worker"),
        services: { web: service("web"), worker: service("worker") },
      },
      compileEffectiveEvents({
        landofile: { events: landofileEvents },
        hostEvents,
        services: { web: {}, worker: {} },
        primary: "worker",
      }),
    );
  const runPostStart = (
    plan: ReturnType<typeof twoServicePlan>,
    statuses: Readonly<Record<string, "running" | "exited">>,
    services?: ReadonlyArray<string>,
  ) => {
    const invocations: ToolingInvocation[] = [];
    const inspecting = {
      ...TestRuntimeProvider,
      inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
        Effect.succeed({
          app: plan.id,
          service: target.service,
          providerId: ProviderId.make("test"),
          publications: { status: "unknown" as const },
          status: statuses[String(target.service)] ?? ("running" as const),
        }),
    };
    const event = PostStartEvent.make({
      scope: "app",
      app: { kind: "user", id: plan.id, root: plan.root },
      plan,
      timestamp: DateTime.makeUnsafe("2026-08-16T00:00:00Z"),
      ...(services === undefined ? {} : { services: services.map((name) => ServiceName.make(name)) }),
    });
    return Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* runAppEvent(plan, "post-start", event);
        const notices = yield* events.query("message.info");
        return { notices: notices.map((notice) => notice.body), invocations };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            eventRuntime(invocations),
            Layer.succeed(
              RuntimeProviderRegistry,
              makeTestRuntimeProviderRegistry({
                list: Effect.succeed([ProviderId.make("test")]),
                select: () => Effect.succeed(inspecting),
              }),
            ),
          ),
        ),
      ),
    );
  };

  test.each([
    ["explicit", { cmd: "echo worker", service: "worker" }],
    ["default", "echo worker"],
  ] as const)("skips a project step when its %s service is stopped outside the scope", async (_, step) => {
    const plan = twoServicePlan({ "post-start": [step] });
    const result = await runPostStart(plan, { worker: "exited" }, ["web"]);
    expect(result.notices).toContain("Skipped events.post-start[0]: service worker is not running.");
    expect(result.invocations).toHaveLength(0);
  });

  test.each([
    ["in the scope", { worker: "exited" }, ["web", "worker"]],
    ["running outside the scope", { worker: "running" }, ["web"]],
    ["unscoped", { worker: "exited" }, undefined],
  ] as const)("runs a project step whose target is %s", async (_case, statuses, services) => {
    const plan = twoServicePlan({ "post-start": [{ cmd: "echo worker", service: "worker" }] });
    const result = await runPostStart(plan, statuses, services);
    expect(result.notices.some((body) => body.startsWith("Skipped"))).toBe(false);
    expect(result.invocations).toHaveLength(1);
  });

  test("a scoped lifecycle command says the app has no such service instead of that it is stopped", async () => {
    const plan = twoServicePlan({ "post-start": [{ cmd: "echo worker", service: "wrker" }] });
    const result = await runPostStart(plan, { wrker: "exited" }, ["web"]);
    expect(result.notices).toContain(
      'Skipped events.post-start[0]: this app has no service wrker. Did you mean "worker"? Change events.post-start[0].service to one of: web, worker.',
    );
    expect(result.invocations).toHaveLength(0);
  });

  test("keeps the host-step location and status for a stopped host step outside the scope", async () => {
    const plan = twoServicePlan({}, { "post-start": [{ cmd: "echo worker", service: "worker" }] });
    const result = await runPostStart(plan, { worker: "exited" }, ["web"]);
    expect(result.notices).toContain(
      "Skipped config.yml hostEvents.post-start[0]: service worker is exited.",
    );
    expect(result.invocations).toHaveLength(0);
  });
});

describe("events that run while a service may be down", () => {
  const service = (name: string) => ({
    name: ServiceName.make(name),
    type: "test",
    provider: ProviderId.make("test"),
    image: "alpine:3",
    mounts: [],
    environment: {},
    processUser: { source: "image" as const },
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: eventPlan().metadata,
    extensions: {},
  });
  const appWith = (
    landofileEvents: NonNullable<Parameters<typeof compileEffectiveEvents>[0]["landofile"]["events"]>,
  ) =>
    withEventsPlan(
      {
        ...eventPlan(),
        primaryService: ServiceName.make("web"),
        services: { web: service("web"), worker: service("worker") },
      },
      compileEffectiveEvents({
        landofile: { events: landofileEvents },
        hostEvents: {},
        services: { web: {}, worker: {} },
        primary: "web",
      }),
    );
  const registry = (plan: AppPlan, statuses: Readonly<Record<string, "running" | "exited">>) =>
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("test")]),
        select: () =>
          Effect.succeed({
            ...TestRuntimeProvider,
            inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
              Effect.succeed({
                app: plan.id,
                service: target.service,
                providerId: ProviderId.make("test"),
                publications: { status: "unknown" as const },
                status: statuses[String(target.service)] ?? ("running" as const),
              }),
          }),
      }),
    );
  const idleRefusal = (invocation: ToolingInvocation) =>
    new ServiceExecError({
      providerId: ProviderId.make("test"),
      operation: "exec",
      service: invocation.service ?? "web",
      message: `Service ${invocation.service ?? "web"} is not running.`,
      details: { containerState: "exited" },
      remediation: "Run `lando start`, then retry.",
    });

  test.each(["pre-stop", "pre-restart", "pre-rebuild", "pre-destroy"] as const)(
    "%s skips a container step whose service is down with a warning and runs the others",
    async (event) => {
      // Given
      const plan = appWith({
        [event]: [
          { cmd: "backup", service: "worker" },
          { cmd: "echo web", service: "web" },
        ],
      });
      const invocations: ToolingInvocation[] = [];
      // When
      const warnings = await Effect.runPromise(
        Effect.gen(function* () {
          const events = yield* EventService;
          yield* runAppEvent(plan, event);
          return yield* events.query("message.warn");
        }).pipe(
          Effect.provide(Layer.mergeAll(eventRuntime(invocations), registry(plan, { worker: "exited" }))),
        ),
      );
      // Then
      expect(warnings).toMatchObject([
        {
          code: "LANDO_EVENT_STEP_SKIPPED",
          body: `Skipped events.${event}[0]: service worker is not running (exited).`,
          remediation:
            'Run `lando start -s worker` first when this step must run, or set service: ":host" on it.',
          context: { app: String(plan.id), event, index: "0", service: "worker", status: "exited" },
        },
      ]);
      expect(invocations.map((invocation) => invocation.service)).toEqual(["web"]);
    },
  );

  const unselectable = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("test")]),
      select: () => Effect.die("a service the app does not have needs no provider"),
    }),
  );

  test.each(["pre-stop", "pre-restart", "pre-rebuild", "pre-destroy"] as const)(
    "%s skips a step whose service the app does not have, says so, and never suggests starting it",
    async (event) => {
      const plan = appWith({ [event]: [{ cmd: "backup", service: "wrker" }] });
      const invocations: ToolingInvocation[] = [];
      const warnings = await Effect.runPromise(
        Effect.gen(function* () {
          const events = yield* EventService;
          yield* runAppEvent(plan, event);
          return yield* events.query("message.warn");
        }).pipe(Effect.provide(Layer.mergeAll(eventRuntime(invocations), unselectable))),
      );
      expect(warnings).toMatchObject([
        {
          code: "LANDO_EVENT_STEP_SKIPPED",
          body: `Skipped events.${event}[0]: this app has no service wrker.`,
          remediation: `Did you mean "worker"? Change events.${event}[0].service to one of: web, worker.`,
          context: { event, index: "0", service: "wrker", status: "unknown-service" },
        },
      ]);
      expect(invocations).toEqual([]);
    },
  );

  /** Runs an authored event against a runtime where `worker` may be down. */
  const runAuthored = async (
    event: "pre-stop" | "pre-destroy" | "pre-start",
    step: Exclude<NonNullable<Parameters<typeof compileAuthoredEventPlan>[1][typeof event]>[number], string>,
    options: { readonly down?: boolean; readonly payload?: Readonly<Record<string, unknown>> } = {},
  ) => {
    const plan = await compileAuthoredEventPlan(appWith({}), { [event]: [step] });
    const invocations: ToolingInvocation[] = [];
    const run = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        const exit = yield* Effect.exit(runAppEvent(plan, event, options.payload ?? {}));
        return {
          failure: Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
          warnings: (yield* events.query("message.warn")).map(({ body, remediation }) => ({
            body,
            remediation,
          })),
          notices: (yield* events.query("message.info")).map(({ body }) => body),
        };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            eventRuntime(invocations),
            registry(plan, options.down === true ? { worker: "exited" } : {}),
          ),
        ),
      ),
    );
    return { ...run, ran: invocations.map(({ service }) => service) };
  };

  describe.each(["pre-stop", "pre-destroy"] as const)("%s with a templated service", (event) => {
    const step = { cmd: "backup", service: "{{ event.target }}" };

    test("runs in the service the template names", async () => {
      const run = await runAuthored(event, step, { payload: { target: "worker" } });
      expect(run).toEqual({ failure: undefined, warnings: [], notices: [], ran: ["worker"] });
    });

    test("runs in the service a comparison with the event's time picks", async () => {
      const run = await runAuthored(
        event,
        { cmd: "backup", service: "{{ event.timestamp > '2020' ? 'worker' : 'web' }}" },
        { payload: { timestamp: DateTime.makeUnsafe("2026-08-16T01:02:03.456Z") } },
      );
      expect(run).toEqual({ failure: undefined, warnings: [], notices: [], ran: ["worker"] });
    });

    test("is skipped by its resolved name when that service is down", async () => {
      const run = await runAuthored(event, step, { payload: { target: "worker" }, down: true });
      expect(run.ran).toEqual([]);
      expect(run.warnings).toEqual([
        {
          body: `Skipped events.${event}[0]: service worker is not running (exited).`,
          remediation:
            'Run `lando start -s worker` first when this step must run, or set service: ":host" on it.',
        },
      ]);
    });

    test("is skipped when that service is down and only the run can evaluate its condition", async () => {
      const run = await runAuthored(
        event,
        { ...step, if: "{{ default(services.web.url, '') != '' }}" },
        { payload: { target: "worker" }, down: true },
      );
      expect(run.failure).toBeUndefined();
      expect(run.ran).toEqual([]);
      expect(run.warnings.map(({ body }) => body)).toEqual([
        `Skipped events.${event}[0]: service worker is not running (exited).`,
      ]);
    });

    test("is skipped as missing when the app has no such service", async () => {
      const run = await runAuthored(event, step, { payload: { target: "wrker" } });
      expect(run.failure).toBeUndefined();
      expect(run.ran).toEqual([]);
      expect(run.warnings).toEqual([
        {
          body: `Skipped events.${event}[0]: this app has no service wrker.`,
          remediation: `Did you mean "worker"? Change the expression at events.${event}[0].service to select one of: web, worker.`,
        },
      ]);
    });

    test("is skipped whole when an item names the host, so the app can still come down", async () => {
      const looped = {
        ...step,
        for: ["web", "{{ event.target }}"],
        service: "{{ item }}",
        ignoreError: true,
      };
      const run = await runAuthored(event, looped, { payload: { target: ":host" } });
      expect(run).toEqual({
        failure: undefined,
        ran: [],
        notices: [],
        warnings: [
          {
            body: expect.stringContaining(
              `Skipped events.${event}[0]: Lando can't use its \`service\`. events.${event}[0].service: An expression`,
            ),
            remediation: expect.stringContaining('Write `service: ":host"` as text'),
          },
        ],
      });
    });

    test("is skipped with the reason when Lando can't tell which service it runs in", async () => {
      const run = await runAuthored(event, step);
      expect(run).toEqual({
        failure: undefined,
        ran: [],
        notices: [],
        warnings: [
          {
            body: `Skipped events.${event}[0]: Lando can't use its \`service\`. event.target is not available.`,
            remediation: `Change events.${event}[0].service to one of: web, worker, ":host", or to an expression Lando can resolve when ${event} runs.`,
          },
        ],
      });
    });

    test("skips only the loop items whose service can't be resolved", async () => {
      const run = await runAuthored(event, {
        cmd: "backup",
        service: "{{ item == 'bad' ? event.target : item }}",
        for: ["bad", "web", "bad", "worker"],
      });
      expect(run.failure).toBeUndefined();
      expect(run.ran).toEqual(["web", "worker"]);
      expect(run.warnings.map(({ body }) => body)).toEqual([
        `Skipped part of events.${event}[0]: Lando can't use its \`service\`. event.target is not available.`,
      ]);
    });

    test("is skipped whole when its items can't be resolved", async () => {
      const run = await runAuthored(event, {
        cmd: "backup",
        service: "{{ item }}",
        for: ["{{ event.target }}", "web"],
      });
      expect(run.failure).toBeUndefined();
      expect(run.ran).toEqual([]);
      expect(run.warnings).toEqual([
        {
          body: `Skipped events.${event}[0]: Lando can't use its \`service\`. event.target is not available.`,
          remediation: `Change events.${event}[0].for to values Lando can resolve when ${event} runs.`,
        },
      ]);
    });

    test("says nothing about a service its own condition keeps it from needing", async () => {
      const run = await runAuthored(
        event,
        { ...step, if: "{{ event.scope == 'service' }}" },
        { payload: { scope: "app" } },
      );
      expect(run).toEqual({ failure: undefined, warnings: [], notices: [], ran: [] });
    });

    test("skips only the loop items whose service cannot run the step", async () => {
      const run = await runAuthored(
        event,
        { cmd: "backup", service: "{{ item }}", for: ["worker", "web", "wbe", "worker"] },
        { down: true },
      );
      expect(run.failure).toBeUndefined();
      expect(run.ran).toEqual(["web"]);
      expect(run.warnings.map(({ body }) => body)).toEqual([
        `Skipped part of events.${event}[0]: service worker is not running (exited).`,
        `Skipped part of events.${event}[0]: this app has no service wbe.`,
      ]);
    });
  });

  test.each([
    ["worker", ["worker"], []],
    ["down", [], ["Skipped events.pre-start[0]: service worker is not running."]],
  ] as const)(
    "a selected pre-start resolves an unselected templated service (%s)",
    async (state, ran, notices) => {
      const run = await runAuthored(
        "pre-start",
        { cmd: "warm", service: "{{ event.target }}" },
        { payload: { target: "worker", services: ["web"] }, down: state === "down" },
      );
      expect(run).toMatchObject({ failure: undefined, ran, notices });
    },
  );

  test.each([
    ["the whole app", {}],
    ["selected services", { services: ["web"] }],
  ])("pre-start of %s still fails a step whose service cannot be resolved", async (_, payload) => {
    const run = await runAuthored("pre-start", { cmd: "warm", service: "{{ event.target }}" }, { payload });
    expect(run.warnings).toEqual([]);
    expect(run.ran).toEqual([]);
    expect(run.failure).toMatchObject({
      _tag: "LandofileEventStepFailedError",
      event: "pre-start",
      message: expect.stringContaining("event.target is not available."),
    });
  });

  test("pre-stop runs a container step whose service is running", async () => {
    const plan = appWith({ "pre-stop": [{ cmd: "backup", service: "worker" }] });
    const invocations: ToolingInvocation[] = [];
    await Effect.runPromise(
      runAppEvent(plan, "pre-stop").pipe(
        Effect.provide(Layer.mergeAll(eventRuntime(invocations), registry(plan, {}))),
      ),
    );
    expect(invocations.map((invocation) => invocation.service)).toEqual(["worker"]);
  });

  test("post-start does not inspect or skip a step whose service is down", async () => {
    const plan = appWith({ "post-start": [{ cmd: "warm", service: "worker" }] });
    const invocations: ToolingInvocation[] = [];
    await Effect.runPromise(
      runAppEvent(plan, "post-start").pipe(
        Effect.provide(Layer.mergeAll(eventRuntime(invocations), registry(plan, { worker: "exited" }))),
      ),
    );
    expect(invocations.map((invocation) => invocation.service)).toEqual(["worker"]);
  });

  test.each([
    ["an explicit", { cmd: "composer install", service: "web" }],
    ["a bare", "composer install"],
  ] as const)(
    "%s pre-start container step refused as not running names where the step belongs, not lando start",
    async (_, step) => {
      const plan = appWith({ "pre-start": [step] });
      const result = await Effect.runPromise(
        runAppEvent(plan, "pre-start").pipe(
          Effect.provideService(
            ToolingEngine,
            ToolingEngine.of({ id: "test", run: (invocation) => Effect.fail(idleRefusal(invocation)) }),
          ),
          Effect.provide(eventRuntime([])),
          Effect.flip,
        ),
      );
      expect(result).toBeInstanceOf(LandofileEventStepFailedError);
      expect(result.remediation).toBe(
        'Fix pre-start step 1, then rerun the lifecycle command. Set ephemeral: true to run it in a one-off container of web before the service starts, move it to services.web.build.app to run it once in each new container or to post-start to run it on every start, or set service: ":host" to run it on the host.',
      );
    },
  );

  test.each([
    ["an explicit", { cmd: "cleanup", service: "web" }],
    ["a bare", "cleanup"],
  ] as const)("%s post-stop container step warns with where the step belongs", async (_, step) => {
    const plan = appWith({ "post-stop": [step] });
    const warnings = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* runPostAppEvent(plan, "post-stop");
        return yield* events.query("message.warn");
      }).pipe(
        Effect.provideService(
          ToolingEngine,
          ToolingEngine.of({ id: "test", run: (invocation) => Effect.fail(idleRefusal(invocation)) }),
        ),
        Effect.provide(eventRuntime([])),
      ),
    );
    expect(warnings).toMatchObject([
      {
        code: "LANDO_EVENT_STEP_FAILED",
        remediation:
          'Fix post-stop step 1, then rerun the lifecycle command. Set ephemeral: true to run it in a one-off container of web, move it to pre-stop, or set service: ":host" to run it on the host.',
      },
    ]);
  });
});

describe("ephemeral event steps", () => {
  const metadata = eventPlan().metadata;
  const web = {
    name: ServiceName.make("web"),
    type: "test",
    provider: ProviderId.make("test"),
    image: "alpine:3",
    mounts: [
      {
        type: "bind" as const,
        source: "/tmp/ephemeral-app",
        target: PortablePath.make("/app"),
        readOnly: false,
        realization: "accelerated" as const,
        mountKey: "app-mount",
      },
    ],
    environment: {},
    processUser: { source: "image" as const },
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata,
    extensions: {},
  };
  const appWith = (
    landofileEvents: NonNullable<Parameters<typeof compileEffectiveEvents>[0]["landofile"]["events"]>,
  ) =>
    withEventsPlan(
      {
        ...eventPlan(),
        primaryService: ServiceName.make("web"),
        services: { web, worker: { ...web, name: ServiceName.make("worker"), mounts: [] } },
      },
      compileEffectiveEvents({
        landofile: { events: landofileEvents },
        hostEvents: {},
        services: { web: {}, worker: {} },
        primary: "web",
      }),
    );
  interface OneOff {
    readonly target: EphemeralServiceTarget;
    readonly command: CommandSpec;
  }
  const harness = (
    options: {
      readonly exitCode?: number;
      readonly capable?: boolean;
      /** What the provider reports instead of running the one-off. */
      readonly refusal?: ProviderError;
      /** Services the runtime reports as exited. */
      readonly down?: ReadonlyArray<string>;
    } = {},
  ) => {
    const oneOffs: OneOff[] = [];
    const built: string[][] = [];
    const execs: ToolingInvocation[] = [];
    /** Physical-volume locks held while each one-off ran. */
    const heldLocks: string[][] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, ephemeralServiceRun: options.capable ?? true },
      inspect: (target) =>
        Effect.succeed({
          app: target.app,
          service: target.service,
          providerId: ProviderId.make("test"),
          publications: { status: "unknown" as const },
          status: options.down?.includes(String(target.service)) === true ? "exited" : "running",
        }),
      runEphemeralService: (target, command) =>
        Stream.unwrap(
          Effect.map(heldVolumeLocks, (held) => {
            oneOffs.push({ target, command });
            heldLocks.push([...held.keys()]);
            if (options.refusal !== undefined) return Stream.fail(options.refusal);
            return Stream.make<ReadonlyArray<ExecChunk>>(
              { kind: "stdout", chunk: new TextEncoder().encode("ran") },
              { exitCode: options.exitCode ?? 0 },
            );
          }),
        ),
    };
    const layer = Layer.mergeAll(
      eventRuntime(execs),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("test")]),
          select: () => Effect.succeed(provider),
        }),
      ),
      Layer.succeed(
        BuildOrchestrator,
        BuildOrchestrator.of({
          build: (plan) =>
            Effect.sync(() => {
              built.push(Object.keys(plan.services));
              return {
                plan: {
                  ...plan,
                  services: Object.fromEntries(
                    Object.values(plan.services).map((service) => [
                      service.name,
                      { ...service, artifact: { kind: "ref" as const, ref: `built/${service.name}` } },
                    ]),
                  ),
                },
                artifacts: new Map(),
              };
            }),
          buildApp: () => Effect.void,
        }),
      ),
      Layer.succeed(HostMountPoints, HostMountPoints.of({ prepare: () => Effect.void })),
      makeTestStateStore().layer,
    );
    return { oneOffs, built, execs, heldLocks, layer };
  };

  test("a pre-start step runs in a one-off copy of its built service, with the host files, and never execs", async () => {
    // Given: the app is not running, and its file-synced app mount is empty until the first sync.
    const plan = appWith({ "pre-start": [{ cmd: "composer install", service: "web", ephemeral: true }] });
    const run = harness();
    // When
    await Effect.runPromise(runAppEvent(plan, "pre-start").pipe(Effect.provide(run.layer)));
    // Then
    expect(run.execs).toEqual([]);
    expect(run.built).toEqual([["web"]]);
    expect(run.oneOffs).toHaveLength(1);
    const [oneOff] = run.oneOffs;
    expect(oneOff?.target.service).toBe(ServiceName.make("web"));
    expect(oneOff?.target.plan.services[ServiceName.make("web")]).toMatchObject({
      artifact: { kind: "ref", ref: "built/web" },
      mounts: [{ type: "bind", source: "/tmp/ephemeral-app", target: "/app", realization: "passthrough" }],
    });
    expect(oneOff?.command.command).toEqual(["sh", "-c", "composer install", "lando-tooling"]);
  });

  test("a pre-start one-off holds the physical lock of each volume its service mounts", async () => {
    // Given: web mounts the app's data volume, which the first start has not created yet.
    const store = { name: "event-reentry_data", scope: "app" as const, kind: "data" as const };
    const mounted = appWith({ "pre-start": [{ cmd: "composer install", service: "web", ephemeral: true }] });
    const plan = {
      ...mounted,
      stores: [store],
      services: {
        ...mounted.services,
        web: {
          ...web,
          mounts: [
            ...web.mounts,
            {
              type: "volume" as const,
              store: store.name,
              target: PortablePath.make("/data"),
              readOnly: false,
            },
          ],
        },
      },
    };
    const run = harness();
    // When
    await Effect.runPromise(runAppEvent(plan, "pre-start").pipe(Effect.provide(run.layer)));
    // Then
    expect(run.heldLocks).toHaveLength(1);
    expect(run.heldLocks[0]).toHaveLength(1);
    expect(run.heldLocks[0]?.[0]).toContain(store.name);
  });

  test("a bare ephemeral step copies the primary service", async () => {
    const plan = appWith({ "post-stop": [{ cmd: "cleanup", ephemeral: true }] });
    const run = harness();
    await Effect.runPromise(runPostAppEvent(plan, "post-stop").pipe(Effect.provide(run.layer)));
    expect(run.oneOffs.map((oneOff) => oneOff.target.service)).toEqual([ServiceName.make("web")]);
    expect(run.execs).toEqual([]);
  });

  test("a non-zero exit fails the step like an exec step does", async () => {
    const plan = appWith({ "pre-start": [{ cmd: "false", service: "worker", ephemeral: true }] });
    const run = harness({ exitCode: 4 });
    const error = await Effect.runPromise(
      runAppEvent(plan, "pre-start").pipe(Effect.provide(run.layer), Effect.flip),
    );
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    expect(error).toMatchObject({ event: "pre-start", index: 0, exitCode: 4, service: "worker" });
  });

  test("a step that cannot get a secret says which one, how to supply it, and that it did not run", async () => {
    const plan = appWith({ "pre-start": [{ cmd: "composer install", service: "web", ephemeral: true }] });
    const refusal = new SecretNotFoundError({
      secret: "composer_auth",
      message: "Secret composer_auth reads ./auth.json, which does not exist.",
      remediation: "Create ./auth.json on this machine.",
    });
    const error = await Effect.runPromise(
      runAppEvent(plan, "pre-start").pipe(Effect.provide(harness({ refusal }).layer), Effect.flip),
    );
    expect(error).toMatchObject({
      _tag: "LandofileEventStepFailedError",
      message:
        "Event pre-start step 1 did not run: Secret composer_auth reads ./auth.json, which does not exist.",
      outputTail: "",
      remediation: "Create ./auth.json on this machine.",
      cause: { _tag: "SecretNotFoundError", secret: "composer_auth" },
    });
    expect(error).not.toHaveProperty("exitCode");
  });

  test("a provider without one-off service containers fails the step with a capability error", async () => {
    const plan = appWith({ "pre-start": [{ cmd: "composer install", ephemeral: true }] });
    const run = harness({ capable: false });
    const error = await Effect.runPromise(
      runAppEvent(plan, "pre-start").pipe(Effect.provide(run.layer), Effect.flip),
    );
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    expect(run.oneOffs).toEqual([]);
    expect(error.remediation).toContain("Choose a provider that runs one-off service containers");
  });

  test("an ephemeral pre-stop step runs although its service is down, and is not skipped", async () => {
    const plan = appWith({ "pre-stop": [{ cmd: "backup", service: "worker", ephemeral: true }] });
    const run = harness({ down: ["worker"] });
    const warnings = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* runAppEvent(plan, "pre-stop");
        return yield* events.query("message.warn");
      }).pipe(Effect.provide(run.layer)),
    );
    expect(warnings).toEqual([]);
    expect(run.oneOffs.map((oneOff) => oneOff.target.service)).toEqual([ServiceName.make("worker")]);
  });

  test.each(["pre-stop", "pre-restart", "pre-rebuild", "pre-destroy"] as const)(
    "an ephemeral %s step whose service the app does not have is skipped, not failed",
    async (event) => {
      const plan = appWith({
        [event]: [
          { cmd: "backup", service: "wrker", ephemeral: true },
          { cmd: "backup", service: "worker", ephemeral: true },
        ],
      });
      const run = harness();
      const warnings = await Effect.runPromise(
        Effect.gen(function* () {
          const events = yield* EventService;
          yield* runAppEvent(plan, event);
          return yield* events.query("message.warn");
        }).pipe(Effect.provide(run.layer)),
      );
      expect(warnings).toMatchObject([
        {
          code: "LANDO_EVENT_STEP_SKIPPED",
          body: `Skipped events.${event}[0]: this app has no service wrker.`,
          remediation: `Did you mean "worker"? Change events.${event}[0].service to one of: web, worker.`,
        },
      ]);
      expect(run.oneOffs.map((oneOff) => oneOff.target.service)).toEqual([ServiceName.make("worker")]);
    },
  );

  test.each(["pre-start", "post-start", "pre-restart", "post-restart"] as const)(
    "a selected %s runs an ephemeral step whose service is down and not selected",
    async (event) => {
      const plan = appWith({ [event]: [{ cmd: "composer install", service: "worker", ephemeral: true }] });
      const run = harness({ down: ["worker"] });
      const notices = await Effect.runPromise(
        Effect.gen(function* () {
          const events = yield* EventService;
          yield* runAppEvent(plan, event, { services: ["web"] });
          return yield* events.query("message.info");
        }).pipe(Effect.provide(run.layer)),
      );
      expect(run.oneOffs.map((oneOff) => oneOff.target.service)).toEqual([ServiceName.make("worker")]);
      expect(notices.filter(({ body }) => body.startsWith("Skipped"))).toEqual([]);
    },
  );

  test("an ephemeral step skips the idle-target start task brackets pass, so its down service stays stopped", async () => {
    const plan = appWith({ "pre-start": [{ cmd: "check", service: "worker", ephemeral: true }] });
    const run = harness({ down: ["worker"] });
    const prepared: string[] = [];
    await Effect.runPromise(
      runAppEvent(plan, "pre-start", undefined, {
        prepareContainerStep: (_provider, step) =>
          Effect.sync(() => {
            prepared.push(String(step.service));
            return { refreshed: false, started: [], parked: [], inconclusive: false };
          }),
      }).pipe(Effect.provide(run.layer)),
    );
    expect(prepared).toEqual([]);
    expect(run.oneOffs.map((oneOff) => oneOff.target.service)).toEqual([ServiceName.make("worker")]);
  });

  test("destroy skips an ephemeral post-stop step with a coded warning, since it removed the service", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-skip-ephemeral-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const plan = {
      ...appWith({
        "post-stop": [
          { cmd: "cleanup", service: "web", ephemeral: true },
          { cmd: "echo done", service: ":host" },
        ],
      }),
      root: AbsolutePath.make(root),
    };
    const run = harness();
    const warnings = await Effect.runPromise(
      withFixtureProcess(
        Effect.gen(function* () {
          const events = yield* EventService;
          yield* runPostAppEvent(yield* skipEphemeralSteps(plan, "post-stop", {}), "post-stop");
          return yield* events.query("message.warn");
        }).pipe(
          Effect.provide(Layer.mergeAll(run.layer, hostShellRunnerLayer, approvedToolingFixture(root))),
        ),
        (argv) => {
          expect(argv.join(" ")).toContain("echo done");
          return { stdout: "done" };
        },
      ),
    );
    expect(run.oneOffs).toEqual([]);
    expect(warnings).toMatchObject([
      {
        code: "LANDO_EVENT_STEP_SKIPPED",
        context: { app: String(plan.id), event: "post-stop", index: "0", service: "web", status: "removed" },
      },
    ]);
  });

  test("destroy names the services a templated ephemeral post-stop step resolves to", async () => {
    const ephemeral = { cmd: "cleanup", ephemeral: true };
    const plan = await compileAuthoredEventPlan(appWith({}), {
      "post-stop": [
        { ...ephemeral, service: "{{ event.target }}" },
        { ...ephemeral, service: "{{ item }}", for: ["web", "worker", "web"] },
        { ...ephemeral, service: "{{ event.nope }}" },
        { ...ephemeral, service: "{{ event.nope }}", if: "{{ event.target == 'web' }}" },
      ],
    });
    const { skipped, warnings } = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        const skipped = yield* skipEphemeralSteps(plan, "post-stop", { target: "worker" });
        return { skipped, warnings: yield* events.query("message.warn") };
      }).pipe(Effect.provide(harness().layer)),
    );
    const line = (index: number, of: string) =>
      `Skipped events.post-stop[${index}]: lando destroy removed its service, so no one-off container${of} can run it.`;
    expect(warnings.map(({ body, context }) => [body, context?.service])).toEqual([
      [line(0, " of worker"), "worker"],
      [line(1, " of web"), "web"],
      [line(1, " of worker"), "worker"],
      [line(2, ""), ""],
    ]);
    expect(skipped.events?.["post-stop"]?.map(({ status }) => status)).toEqual(Array(4).fill("skipped"));
  });
});

describe("ephemeral event steps with the app runtime", () => {
  interface AgentRun {
    readonly event: "pre-start" | "pre-destroy" | "post-stop" | "pre-deploy";
    /** Every service's observed state; `exited` means the app is stopped. */
    readonly status?: "running" | "exited";
    /** Run a `pre-start` step inside a launch that then fails before or after adopting relays. */
    readonly launch?: "fails-before-adopting" | "fails-after-adopting";
    readonly hostProxy?: true;
    readonly gpg?: true;
    readonly hold?: "current" | "superseded";
  }
  // Runs one ephemeral step for a web service that forwards the SSH agent (and optionally more).
  const runWithAgent = async (input: AgentRun) => {
    const root = await mkdtemp(join(tmpdir(), "ephemeral-agent-"));
    const roots = { userDataRoot: join(root, "data") };
    const proxySessionId = input.hold === "superseded" ? "replacement-proxy" : "proxy-session";
    const sshSessionId = input.hold === "superseded" ? "replacement-ssh" : "one-off-ssh";
    const socketPath = join(root, "upstream.sock");
    const server = createServer((socket) =>
      socket.once("data", () => socket.end(Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 0]))),
    );
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const planExtensions = {
      [SSH_AGENT_PLAN_EXTENSION_KEY]: { mode: "sidecar" as const },
      ...(input.gpg === undefined ? {} : { [GPG_AGENT_PLAN_EXTENSION_KEY]: { forward: true } }),
    };
    const web = {
      name: ServiceName.make("web"),
      type: "test",
      provider: ProviderId.make("test"),
      image: "alpine:3",
      mounts: [],
      environment: {},
      processUser: { source: "image" as const },
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: eventPlan().metadata,
      extensions: {
        ...planExtensions,
        ...(input.hostProxy === undefined
          ? {}
          : { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } }),
      },
    };
    const plan = withEventsPlan(
      {
        ...eventPlan(),
        root: AbsolutePath.make(root),
        primaryService: ServiceName.make("web"),
        extensions: planExtensions,
        services: { web },
      },
      compileEffectiveEvents({
        landofile: { events: { [input.event]: [{ cmd: "composer install", ephemeral: true }] } },
        hostEvents: {},
        services: { web: {} },
        primary: "web",
      }),
    );
    const targets: EphemeralServiceTarget[] = [];
    const commands: CommandSpec[] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        agentSocket: { delivery: "bind-directory" },
        ...(input.hostProxy === undefined
          ? {}
          : { hostProxy: { containerTargets: [{ os: "linux", arch: "x64" }] } }),
      },
      inspect: (target) =>
        Effect.succeed({
          app: plan.id,
          service: target.service,
          providerId: ProviderId.make("test"),
          publications: { status: "unknown" as const },
          status: input.status ?? ("exited" as const),
        }),
      runEphemeralService: (target, command) => {
        targets.push(target);
        commands.push(command);
        return Stream.make<ReadonlyArray<ExecChunk>>({ exitCode: 0 });
      },
    };
    const relaySession = (kind: "ssh" | "gpg"): AgentRelaySession => ({
      appId: plan.id,
      sessionId: kind === "ssh" ? sshSessionId : "one-off-gpg",
      kind,
      socketName: kind === "ssh" ? "agent.sock" : "S.gpg-agent",
      mount: { _tag: "bind-directory", directory: AbsolutePath.make(join(root, `relay-${kind}`)) },
      closed: Promise.resolve(),
      close: () => Promise.resolve(),
    });
    const spies = [
      spyOn(relayWorker, "startDetachedAgentRelayWorker").mockImplementation((options) =>
        (options.publish?.(relaySession("ssh")) ?? Effect.void).pipe(Effect.as(relaySession("ssh"))),
      ),
      spyOn(gpgAgentModule, "startGpgAgentSession").mockImplementation(() =>
        Effect.succeed({ session: relaySession("gpg"), keyringDir: join(root, "keyring") }),
      ),
      spyOn(composition, "resolveContainerHelper").mockReturnValue(
        Effect.succeed(stubContainerHelper("/shim")),
      ),
      spyOn(hostProxyWorker, "startDetachedHostProxyWorker").mockImplementation((options) => {
        const session = {
          appId: plan.id,
          sessionId: proxySessionId,
          reused: input.hold !== undefined,
          token: "token",
          controlToken: "control-token",
          socketPath: "/relay/container/sock",
          shimPath: "/relay/shim",
          transport: "unix-socket" as const,
          closed: Promise.resolve(),
          close: () => Promise.resolve(),
        };
        return (options.publish?.(session) ?? Effect.void).pipe(Effect.as(session));
      }),
    ];
    const cleanups: string[] = [];
    const cleanup =
      input.hold === undefined
        ? spyOn(workerCleanup, "cleanupAppWorkers").mockImplementation((_app, intent) =>
            Effect.sync(() => {
              cleanups.push(intent);
            }),
          )
        : undefined;
    const step =
      input.event === "post-stop" ? runPostAppEvent(plan, input.event) : runAppEvent(plan, input.event);
    const launched =
      input.launch === undefined
        ? step
        : withStepRelayHandoff(
            userAppRef(plan),
            step.pipe(
              Effect.andThen(input.launch === "fails-after-adopting" ? adoptStepRelays : Effect.void),
              Effect.andThen(Effect.fail("launch failed")),
            ),
          ).pipe(Effect.ignore);
    try {
      const paths = testPaths(roots);
      const records = {
        proxy: join(paths.hostProxyRunDir(plan.id, plan.root), "worker.json"),
        ssh: join(paths.agentRelayRunDir("ssh", plan.id, plan.root), "worker.json"),
      };
      if (input.hold !== undefined) {
        const shared = {
          appId: plan.id,
          appRoot: plan.root,
          providerId: plan.provider,
          pid: 2_147_483_647,
          controlToken: "fixture-control",
          configDigest: "fixture-config",
        };
        const proxy: HostProxyWorkerRecord = {
          ...shared,
          protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
          sessionId: "proxy-session",
          transport: "unix-socket",
          socketPath: join(root, "never-created.sock"),
          shimPath: join(root, "shim"),
          startedAt: "2026-10-01T00:00:00Z",
          token: "fixture-token",
        };
        const ssh: AgentRelayWorkerRecord = {
          ...shared,
          protocolVersion: AGENT_RELAY_WORKER_PROTOCOL_VERSION,
          kind: "ssh",
          sessionId: "one-off-ssh",
          controlPort: PortNumber.make(1),
          socketName: "agent.sock",
          mount: relaySession("ssh").mount,
        };
        for (const [path, record] of [
          [records.proxy, proxy],
          [records.ssh, ssh],
        ] as const) {
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          await writeFile(path, JSON.stringify(record), { mode: 0o600 });
        }
        await Effect.runPromise(
          retainAppWorkers(plan.root, [plan.id]).pipe(
            Effect.provide(pathsServiceLayer(roots)),
            Effect.provideService(PrivateFileAccessService, ownerOnlyFileAccess),
          ),
        );
        if (input.hold === "superseded") {
          await writeFile(records.proxy, JSON.stringify({ ...proxy, sessionId: proxySessionId }));
          await writeFile(records.ssh, JSON.stringify({ ...ssh, sessionId: sshSessionId }));
        }
      }
      await Effect.runPromise(
        launched.pipe(
          Effect.provide(
            Layer.mergeAll(
              eventRuntime([]),
              Layer.succeed(
                RuntimeProviderRegistry,
                makeTestRuntimeProviderRegistry({
                  list: Effect.succeed([ProviderId.make("test")]),
                  select: () => Effect.succeed(provider),
                }),
              ),
              Layer.succeed(
                BuildOrchestrator,
                BuildOrchestrator.of({
                  build: (built) => Effect.succeed({ plan: built, artifacts: new Map() }),
                  buildApp: () => Effect.void,
                }),
              ),
              Layer.succeed(HostMountPoints, HostMountPoints.of({ prepare: () => Effect.void })),
              Layer.succeed(SshService, {
                id: "sidecar",
                setup: () => Effect.void,
                getAgentSocket: (appId) => Effect.succeed({ appId, socketPath }),
              }),
              pathsServiceLayer(roots),
              hostShellRunnerLayer,
              input.gpg === undefined
                ? Layer.empty
                : Layer.mergeAll(
                    approvedAgentFixture(root).pipe(Layer.provide(makeTestStateStore().layer)),
                    Layer.succeed(LandofileService, {
                      discover: compileTestLandofile(
                        {
                          name: plan.name,
                          sshAgent: { mode: "managed" },
                          gpgAgent: { forward: true },
                        },
                        root,
                      ),
                    }),
                  ),
            ),
          ),
        ),
      );
      return {
        root,
        oneOff: targets[0]?.plan.services[ServiceName.make("web")],
        command: commands[0]?.command,
        cleanups,
        workersPresent: {
          proxy: await Bun.file(records.proxy).exists(),
          ssh: await Bun.file(records.ssh).exists(),
        },
      };
    } finally {
      for (const spy of spies) spy.mockRestore();
      cleanup?.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  };

  test.each([
    { event: "pre-destroy", hold: "current", kept: true },
    { event: "pre-destroy", hold: "superseded", kept: false },
    { event: "pre-start", launch: "fails-before-adopting", hold: "current", kept: true },
  ] as const)("$event cleanup keeps only exact worker holds ($hold)", async ({ kept, ...input }) => {
    const { oneOff, workersPresent } = await runWithAgent({ ...input, hostProxy: true });
    expect(oneOff?.environment.LANDO_HOST_PROXY_SOCKET).toBe("/run/lando/host-proxy/sock");
    expect(oneOff?.environment.SSH_AUTH_SOCK).toBe("/run/lando/ssh-agent/agent.sock");
    expect(workersPresent).toEqual({ proxy: kept, ssh: kept });
  });

  test.each(["pre-start", "post-stop"] as const)(
    "a %s one-off gets the SSH agent socket a started service would",
    async (event) => {
      const { root, oneOff } = await runWithAgent({ event });
      expect(oneOff?.environment.SSH_AUTH_SOCK).toBe("/run/lando/ssh-agent/agent.sock");
      expect(oneOff?.mounts).toContainEqual(
        expect.objectContaining({
          type: "bind",
          source: join(root, "relay-ssh"),
          target: "/run/lando/ssh-agent",
        }),
      );
    },
  );

  test("a one-off gets the host-proxy socket a started service would", async () => {
    const { oneOff } = await runWithAgent({ event: "pre-start", hostProxy: true });
    expect(oneOff?.environment.LANDO_HOST_PROXY_SOCKET).toBe("/run/lando/host-proxy/sock");
  });

  test("a one-off gets the GPG agent and seeds its GNUPGHOME before the step's command", async () => {
    const { oneOff, command } = await runWithAgent({ event: "pre-start", gpg: true });
    expect(oneOff?.environment.GNUPGHOME).toBe("/tmp/lando-gnupg");
    expect(command?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(command?.[2]).toContain('ln -sf "$LANDO_GPG_AGENT_SOCKET" "$GNUPGHOME/S.gpg-agent"');
    expect(command?.[2]).toEndWith('exec "$@"');
    expect(command?.slice(4)).toEqual(["sh", "-c", "composer install", "lando-tooling"]);
  });

  test("relays a step started for a stopped app are stopped after it, unless its launch adopts them", async () => {
    // A pre-start step hands its relays to the launch; a launch that fails first stops them.
    expect((await runWithAgent({ event: "pre-start", launch: "fails-after-adopting" })).cleanups).toEqual([]);
    expect((await runWithAgent({ event: "pre-start", launch: "fails-before-adopting" })).cleanups).toEqual([
      "stop-unretained",
    ]);
    // Without a launch to adopt them, every event stops them again.
    expect((await runWithAgent({ event: "pre-start" })).cleanups).toEqual(["stop-unretained"]);
    expect((await runWithAgent({ event: "post-stop" })).cleanups).toEqual(["stop-unretained"]);
    expect((await runWithAgent({ event: "pre-deploy" })).cleanups).toEqual(["stop-unretained"]);
    // Relays of a running app belong to its services and stay.
    expect((await runWithAgent({ event: "pre-deploy", status: "running" })).cleanups).toEqual([]);
  });
});
