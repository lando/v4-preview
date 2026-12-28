import { expect, test } from "bun:test";
import { ServiceExecError, ServiceNotFoundError, ServiceStartError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppliedAppPlan,
  type LandofileEvents,
  PortNumber,
  ServiceName,
  type ServiceRunStatus,
  type ToolingTaskShape,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { type ServiceRuntimeInfo, ShellRunner } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import { runEventToolingCommand } from "../../src/operations/event-tooling-command.ts";
import { startAppForTarget } from "../../src/operations/start.ts";
import { runTooling } from "../../src/operations/tooling.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import { attachEffectiveTooling } from "../../src/planner/effective-tooling.ts";
import { ApprovalsSettled } from "../../src/project-approval/authorize.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import * as ProviderExecToolingEngine from "../../src/services/tooling-engine.ts";
import { approvedToolingFixture } from "../_support/project-tooling-approval.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { recoveryHarness, target as recoveryTarget } from "./accelerated-start-recovery-support.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const appserver = ServiceName.make("appserver");
const cache = ServiceName.make("cache");
const worker = ServiceName.make("worker");
const dependency = { service: cache, condition: "service_started", required: true } as const;
const appPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  primaryService: appserver,
  services: {
    [appserver]: makeServicePlanFixture({ ...web, name: appserver, dependsOn: [dependency] }),
    [cache]: makeServicePlanFixture({ ...web, name: cache }),
    [worker]: makeServicePlanFixture({ ...web, name: worker, dependsOn: [dependency] }),
  },
});
const app = { kind: "user", id: appPlan.id, root: appPlan.root } as const;
const providerFailure = {
  providerId: appPlan.provider,
  service: appserver,
  remediation: "Check the container and try again.",
};
const body = { service: appserver, cmd: "install" } satisfies ToolingTaskShape;

const fixture = (
  status: ServiceRunStatus | "inspect-failed",
  /**
   * A provider failure, `command-exits`: apply succeeds, then appserver's own command stops it,
   * `replaced`: another container answers for appserver at every inspection, or `not-started`: apply
   * succeeds, but appserver's container is only created.
   */
  startFailure?: ServiceStartError | "command-exits" | "replaced" | "not-started",
  execDetails?: { readonly containerState: "absent" | "created" | "exited" | "dead" },
  initiallyParked: ReadonlyArray<ServiceName> = [],
  plannedApp: AppPlan = appPlan,
) => {
  const observed = new Map<ServiceName, ServiceRunStatus>();
  const parked = new Set<ServiceName>(initiallyParked);
  const appliedPlans: AppliedAppPlan[] = [];
  if (status !== "inspect-failed" && status !== "absent") observed.set(appserver, status);
  const applied: string[][] = [];
  const mayAsk: boolean[] = [];
  const executed: Array<{ readonly service: string; readonly user?: string }> = [];
  let inspections = 0;
  let record: AppliedAppPlan | undefined;
  const fixture = makeHarness({
    plannedApp,
    readAppliedPlanStrict: ({ id }) => Effect.sync(() => (id === appPlan.id ? record : undefined)),
    resolveAppliedPlan: () => Effect.sync(() => record),
    buildResult: (selected) => ({
      ...selected,
      services: Object.fromEntries(
        Object.entries(selected.services).map(([name, service]) => [
          name,
          name === appserver
            ? { ...service, projectUser: { name: "app-user", uid: 1234, gid: 1234 } }
            : service,
        ]),
      ),
    }),
    inspect: ({ app, service }) =>
      Effect.suspend(() => {
        if (status === "inspect-failed") return Effect.die("fixture inspect is inconclusive");
        const current = observed.get(service);
        return current === undefined
          ? Effect.fail(
              new ServiceNotFoundError({
                ...providerFailure,
                operation: "inspect",
                service,
                message: "No container exists yet.",
              }),
            )
          : Effect.succeed<ServiceRuntimeInfo>({
              app,
              service,
              providerId: appPlan.provider,
              publications: { status: "unknown" },
              ...(startFailure === "replaced" && service === appserver
                ? { containerId: `container-${++inspections}` }
                : {}),
              ...(current === "running"
                ? { status: current, ...(parked.has(service) ? { parked: true as const } : {}) }
                : { status: current }),
            });
      }),
    onApply: (selected, options) =>
      Effect.gen(function* () {
        mayAsk.push(!(yield* ApprovalsSettled));
        applied.push(Object.keys(selected.services).sort());
        appliedPlans.push(appliedPlanRecord(selected));
      }).pipe(
        Effect.andThen(
          startFailure === undefined || typeof startFailure === "string"
            ? Effect.sync(() => {
                for (const { name, parked: held } of Object.values(selected.services)) {
                  observed.set(
                    name,
                    startFailure === "command-exits" && name === appserver && held !== true
                      ? "exited"
                      : startFailure === "not-started" && name === appserver
                        ? "created"
                        : "running",
                  );
                  if (held === true) parked.add(name);
                  else parked.delete(name);
                }
                record = options?.recordedPlan ?? appliedPlanRecord(selected);
              })
            : Effect.fail(startFailure),
        ),
      ),
    providerOverrides: {
      execStream: ({ service, user }) => {
        executed.push({ service, ...(user === undefined ? {} : { user }) });
        return observed.get(service) === "running"
          ? Stream.make({ exitCode: 0 })
          : Stream.fail(
              new ServiceExecError({
                ...providerFailure,
                service,
                operation: "exec",
                message: "The service is not running.",
                ...(execDetails === undefined ? {} : { details: execDetails }),
              }),
            );
      },
    },
  });
  const layer = Layer.mergeAll(
    fixture.layer,
    BunProcessRunner.layer,
    ProviderExecToolingEngine.layer.pipe(Layer.provide(fixture.layer)),
  );
  return { applied, mayAsk, appliedPlans, executed, observed, layer, events: fixture.events };
};

const run = (
  f: ReturnType<typeof fixture>,
  task: ToolingTaskShape = body,
  events?: LandofileEvents,
  tooling: Readonly<Record<string, ToolingTaskShape>> = {},
) =>
  Effect.runPromise(
    compileTestLandofile({ name: appPlan.name, tooling: { ...tooling, install: task } }, appPlan.root).pipe(
      Effect.flatMap((landofile) => {
        const withEvents = events === undefined ? appPlan : withProjectEvents(appPlan, events);
        const plan = attachEffectiveTooling(withEvents, { ...tooling, install: task });
        return runTooling({ name: "install" }, { plan, root: plan.root, app, landofile });
      }),
      Effect.updateService(ShellRunner, (shell) => ({
        ...shell,
        exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      })),
      Effect.provide(approvedToolingFixture(appPlan.root)),
      Effect.provide(f.layer),
      Effect.result,
    ),
  );

test.each(["absent", "created", "exited", "dead"] as const)(
  "tooling for an appserver observed as %s starts its prerequisites but not the worker and uses the newly applied identity",
  async (status) => {
    const f = fixture(status);
    const result = await run(f);
    expect(result).toMatchObject({
      _tag: "Success",
      success: { exitCode: 0, service: "appserver", started: ["cache", "appserver"] },
    });
    expect(f.applied).toEqual([["appserver", "cache"]]);
    expect(f.observed.has(worker)).toBe(false);
    expect(f.executed).toEqual([{ service: "appserver", user: "app-user" }]);
  },
);

test("tooling execs once without starting a running service", async () => {
  const f = fixture("running");
  const result = await run(f);
  expect(result).toMatchObject({ _tag: "Success", success: { exitCode: 0 } });
  if (result._tag === "Success") expect(result.success.started).toBeUndefined();
  expect(f.applied).toEqual([]);
  expect(f.executed).toEqual([{ service: "appserver" }]);
});

test.each(["paused", "restarting", "removing", "unknown"] as const)(
  "tooling preserves exec refusal without starting a target with %s status",
  async (status) => {
    const f = fixture(status);
    expect(await run(f)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ServiceExecError", remediation: "Check the container and try again." },
    });
    expect(f.applied).toEqual([]);
    expect(f.executed).toEqual([{ service: "appserver" }]);
  },
);

test("an inconclusive observation does not start an idle target and tells the user how to start it", async () => {
  const f = fixture("inspect-failed", undefined, { containerState: "exited" });
  expect(await run(f)).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ServiceExecError",
      message: "The service is not running.",
      remediation:
        "Lando could not tell whether `appserver` was running, so it was not started. Run `lando start -s appserver` and retry.",
    },
  });
  expect(f.applied).toEqual([]);
  expect(f.executed).toEqual([{ service: "appserver" }]);
});

test("an inconclusive observation keeps an unrelated exec failure", async () => {
  const f = fixture("inspect-failed");
  expect(await run(f)).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ServiceExecError", remediation: "Check the container and try again." },
  });
  expect(f.applied).toEqual([]);
});

test("host tooling runs without starting an app service", async () => {
  const f = fixture("absent");
  const result = await run(f, { service: ":host", cmd: "printf host" });
  expect(result).toMatchObject({ _tag: "Success", success: { service: ":host", exitCode: 0 } });
  expect(f.applied).toEqual([]);
  expect(f.executed).toEqual([]);
});

test("a pre-task step starts its idle target, and the body reuses it", async () => {
  const f = fixture("exited");
  const result = await run(f, body, { "pre-install": [{ service: appserver, cmd: "check" }] });
  expect(result).toMatchObject({
    _tag: "Success",
    success: { exitCode: 0, service: "appserver", started: ["cache", "appserver"] },
  });
  expect(f.applied).toEqual([["appserver", "cache"]]);
  // The start is an operation of its own, so it may ask, although the step it is for only checks.
  expect(f.mayAsk).toEqual([true]);
  expect(f.executed.map(({ service }) => service)).toEqual(["appserver", "appserver"]);
});

test("a post-task step starts its idle target after a host body and reports it as started", async () => {
  const f = fixture("exited");
  const result = await run(
    f,
    { service: ":host", cmd: "printf host" },
    {
      "post-install": [{ service: worker, cmd: "warm" }],
    },
  );
  expect(result).toMatchObject({
    _tag: "Success",
    success: { exitCode: 0, service: ":host", started: ["cache", "worker"] },
  });
  expect(f.applied).toEqual([["cache", "worker"]]);
  expect(f.observed.get(appserver)).toBe("exited");
  expect(f.executed).toEqual([{ service: "worker" }]);
});

test("a post-task task step starts the idle target of the task it reuses", async () => {
  const f = fixture("running");
  const result = await run(
    f,
    body,
    { "post-install": [{ task: "warm" }] },
    { warm: { service: worker, cmd: "warm" } },
  );
  expect(result).toMatchObject({ _tag: "Success", success: { exitCode: 0, started: ["cache", "worker"] } });
  expect(f.applied).toEqual([["cache", "worker"]]);
  expect(f.executed.map(({ service }) => service)).toEqual(["appserver", "worker"]);
});

test("a bare pre-task step starts the task's service, and a failed start fails the step before the body", async () => {
  const f = fixture(
    "exited",
    new ServiceStartError({ ...providerFailure, operation: "apply", message: "Start failed." }),
  );
  const result = await run(f, body, { "pre-install": ["check"] });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "LandofileEventStepFailedError", event: "pre-install", service: "appserver" },
  });
  expect(f.applied).toEqual([["appserver", "cache"]]);
  expect(f.executed).toEqual([]);
});

test.each([
  ["a fixed", { service: worker, cmd: "install" }],
  ["a flag-selected", { service: ":target", flags: { target: { default: worker } }, cmd: "install" }],
] as const)(
  "a bare pre-task step starts %s task service that is down while the primary runs",
  async (_, task) => {
    const f = fixture("running");
    const result = await run(f, task, { "pre-install": ["check"] });
    expect(result).toMatchObject({
      _tag: "Success",
      success: { exitCode: 0, service: "worker", started: ["cache", "worker"] },
    });
    expect(f.applied).toEqual([["cache", "worker"]]);
    expect(f.executed.map(({ service }) => service)).toEqual(["worker", "worker"]);
  },
);

test("tooling prepares subsequent targets without starting the first target again", async () => {
  const f = fixture("exited");
  const result = await run(f, {
    cmds: [
      { service: appserver, cmd: "install" },
      { service: worker, cmd: "install-extra" },
      { service: appserver, cmd: "verify" },
    ],
  });
  expect(result).toMatchObject({
    _tag: "Success",
    success: { exitCode: 0, started: ["cache", "appserver", "worker"] },
  });
  expect(f.applied).toEqual([
    ["appserver", "cache"],
    ["cache", "worker"],
  ]);
  expect(f.executed.map(({ service }) => service)).toEqual(["appserver", "worker", "appserver"]);
});

test("event tooling commands do not start their idle targets", async () => {
  const f = fixture("exited");
  const result = await Effect.runPromise(
    runEventToolingCommand({
      plan: appPlan,
      name: "install",
      task: body,
      input: { _tag: "RawArgv", argv: [] },
    }).pipe(Effect.provide(f.layer), Effect.result),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ServiceExecError" } });
  expect(f.applied).toEqual([]);
  expect(f.executed).toEqual([{ service: "appserver" }]);
});

test("tooling propagates a selected start failure without attempting exec", async () => {
  const f = fixture(
    "exited",
    new ServiceStartError({ ...providerFailure, operation: "apply", message: "Start failed." }),
  );
  // A start that failed for any reason but its service's own command keeps the provider's advice.
  expect(await run(f)).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ServiceStartError", remediation: providerFailure.remediation },
  });
  expect(f.executed).toEqual([]);
});

test("a same-scope-only start refuses a pending whole-app attempt without resuming it", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ phase: "preparing" }));
  const result = await Effect.runPromise(
    startAppForTarget({ services: [web.name] }, recoveryTarget, undefined, {
      pendingStartPolicy: "same-scope",
    }).pipe(Effect.provide(harness.layer), Effect.result),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "PendingStartScopeError",
      remediation: expect.stringContaining("`lando start`"),
    },
  });
  expect(harness.calls).toEqual([]);
});

const parkedWarnings = (f: ReturnType<typeof fixture>) =>
  f.events.flatMap((event) =>
    event._tag === "message.warn" && event.body.includes("is parked") ? [event.body] : [],
  );

test("a whenStopped: park step parks only its idle target and starts its prerequisites normally", async () => {
  const f = fixture("exited");
  const result = await run(f, { ...body, whenStopped: "park" });
  expect(result).toMatchObject({
    _tag: "Success",
    success: { exitCode: 0, started: ["cache", "appserver"], parked: ["appserver"] },
  });
  const [selected] = f.appliedPlans;
  expect(selected?.services[appserver]?.parked).toBe(true);
  expect(selected?.services[cache]?.parked).toBeUndefined();
  expect(f.executed).toEqual([{ service: "appserver", user: "app-user" }]);
  expect(parkedWarnings(f)).toEqual([]);
});

test("a step's whenStopped overrides its task's", async () => {
  const f = fixture("exited");
  const result = await run(f, {
    service: appserver,
    whenStopped: "park",
    cmds: [{ cmd: "install", whenStopped: "start" }],
  });
  expect(result).toMatchObject({ _tag: "Success", success: { started: ["cache", "appserver"] } });
  if (result._tag === "Success") expect(result.success.parked).toBeUndefined();
  expect(f.appliedPlans[0]?.services[appserver]?.parked).toBeUndefined();
});

test("a whenStopped: start step runs in a parked target as it is and warns that its process is not running", async () => {
  const f = fixture("running", undefined, undefined, [appserver]);
  const result = await run(f);
  expect(result).toMatchObject({ _tag: "Success", success: { exitCode: 0 } });
  if (result._tag === "Success") expect(result.success.started).toBeUndefined();
  expect(f.applied).toEqual([]);
  expect(parkedWarnings(f)).toEqual(["Service appserver is parked, so its own process is not running."]);
});

test("a whenStopped: park step runs in a parked target without starting or warning", async () => {
  const f = fixture("running", undefined, undefined, [appserver]);
  const result = await run(f, { ...body, whenStopped: "park" });
  expect(result).toMatchObject({ _tag: "Success", success: { exitCode: 0 } });
  expect(f.applied).toEqual([]);
  expect(parkedWarnings(f)).toEqual([]);
});

/** A service type's task reaches tooling only through the effective tooling recorded on the plan. */
const runContributed = (f: ReturnType<typeof fixture>, task: ToolingTaskShape) =>
  Effect.runPromise(
    compileTestLandofile({ name: appPlan.name }, appPlan.root).pipe(
      Effect.flatMap((landofile) => {
        const plan = attachEffectiveTooling(appPlan, { install: task });
        return runTooling({ name: "install" }, { plan, root: plan.root, app, landofile });
      }),
      Effect.provide(f.layer),
      Effect.result,
    ),
  );

test("a service type's whenStopped: park task parks its idle target", async () => {
  const f = fixture("exited");
  const result = await runContributed(f, { ...body, whenStopped: "park" });
  expect(result).toMatchObject({
    _tag: "Success",
    success: { started: ["cache", "appserver"], parked: ["appserver"] },
  });
  expect(f.appliedPlans[0]?.services[appserver]?.parked).toBe(true);
});

test("a service type's step-level whenStopped overrides its task's", async () => {
  const f = fixture("exited");
  const result = await runContributed(f, {
    service: appserver,
    whenStopped: "start",
    cmds: [{ cmd: "install", whenStopped: "park" }],
  });
  expect(result).toMatchObject({ _tag: "Success", success: { parked: ["appserver"] } });
});

const exitedOnStart = new ServiceStartError({
  ...providerFailure,
  operation: "bringUp.start",
  message: "provider-lando container did not reach running state.",
  details: { startFailure: { status: "exited", exitCode: 1 } },
});
const parkAdvice = (fix: string) =>
  `If \`lando install\` sets up what appserver's command needs, ${fix}, then run \`lando install\` again. Otherwise run \`lando logs -s appserver\` to see why appserver's command exited.`;

test.each([
  ["readiness sees it stop", "command-exits"],
  ["the provider sees it exit", exitedOnStart],
] as const)(
  "a Landofile task whose service stops on its own command when %s says how the task can park it",
  async (_label, failure) => {
    const f = fixture("exited", failure);
    expect(await run(f)).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ServiceNotReadyError",
        reason: "not-running",
        remediation: parkAdvice(
          "set `tooling.install.whenStopped: park` so Lando starts appserver parked for it",
        ),
      },
    });
    expect(f.executed).toEqual([]);
  },
);

test("the advice names the step that chose the stopped service", async () => {
  const f = fixture("exited", exitedOnStart);
  const result = await run(f, {
    cmds: [
      { service: ":host", cmd: "printf ready" },
      { service: appserver, cmd: "install" },
    ],
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      remediation: parkAdvice(
        "set `tooling.install.cmds.1.whenStopped: park` so Lando starts appserver parked for it",
      ),
    },
  });
});

test("a service type's task whose service stops on its own command says to park the service by hand", async () => {
  const f = fixture("exited", exitedOnStart);
  expect(await runContributed(f, body)).toMatchObject({
    _tag: "Failure",
    failure: { remediation: parkAdvice("run `lando start -s appserver --park`") },
  });
});

test("a service that cannot be parked keeps the start's own advice", async () => {
  const database: AppPlan = {
    ...appPlan,
    services: {
      ...appPlan.services,
      [appserver]: {
        ...web,
        name: appserver,
        dependsOn: [dependency],
        connection: {
          family: "postgres",
          port: PortNumber.make(5432),
          creds: { user: "lando", password: "lando", database: "app" },
        },
      },
    },
  };
  const f = fixture("exited", exitedOnStart, undefined, [], database);
  const result = await Effect.runPromise(
    compileTestLandofile({ name: appPlan.name, tooling: { install: body } }, appPlan.root).pipe(
      Effect.flatMap((landofile) =>
        runTooling({ name: "install" }, { plan: database, root: database.root, app, landofile }),
      ),
      Effect.provide(f.layer),
      Effect.result,
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ServiceNotReadyError",
      remediation:
        "Run `lando logs -s appserver` to diagnose the service and fix it. Then retry `lando start`.",
    },
  });
});

/** Runs the Landofile task with a person who answers `answer` to every parked-start question. */
const runAsking = async (
  f: ReturnType<typeof fixture>,
  task: ToolingTaskShape,
  answer: boolean,
  events?: LandofileEvents,
) => {
  const questions: string[] = [];
  const plan =
    events === undefined
      ? appPlan
      : attachEffectiveTooling(withProjectEvents(appPlan, events), { install: task });
  const result = await Effect.runPromise(
    compileTestLandofile({ name: appPlan.name, tooling: { install: task } }, appPlan.root).pipe(
      Effect.flatMap((landofile) =>
        runTooling(
          {
            name: "install",
            confirmParkedStart: (question) =>
              Effect.sync(() => {
                questions.push(question);
                return answer;
              }),
          },
          { plan, root: plan.root, app, landofile },
        ),
      ),
      Effect.provide(f.layer),
      Effect.result,
    ),
  );
  return { result, questions };
};
const question = "appserver exited before it could run `install`. Start appserver parked and run it?";

test("a person who agrees gets the stopped service started parked and the step run once", async () => {
  const f = fixture("exited", "command-exits");
  const { result, questions } = await runAsking(f, body, true);
  expect(questions).toEqual([question]);
  expect(result).toMatchObject({
    _tag: "Success",
    success: { exitCode: 0, started: ["cache", "appserver"], parked: ["appserver"] },
  });
  expect(f.appliedPlans.map((selected) => selected.services[appserver]?.parked)).toEqual([undefined, true]);
  expect(f.executed).toEqual([{ service: "appserver", user: "app-user" }]);
});

test("a person who declines gets the advice to park it", async () => {
  const f = fixture("exited", exitedOnStart);
  const { result, questions } = await runAsking(f, body, false);
  expect(questions).toEqual([question]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      remediation: parkAdvice(
        "set `tooling.install.whenStopped: park` so Lando starts appserver parked for it",
      ),
    },
  });
  expect(f.executed).toEqual([]);
});

test.each([
  [
    "a task that states whenStopped",
    { ...body, whenStopped: "start" },
    exitedOnStart,
    "ServiceNotReadyError",
  ],
  [
    "a step that states whenStopped",
    { cmds: [{ cmd: "install", service: appserver, whenStopped: "start" }] },
    exitedOnStart,
    "ServiceNotReadyError",
  ],
  [
    "a start that failed for another reason",
    body,
    new ServiceStartError({ ...providerFailure, operation: "apply", message: "Start failed." }),
    "ServiceStartError",
  ],
  ["a service that was replaced but still runs", body, "replaced", "ServiceNotReadyError"],
  ["a service whose container has not started", body, "not-started", "ServiceNotReadyError"],
] as const)("nobody is asked for %s", async (_label, task, failure, tag) => {
  const f = fixture("exited", failure);
  const { result, questions } = await runAsking(f, task, true);
  expect(questions).toEqual([]);
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: tag } });
  expect(f.appliedPlans).toHaveLength(1);
});

test("a bracket step whose service stops on its own command says to park the service by hand, and nobody is asked", async () => {
  // Given: no key of the install task decides the pre-install step's mode
  const f = fixture("exited", exitedOnStart);
  // When
  const { result, questions } = await runAsking(f, body, true, {
    "pre-install": [{ service: appserver, cmd: "check" }],
  });
  // Then
  expect(questions).toEqual([]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "LandofileEventStepFailedError",
      event: "pre-install",
      remediation: `Fix pre-install step 1, then rerun the lifecycle command. ${parkAdvice("run `lando start -s appserver --park`")}`,
    },
  });
  expect(f.appliedPlans).toHaveLength(1);
  expect(f.executed).toEqual([]);
});

test("a bracket task step whose task parks its target reports that service as parked", async () => {
  const f = fixture("exited");
  const result = await run(
    f,
    { service: ":host", cmd: "printf host" },
    { "post-install": [{ task: "warm" }] },
    { warm: { service: worker, cmd: "warm", whenStopped: "park" } },
  );
  expect(result).toMatchObject({
    _tag: "Success",
    success: { exitCode: 0, started: ["cache", "worker"], parked: ["worker"] },
  });
  expect(f.appliedPlans[0]?.services[worker]?.parked).toBe(true);
});
