import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import {
  AbsolutePath,
  AppId,
  AppPlan,
  type CurrentExecutableAppPlan,
  type Environment,
  type EventStep,
  GlobalConfig,
  type LandofileEvents,
  PortablePath,
  ServiceName,
  type ToolingInvocationInput,
  type ToolingTaskShape,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  type CommandSpec,
  ConfigService,
  EnvironmentValueResolver,
  type ExecTarget,
  InteractionService,
  LandofileService,
  ProcessRunner,
  RuntimeProviderRegistry,
  SecretStore,
  type SecretStoreShape,
  ShellRunner,
  StreamFrameSink,
  type StreamFrameSinkFrame,
  ToolingEngine,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Stream } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { appOperations } from "../../src/app/operations.ts";
import { ExecutionAdmission, makeHostDecision, makeServiceDecision } from "../../src/execution/admission.ts";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import { runEventToolingCommand } from "../../src/operations/event-tooling-command.ts";
import { runTooling } from "../../src/operations/tooling.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import {
  type ToolingProvenance,
  attachEffectiveTooling,
  compileEffectiveTooling,
  resolveEffectiveTooling,
} from "../../src/planner/effective-tooling.ts";
import { attachInvocationAuthority } from "../../src/planner/invocation-authority.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import {
  type DecideProjectApproval,
  ProjectApprovalPrompt,
  projectApprovalLayer,
} from "../../src/project-approval/authorize.ts";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import * as EnvironmentResolver from "../../src/services/environment-value-resolver.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { containerHolding, outputRegisteredTestProvider } from "../../src/testing/output-provider.ts";
import { approvedToolingFixture } from "../_support/project-tooling-approval.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { testEnvironmentResolverLayerFor } from "../environment-values.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { provenanceIn } from "../provenance-support.ts";

const service = makeServicePlanFixture({
  type: "node",
});

/**
 * Records the shell text of every executed step so bracket ordering is observable
 * as one flat list across event steps and tooling steps alike.
 */
const executedLabel = (command: ReadonlyArray<string>, fallback: string): string =>
  command[2]?.replace(/ "[$]@"$/u, "") ?? fallback;

/** Real approval over an empty store: a host callback, or a terminal that asks once per invocation. */
const realApproval = (decide?: DecideProjectApproval) =>
  projectApprovalLayer(undefined, decide).pipe(Layer.provide(makeTestStateStore().layer));
const promptedApproval = (prompts: string[]) => {
  return Layer.mergeAll(
    realApproval(),
    Layer.succeed(ProjectApprovalPrompt, { allowed: true }),
    Layer.succeed(InteractionService, {
      id: "test",
      isInteractive: Effect.succeed(true),
      prompt: () => Effect.die("unexpected prompt"),
      promptAll: () => Effect.die("unexpected prompt"),
      select: () => Effect.die("unexpected selection"),
      secret: () => Effect.die("unexpected secret prompt"),
      confirm: ({ message }) =>
        Effect.sync(() => {
          prompts.push(message);
          return true;
        }),
    }),
  );
};

const fixtureRoot = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lando-tooling-events-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const harness = (input: {
  readonly root?: string;
  readonly inertProcess?: boolean;
  readonly execEnvironments?: Array<CommandSpec["env"]>;
  readonly denyHooks?: boolean;
  readonly secretStore?: SecretStoreShape;
  readonly tooling: Readonly<Record<string, ToolingTaskShape>>;
  readonly provenance?: ToolingProvenance;
  readonly events?: LandofileEvents;
  readonly failOn?: string;
  readonly abortOn?: { readonly label: string; readonly controller: AbortController };
  readonly waitForAbort?: string;
  readonly omitEventRuntime?: boolean;
  readonly omitApproval?: boolean;
  /** Replaces the approved fixture. */
  readonly approval?: ReturnType<typeof realApproval> | ReturnType<typeof promptedApproval>;
  /** Files under `.lando/scripts/`. */
  readonly scripts?: Readonly<Record<string, string>>;
  readonly live?: boolean;
  readonly failureOutput?: ReadonlyArray<string | Uint8Array>;
  readonly appSecrets?: (executed: ReadonlyArray<string>) => ReadonlyArray<string>;
}) => {
  const root = input.root ?? fixtureRoot();
  for (const [path, content] of Object.entries(input.scripts ?? {})) {
    const file = join(root, ".lando/scripts", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const executed: string[] = [];
  const shellCalls: Array<{
    readonly source: string;
    readonly env: Readonly<Record<string, string | undefined>> | undefined;
  }> = [];
  const targets: string[] = [];
  const frames: StreamFrameSinkFrame[] = [];
  const selections: string[] = [];
  const redaction = makeRedactionService();
  const inspections: string[] = [];
  const resolverLayer =
    input.secretStore === undefined
      ? testEnvironmentResolverLayerFor(redaction)
      : EnvironmentResolver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SecretStore, input.secretStore),
              Layer.succeed(RedactionService, redaction),
            ),
          ),
        );
  const basePlan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
    id: AppId.make("tooling-events"),
    name: "tooling-events",
    slug: "tooling-events",
    root: AbsolutePath.make(root),
    provider: service.provider,
    primaryService: service.name,
    services: {
      [service.name]: service,
      [ServiceName.make("worker")]: makeServicePlanFixture({ ...service, name: ServiceName.make("worker") }),
    },
  });
  const plan = attachInvocationAuthority(
    attachEffectiveTooling(
      input.events === undefined ? basePlan : withProjectEvents(basePlan, input.events),
      input.tooling,
      input.provenance === undefined ? {} : { provenance: input.provenance },
    ),
    { sites: authoredInvocationSites({ tooling: input.tooling }, "<test>") },
  );

  const record = (label: string) => {
    executed.push(label);
    if (label === input.abortOn?.label) input.abortOn.controller.abort();
    return label === input.failOn ? 7 : 0;
  };
  const provider = {
    ...TestRuntimeProvider,
    execStream: (_target: ExecTarget, spec: CommandSpec) => {
      input.execEnvironments?.push(spec.env);
      return Stream.make({ exitCode: record(executedLabel(spec.command, "exec")) });
    },
    readContainerSecrets: () =>
      Effect.sync(() => {
        inspections.push("container secrets");
        return containerHolding(input.appSecrets?.(executed) ?? []);
      }),
    exec: (_target: ExecTarget, spec: CommandSpec) =>
      Effect.sync(() => {
        const exitCode = record(executedLabel(spec.command, "exec"));
        return { exitCode, stdout: exitCode === 0 ? "" : Object.values(spec.env ?? {}).join(""), stderr: "" };
      }),
  };
  const selectedProviders = new Set<object>();
  const engines = new Set<object>();
  const toolingDecision = makeServiceDecision(
    {
      operations: input.denyHooks ? ["tooling", "service"] : ["tooling", "service", "hooks"],
      mutableEnvironments: [{ kind: "owned" }],
    },
    Effect.void,
    (intent) => {
      if (
        intent.kind !== "tooling" ||
        intent.target.plan !== plan ||
        intent.service !== plan.services[service.name]
      )
        return;
      if (intent.engine !== undefined && !engines.has(intent.engine)) return;
      if (intent.provider !== undefined && !selectedProviders.has(intent.provider)) return;
      return "owned";
    },
  );
  const config = Schema.decodeUnknownSync(GlobalConfig)(
    input.execEnvironments ? { agentEnv: { allow: ["FIXTURE_MARKER"] } } : {},
  );
  const eventRuntime =
    input.omitEventRuntime === true
      ? Layer.empty
      : Layer.mergeAll(
          LandoEventService.layer.pipe(Layer.provide(Layer.succeed(RedactionService, redaction))),
          Layer.succeed(RedactionService, redaction),
        );
  const layer = Layer.mergeAll(
    input.inertProcess
      ? Layer.succeed(ProcessRunner, {
          run: () => Effect.die("unexpected process"),
          stream: () => Stream.die("unexpected stream"),
          streamWithExit: ({ cmd }) => Stream.make({ exitCode: record(cmd) }),
        })
      : BunProcessRunner.layer,
    resolverLayer,
    eventRuntime,
    input.approval ?? (input.omitApproval === true ? Layer.empty : approvedToolingFixture(root)),
    Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
    Layer.succeed(
      ToolingEngine,
      ToolingEngine.of({
        id: "recording",
        run: (invocation, _plan, selected) =>
          Effect.gen(function* () {
            const env = yield* Effect.scoped(
              Effect.gen(function* () {
                const session = yield* (yield* EnvironmentValueResolver).openSession();
                return yield* session.resolveEnvironment(invocation.env ?? {});
              }).pipe(Effect.provide(resolverLayer)),
            );
            const { exitCode, stdout: output } = yield* selected.exec(
              { app: plan.id, service: ServiceName.make(invocation.service ?? service.name), plan },
              {
                command: invocation.commands[0] ?? [invocation.tool],
                env,
              },
            );
            targets.push(invocation.service ?? service.name);
            // A live sink receives provider output directly, so the result carries none of it.
            const sink = yield* Effect.serviceOption(StreamFrameSink);
            if (Option.isSome(sink) && output.length > 0) {
              for (const chunk of input.failureOutput ?? [output]) {
                yield* sink.value.emit({ _tag: "stdout", chunk, kind: "bytes" });
              }
            }
            return {
              tool: invocation.tool,
              service: invocation.service ?? String(service.name),
              exitCode,
              stdout: Option.isSome(sink) ? "" : output,
              stderr: "",
            };
          }),
      }),
    ),
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: compileTestLandofile(
          {
            name: "tooling-events",
            tooling: input.tooling,
            ...(input.events === undefined ? {} : { events: input.events }),
          },
          root,
        ),
      }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(plan) })),
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([service.provider]),
        select: () =>
          Effect.sync(() => {
            selections.push("select");
            const selected = outputRegisteredTestProvider(provider, plan);
            selectedProviders.add(selected);
            return selected;
          }),
      }),
    ),
    Layer.succeed(
      ShellRunner,
      ShellRunner.of({
        exec: (source, options) =>
          Effect.suspend(() => {
            shellCalls.push({ source, env: options?.env });
            const label = [source, ...(options?.argv ?? [])][2] ?? source;
            const exitCode = record(label);
            if (label !== input.waitForAbort) return Effect.succeed({ exitCode, stdout: "", stderr: "" });
            const signal = options?.signal;
            if (signal === undefined)
              return Effect.succeed({ exitCode, stdout: "ran without cancellation", stderr: "" });
            return Effect.callback<never>((resume) => {
              const abort = () => resume(Effect.interrupt);
              if (signal.aborted) abort();
              else signal.addEventListener("abort", abort, { once: true });
              return Effect.sync(() => signal.removeEventListener("abort", abort));
            });
          }),
        runScript: (path) =>
          Effect.sync(() => ({ exitCode: record(basename(path)), stdout: "", stderr: "" })),
        run: () => Effect.die("unused run"),
        interactive: () => Effect.die("unused interactive"),
      }),
    ),
  );
  const sink =
    input.live === true
      ? Layer.succeed(StreamFrameSink, { emit: (frame) => Effect.sync(() => frames.push(frame)) })
      : Layer.empty;
  const canonical = Layer.succeed(EventCommandExecutor, {
    run: (resolved) => {
      const name = resolved.command.slice(4);
      const task = input.tooling[name];
      return task === undefined
        ? Effect.die(new TypeError(`Unexpected canonical command ${resolved.command}`))
        : runEventToolingCommand({
            plan,
            name,
            task,
            input: {
              _tag: "NamedMaps",
              flags: resolved.flags,
              args: resolved.args,
              passthroughArgv: resolved.argv,
            },
          }).pipe(Effect.provide(layer));
    },
  });
  return {
    redaction,
    executed,
    shellCalls,
    targets,
    frames,
    selections,
    inspections,
    plan,
    selectedProviders,
    toolingDecision,
    captured: Effect.gen(function* () {
      const context = yield* Layer.build(Layer.mergeAll(layer, sink, canonical));
      engines.add(Context.get(context, ToolingEngine));
      const runtime = Context.makeUnsafe<AppHandleRuntimeServices>(new Map(context.mapUnsafe));
      const lifecycle = yield* makeAppLifecycle(yield* Effect.scope);
      const handle = makeAppHandle(
        { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
        runtime,
        appOperations,
        lifecycle,
      );
      return handle;
    }),
    run: (name: string, input?: ToolingInvocationInput) =>
      Effect.runPromise(
        runTooling({ name, ...(input === undefined ? {} : { input }) }).pipe(
          Effect.provide(Layer.merge(layer, sink)),
          Effect.result,
        ),
      ),
    runWithSignal: (name: string, signal: AbortSignal) =>
      Effect.runPromiseExit(
        runTooling({ name, signal }).pipe(Effect.provide(Layer.mergeAll(layer, sink, canonical))),
      ),
  };
};

test("an unapproved canonical host event refuses before the shell or provider", async () => {
  const h = harness({
    tooling: {
      build: { service: "web", cmd: "container-fixture" },
      child: { service: ":host", cmd: "echo inert" },
    },
    events: { "pre-build": [{ lando: "app:child" }] },
    omitApproval: true,
  });
  const exit = await h.runWithSignal("build", new AbortController().signal);
  if (!Exit.isFailure(exit)) throw new Error("Expected the host approval refusal");
  expect(Cause.findErrorOption(exit.cause)).toMatchObject({
    _tag: "Some",
    value: { _tag: "HostApprovalRequiredError" },
  });
  expect(h.executed).toEqual([]);
  expect(h.selections).toEqual([]);
});

/** `build` runs on its own; its post hook reaches the host in every way a command step can. */
const reachingBuild = {
  tooling: {
    build: { service: "web", cmd: "body" },
    child: { service: "web", cmd: "child-body" },
    leaf: { service: ":host", cmd: "leaf-body" },
  },
  scripts: { "greet.bun.sh": "# ---\n# desc: Greet\n# ---\necho greet\n" },
  events: {
    "post-build": [{ lando: "app:child" }],
    "pre-child": [{ cmd: "pre-host", service: ":host" }, { lando: "app:leaf" }],
    "pre-leaf": [{ cmd: "nested-host", service: ":host" }],
    "post-child": [{ cmd: "post-container" }, { task: "greet" }, { cmd: "post-host", service: ":host" }],
  },
} satisfies Partial<Parameters<typeof harness>[0]>;
const reachedItems = [
  "events.post-build.0",
  "events.pre-child.0",
  "events.pre-child.1",
  "tooling.leaf.cmd",
  "events.pre-leaf.0",
  "events.post-child.1",
  ".lando/scripts/greet.bun.sh",
  "events.post-child.2",
];
const reachedOrder = [
  "body",
  "pre-host",
  "nested-host",
  "leaf-body",
  "child-body",
  "post-container",
  "greet.bun.sh",
  "post-host",
];

test.each<[EventStep, boolean]>([
  [{ task: "greet" }, true],
  [{ task: "app:greet" }, true],
  [{ task: "child" }, true],
  [{ task: "app:child" }, false],
  // A task named like a script takes the bare name, and the script keeps its id.
  [{ task: "both" }, true],
  [{ task: "app:both" }, true],
  [{ task: "app:wipe" }, false],
  [{ task: "app:wipe", flags: { yes: true } }, true],
  [{ task: "app:parked" }, false],
  [{ task: "app:nosuch" }, false],
])("lint accepts the step %j only when it runs", async (step, runs) => {
  // Given
  const tooling = {
    build: { service: "web", cmd: "body" },
    child: { service: "web", cmd: "child-body" },
    both: { service: "web", cmd: "task-body" },
  };
  const events = { "post-build": [step] };
  const scripts = {
    "greet.bun.sh": "# ---\n# desc: Greet\n# ---\necho greet\n",
    "both.bun.sh": "# ---\n# desc: Both\n# ---\necho both\n",
    "wipe.bun.sh": "# ---\n# desc: Wipe\n# destructive: true\n# ---\necho wipe\n",
    "parked.bun.sh": "# ---\n# desc: Parked\n# disabled: true\n# ---\necho parked\n",
  };
  // When it runs
  const h = harness({ tooling, events, scripts, approval: promptedApproval([]) });
  const exit = await h.runWithSignal("build", new AbortController().signal);
  // And when the same app is linted
  const root = h.plan.root;
  await Bun.write(
    join(root, ".lando.yml"),
    Bun.YAML.stringify({ name: "parity", services: { web: { type: "nginx" } }, tooling, events }, null, 2),
  );
  const lint = await Effect.runPromise(
    appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
  );
  // Then
  expect(Exit.isSuccess(exit), JSON.stringify(exit)).toBe(runs);
  expect(lint.violations.filter(({ severity }) => severity === "error").map(({ rule }) => rule)).toEqual(
    runs ? [] : ["landofile.event"],
  );
});

test("one prompt lists and covers everything a new event step reaches", async () => {
  const prompts: string[] = [];
  const h = harness({ ...reachingBuild, approval: promptedApproval(prompts) });
  const exit = await h.runWithSignal("build", new AbortController().signal);
  expect(Exit.isSuccess(exit), JSON.stringify(exit)).toBe(true);
  expect(h.executed).toEqual(reachedOrder);
  expect(prompts).toHaveLength(1);
  // The step's own text has everything it reaches, so nothing is listed a second time by itself.
  const places = prompts[0]?.split("\n").filter((line) => line.startsWith("    from ")) ?? [];
  expect(places).toEqual([expect.stringContaining("events.post-build[0]")]);
  const [, step] = prompts[0]?.split("\n\n") ?? [];
  for (const command of ["pre-host", "leaf-body", "nested-host", "lando greet", "post-host"])
    expect(step).toContain(command);
});

test("a refused step after a task lists everything it reaches, and the task does not run either", async () => {
  const h = harness({ ...reachingBuild, approval: realApproval() });
  const exit = await h.runWithSignal("build", new AbortController().signal);
  if (!Exit.isFailure(exit)) throw new Error("Expected the host approval refusal");
  const refusal = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (refusal?._tag !== "HostApprovalRequiredError") throw new Error("Expected the host approval refusal");
  expect(refusal.items.map(({ file, path }) => path.join(".") || file)).toEqual(
    reachedItems.map((item) => expect.stringContaining(item)),
  );
  expect(h.executed).toEqual([]);
});

test("an embedding host's approval callback decides once for an event step", async () => {
  let asked = 0;
  const decide = () =>
    Effect.sync(() => {
      asked += 1;
      return true;
    });
  const h = harness({ ...reachingBuild, approval: realApproval(decide) });
  const exit = await h.runWithSignal("build", new AbortController().signal);
  expect(Exit.isSuccess(exit), JSON.stringify(exit)).toBe(true);
  expect(h.executed).toEqual(reachedOrder);
  expect(asked).toBe(1);
});

test.each(["nested-var", "nested-body"] as const)(
  "interrupts a canonical post-hook while running %s",
  async (active) => {
    const controller = new AbortController();
    const h = harness({
      tooling: {
        build: { service: ":host", cmd: "body" },
        child: {
          service: ":host",
          cmd: "nested-body",
          ...(active === "nested-var" ? { vars: { V: { sh: "nested-var" } } } : {}),
        },
      },
      events: { "post-build": [{ lando: "app:child" }] },
      abortOn: { label: active, controller },
      waitForAbort: active,
    });
    const exit = await h.runWithSignal("build", controller.signal);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(h.executed).toEqual(["body", active]);
  },
);

test.each(["absent", "skipped", "runnable", "next step", "failed body"] as const)(
  "settles an abort after the body with %s",
  async (pending) => {
    const controller = new AbortController();
    const h = harness({
      tooling: {
        build: {
          service: ":host",
          cmds: pending === "next step" ? ["body", { cmd: "later", service: "web" }] : ["body"],
        },
      },
      abortOn: { label: "body", controller },
      ...(pending === "failed body" ? { failOn: "body" } : {}),
      ...(pending === "skipped" || pending === "runnable" || pending === "failed body"
        ? { events: { "post-build": [{ cmd: "after", service: ":host", if: pending !== "skipped" }] } }
        : {}),
    });
    const exit = await h.runWithSignal("build", controller.signal);
    if (pending === "runnable" || pending === "next step") {
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    } else {
      expect(Exit.isSuccess(exit) && exit.value.exitCode).toBe(pending === "failed body" ? 7 : 0);
    }
    expect(h.executed).toEqual(["body"]);
  },
);

test("keeps the observed dynamic-var failure when the caller aborts as the var exits", async () => {
  const controller = new AbortController();
  const h = harness({
    tooling: { build: { service: ":host", cmd: "body", vars: { X: { sh: "fail-var" } } } },
    failOn: "fail-var",
    abortOn: { label: "fail-var", controller },
  });
  const exit = await h.runWithSignal("build", controller.signal);
  if (Exit.isSuccess(exit)) throw new TypeError("Expected an observed var failure");
  expect(Cause.findErrorOption(exit.cause)).toMatchObject({
    _tag: "Some",
    value: { _tag: "ToolingExecError", variable: "X", exitCode: 7 },
  });
  expect(h.executed).toEqual(["fail-var"]);
});

test("dynamic failure precedes task brackets and does not reach the ambient output sink", async () => {
  const h = harness({
    tooling: { build: { service: ":host", cmd: "body", vars: { X: { sh: "fail-var" } } } },
    events: { "pre-build": [{ service: ":host", cmd: "pre-marker" }] },
    failOn: "fail-var",
    live: true,
  });
  const result = await h.run("build");
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingExecError", variable: "X", exitCode: 7 },
  });
  expect(h.executed).toEqual(["fail-var"]);
  expect(h.frames).toEqual([]);
});

test.each(["", false, 0])(
  "inline event task keeps caller var %j and skips its dynamic command",
  async (value) => {
    const h = harness({
      tooling: {
        build: { service: ":host", cmd: "build-body" },
        child: { service: ":host", cmd: 'echo "{{ vars.V }}"', vars: { V: { sh: "never" } } },
      },
      events: {
        "pre-build": [{ task: "child", vars: { V: value } }],
        "pre-child": [{ service: ":host", cmd: "must-not-bracket" }],
      },
    });
    const result = await h.run("build");
    expect(result._tag).toBe("Success");
    expect(h.executed).toHaveLength(2);
    expect(h.executed[1]).toBe("build-body");
    const host = h.shellCalls[0];
    const binding = Object.entries(host?.env ?? {}).find(([, candidate]) => candidate === String(value));
    expect(binding).toBeDefined();
    expect(host?.source).toContain(binding?.[0] ?? "<missing>");
  },
);

test.each(["command", "task"] as const)(
  "retains disabled origin for a plan-backed event %s",
  async (kind) => {
    const file = `${process.cwd()}/.lando.local.yml`;
    const compiled = await Effect.runPromise(
      loadAuthoredDocuments(
        [
          {
            file: `${process.cwd()}/.lando.yml`,
            value: {
              tooling: {
                build: { cmd: "echo build", service: "web" },
                off: { cmd: "echo off" },
              },
            },
          },
          { file, value: { tooling: { off: { disabled: true } } } },
          {
            file: `${process.cwd()}/.lando.user.yml`,
            value: { tooling: { off: { description: "higher task root" } } },
          },
        ],
        { appRoot: process.cwd(), file: `${process.cwd()}/.lando.yml` },
      ),
    );
    const tooling = compileEffectiveTooling({ landofile: compiled.document, services: [] });
    const h = harness({
      tooling,
      provenance: resolveEffectiveTooling({
        landofile: compiled.document,
        provenance: provenanceIn(compiled),
        services: [],
      }).provenance,
      events: { "pre-build": [{ task: "off" }] },
    });
    const persisted = Schema.decodeUnknownSync(AppPlan)(Schema.encodeSync(AppPlan)(h.plan));
    const result =
      kind === "command"
        ? await Effect.runPromise(
            runEventToolingCommand({
              plan: persisted,
              name: "off",
              task: tooling.off ?? {},
              input: { _tag: "RawArgv", argv: [] },
            }).pipe(
              Effect.provide(testEnvironmentResolverLayerFor(h.redaction)),
              Effect.result,
              Effect.provideService(
                ToolingEngine,
                ToolingEngine.of({
                  id: "disabled-source-test",
                  run: () => Effect.die("disabled task executed"),
                }),
              ),
              Effect.provideService(
                RuntimeProviderRegistry,
                makeTestRuntimeProviderRegistry({
                  select: () => Effect.die("disabled task selected provider"),
                }),
              ),
            ),
          )
        : await h.run("build");
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { remediation: expect.stringContaining(file) },
    });
    if (kind === "command")
      expect(result).toMatchObject({
        failure: { _tag: "ToolingDisabledError", source: { path: file, task: "off" } },
      });
    expect(h.executed).toEqual([]);
  },
);

test("brackets a top-level tooling run with its pre and post task events", async () => {
  // Given a task whose brackets are declared alongside it
  const h = harness({
    tooling: { build: { service: "web", cmds: ["echo body-one", "echo body-two"] } },
    events: {
      "pre-build": [{ cmd: "echo before", service: "web" }],
      "post-build": [{ cmd: "echo after", service: "web" }],
    },
  });
  // When the task runs from the top level
  const result = await h.run("build");
  // Then the pre bracket, both authored steps, and the post bracket run in that order
  expect(result._tag).toBe("Success");
  expect(h.executed).toEqual(["echo before", "echo body-one", "echo body-two", "echo after"]);
});

test("bare task brackets follow the invocation's flag-selected service", async () => {
  const h = harness({
    tooling: {
      build: { service: ":target", flags: { target: { default: "web" } }, cmd: "echo body" },
    },
    events: {
      "pre-build": [{ cmd: "echo before" }, { cmd: "echo explicit", service: "web" }],
      "post-build": [{ cmd: "echo after" }],
    },
  });
  const result = await h.run("build", { _tag: "RawArgv", argv: ["--target", "worker"] });
  expect(result._tag).toBe("Success");
  expect(h.targets).toEqual(["worker", "web", "worker", "worker"]);
});

test.each([
  [
    "fixed task service",
    { service: "worker", cmds: [{ service: "web", cmd: "echo body" }] },
    ["worker", "web", "worker"],
  ],
  ["omitted task service", { cmds: [{ service: "worker", cmd: "echo body" }] }, ["web", "worker", "web"]],
  ["host task service", { service: ":host", cmd: "echo body" }, ["web", "web"]],
] as const)("bare task brackets honor the %s", async (_label, task, targets) => {
  const h = harness({
    tooling: { build: task },
    events: {
      "pre-build": [{ cmd: "echo before" }],
      "post-build": [{ cmd: "echo after" }],
    },
  });
  expect((await h.run("build"))._tag).toBe("Success");
  expect(h.targets).toEqual([...targets]);
});

test("bare task brackets keep the primary service when an optional selector flag is omitted", async () => {
  const h = harness({
    tooling: {
      build: { service: ":target", flags: { target: {} }, cmds: [{ service: "worker", cmd: "echo body" }] },
    },
    events: {
      "pre-build": [{ cmd: "echo before" }],
      "post-build": [{ cmd: "echo after" }],
    },
  });
  expect((await h.run("build"))._tag).toBe("Success");
  expect(h.targets).toEqual(["web", "worker", "web"]);
});

test("inline event tasks ignore an omitted selector flag their steps never use", async () => {
  const h = harness({
    tooling: {
      build: { service: "web", cmd: "echo outer" },
      child: { service: ":target", flags: { target: {} }, cmds: [{ service: "web", cmd: "echo child" }] },
    },
    events: { "pre-build": [{ task: "child" }] },
  });
  expect((await h.run("build"))._tag).toBe("Success");
  expect(h.executed).toEqual(["echo child", "echo outer"]);
});

test("canonical commands reached from events bracket the flag-selected service", async () => {
  const h = harness({
    tooling: {
      build: { service: ":host", cmd: "echo outer" },
      child: { service: ":target", flags: { target: { default: "web" } }, cmd: "echo child" },
    },
    events: {
      "pre-build": [{ lando: "app:child", flags: { target: "worker" } }],
      "pre-child": [{ cmd: "echo before" }],
      "post-child": [{ cmd: "echo after" }],
    },
  });
  const result = await h.runWithSignal("build", new AbortController().signal);
  expect(result._tag).toBe("Success");
  expect(h.targets).toEqual(["worker", "worker", "worker"]);
});

test("resolves brackets for the canonical app-prefixed task name", async () => {
  // Given a task invoked through its canonical id
  const h = harness({
    tooling: { build: { service: "web", cmd: "echo body" } },
    events: { "pre-build": [{ cmd: "echo before", service: "web" }] },
  });
  // When invoked as app:build
  await h.run("app:build");
  // Then the bracket still resolves from the stripped lookup key
  expect(h.executed).toEqual(["echo before", "echo body"]);
});

test("skips the post bracket when the task body exits non-zero", async () => {
  // Given a task whose first step fails
  const h = harness({
    tooling: { build: { service: "web", cmds: ["echo body-one", "echo body-two"] } },
    events: {
      "pre-build": [{ cmd: "echo before", service: "web" }],
      "post-build": [{ cmd: "echo after", service: "web" }],
    },
    failOn: "echo body-one",
  });
  // When the task runs
  const result = await h.run("build");
  // Then the remaining steps and the post bracket never run
  expect(h.executed).toEqual(["echo before", "echo body-one"]);
  // And the non-zero exit stays the task result rather than becoming a failure
  expect(result).toMatchObject({ _tag: "Success", success: { exitCode: 7 } });
});

test("a failing pre bracket prevents the task body", async () => {
  // Given a failing pre bracket
  const h = harness({
    tooling: { build: { service: "web", cmd: "echo body" } },
    events: { "pre-build": [{ cmd: "echo before", service: "web" }] },
    failOn: "echo before",
  });
  // When the task runs
  const result = await h.run("build");
  // Then the body never runs and the failure is tagged with the event identity
  expect(h.executed).toEqual(["echo before"]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "LandofileEventStepFailedError", event: "pre-build", exitCode: 7 },
  });
});

test("a failing post bracket is fatal and carries the redacted output tail", async () => {
  // Given a failing post bracket whose stdout includes a secret env value
  const secret = "post-bracket-secret";
  const h = harness({
    tooling: { build: { service: "web", cmd: "echo body" } },
    events: { "post-build": [{ cmd: "echo after", service: "web", env: { SECRET: secret } }] },
    failOn: "echo after",
  });
  // When the task runs
  const result = await h.run("build");
  // Then the whole run fails rather than reporting the body's success
  expect(h.executed).toEqual(["echo body", "echo after"]);
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") throw new Error("expected post-build failure");
  if (result.failure._tag !== "LandofileEventStepFailedError") {
    throw new Error(`expected LandofileEventStepFailedError, got ${result.failure._tag}`);
  }
  expect(result.failure).toMatchObject({
    event: "post-build",
    exitCode: 7,
  });
  expect(result.failure.outputTail).toContain("[redacted]");
  expect(result.failure.outputTail).not.toContain(secret);
});

test("a failing post bracket keeps the output tail when its output streamed live", async () => {
  // Given a live sink and a failing post bracket whose streamed stdout includes a secret
  const secret = "live-bracket-secret";
  const h = harness({
    tooling: { build: { service: "web", cmd: "echo body" } },
    events: { "post-build": [{ cmd: "echo after", service: "web", env: { SECRET: secret } }] },
    failOn: "echo after",
    live: true,
  });
  // When the task runs
  const result = await h.run("build");
  // Then the output reached the sink once and the failure still carries its redacted tail
  expect(h.frames.map((frame) => frame.chunk)).toEqual([secret]);
  if (result._tag !== "Failure" || result.failure._tag !== "LandofileEventStepFailedError") {
    throw new Error("expected LandofileEventStepFailedError");
  }
  expect(result.failure.outputTail).toContain("[redacted]");
  expect(result.failure.outputTail).not.toContain(secret);
});

test("redacts a split registered secret before clipping a live failure tail", async () => {
  // Given: raw output whose 4,000-character tail would start inside a registered secret.
  const secret = "live-tail-private-value";
  const padding = "x".repeat(4_000 - secret.length + 1);
  const h = harness({
    tooling: { build: { service: "web", cmd: "echo body" } },
    events: { "post-build": [{ cmd: "echo after", service: "web", env: { SECRET: secret } }] },
    failOn: "echo after",
    live: true,
    failureOutput: [new TextEncoder().encode(secret.slice(0, 8)), `${secret.slice(8)}${padding}`],
  });
  await Effect.runPromise(h.redaction.registerValues([secret]));
  // When: the post bracket streams its output and fails.
  const result = await h.run("build");
  // Then: clipping retains the mask, not an unmatched raw secret suffix.
  if (result._tag !== "Failure" || result.failure._tag !== "LandofileEventStepFailedError") {
    throw new Error("expected LandofileEventStepFailedError");
  }
  expect(result.failure.outputTail).toBe(`[redacted]${padding}`);
  expect(result.failure.outputTail).not.toContain(secret.slice(1));
  expect(h.frames.map((frame) => frame.chunk)).toEqual([
    new TextEncoder().encode(secret.slice(0, 8)),
    `${secret.slice(8)}${padding}`,
  ]);
});

test("registers container secrets for the task body after its pre bracket runs", async () => {
  // Given: a pre step after which the container holds a rotated secret.
  const rotated = "rotated-after-pre-private";
  const h = harness({
    tooling: { build: { service: "web", cmd: "echo body" } },
    events: { "pre-build": [{ cmd: "echo before", service: "web" }] },
    appSecrets: (executed) => (executed.includes("echo before") ? [rotated] : ["stale-before-pre-private"]),
  });
  {
    // When: the task runs.
    const result = await h.run("build");
    // Then: the body's read happened after the pre bracket, so the rotated value is masked.
    expect(result._tag).toBe("Success");
    expect((await Effect.runPromise(h.redaction.forProfile("secrets"))).redactString(rotated)).toBe(
      "[redacted]",
    );
  }
});

test("runs an unbracketed task without requiring the event runtime", async () => {
  // Given a task with no declared brackets and no event runtime services
  const h = harness({
    tooling: { build: { service: "web", cmd: "echo body" } },
    omitEventRuntime: true,
  });
  // When the task runs
  const result = await h.run("build");
  // Then the empty-event fast path keeps the run green
  expect(result._tag).toBe("Success");
  expect(h.executed).toEqual(["echo body"]);
});

test("fails a configured bracket when the event runtime is unavailable", async () => {
  // Given a declared bracket but no event runtime services
  const h = harness({
    tooling: { build: { service: "web", cmd: "echo body" } },
    events: { "pre-build": [{ cmd: "echo before", service: "web" }] },
    omitEventRuntime: true,
  });
  // When the task runs
  const result = await h.run("build");
  // Then the bracket refuses loudly instead of being silently dropped
  expect(h.executed).toEqual([]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "LandofileEventStepFailedError", event: "pre-build" },
  });
});

test("never selects a provider for a host-only task and its host-only brackets", async () => {
  // Given a task and brackets that all target the host
  const h = harness({
    tooling: { build: { service: ":host", cmd: "echo body" } },
    events: { "pre-build": [{ cmd: "echo before", service: ":host" }] },
  });
  // When the task runs
  const result = await h.run("build");
  // Then no provider is ever initialized
  expect(result._tag).toBe("Success");
  expect(h.executed).toEqual(["echo before", "echo body"]);
  expect(h.selections).toEqual([]);
});

test.each([
  ["deny", "pre-child"],
  ["deep-deny", "pre-grand"],
  ["deep-allow", "pre-grand"],
  ["allow", "pre-child"],
  ["absent", "pre-child"],
  ["inactive", "pre-child"],
  ["unrelated", "pre-other"],
  ["argv", "pre-child"],
  ["missing", "pre-child"],
  ["unknown", "pre-child"],
  ["lifecycle", "pre-start"],
  ["destroy-only", "pre-destroy"],
] as const)("transitive post-tooling host-hook admission %s via %s", async (mode, hook) => {
  const creates = hook === "pre-start" || hook === "pre-destroy";
  const deep = hook === "pre-grand";
  const prompts: string[] = [];
  const decisions: string[] = [];
  const root = fixtureRoot();
  const dir = PortablePath.make(root);
  const h = harness({
    root,
    inertProcess: true,
    tooling: {
      build: { service: "web", cmd: "fixture-body" },
      child: { service: "web", cmd: "fixture-child" },
      grand: { service: "web", cmd: "fixture-grand" },
      leaf: { service: ":host", cmd: ["fixture-argv"], dir },
    },
    events: {
      ...(deep ? { "pre-child": [{ lando: "app:grand" }] } : {}),
      "post-build": [{ lando: creates ? "app:start" : "app:child" }],
      [hook]: [
        mode === "argv"
          ? { task: "leaf" }
          : mode === "unknown"
            ? { task: "unknown-script" }
            : { service: ":host", cmd: "fixture-hook", dir, if: mode !== "inactive" },
      ],
    },
    approval: promptedApproval(prompts),
  });
  const denied = new ExecutionPolicyError({
    message: "Fixture denied.",
    remediation: "Use a permitted fixture.",
  });
  const host =
    mode === "argv" || mode === "allow" || mode === "deep-allow"
      ? makeHostDecision([mode === "argv" ? "host-argv" : "host-shell"], Effect.void, (cwd) =>
          cwd === root ? Effect.succeed(cwd) : Effect.fail(denied),
        )
      : undefined;
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* h.captured;
        const run = handle.tooling("build");
        if (mode === "absent") return yield* run;
        if (mode === "missing")
          return yield* run.pipe(
            Effect.provideService(ExecutionAdmission, {
              authorizeSecret: () => Effect.die("unexpected secret"),
            }),
          );
        return yield* run.pipe(
          Effect.provideService(ExecutionAdmission, {
            authorizeSecret: () => Effect.die("unexpected secret"),
            ...host,
            authorizeService: h.toolingDecision,
            preflightHost: (kind) => {
              if (decisions.length === 0)
                expect([prompts.length, h.selections.length, h.executed.length]).toEqual([0, 0, 0]);
              decisions.push(kind);
              return host?.preflightHost(kind) ?? Effect.fail(denied);
            },
          }),
        );
      }),
    ),
  );
  if (mode === "missing" || mode === "unknown" || creates) {
    expect([prompts.length, h.selections.length, h.executed.length]).toEqual([0, 0, 0]);
    expect(decisions).toEqual([]);
    expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toMatchObject({
      _tag: "Some",
      value: { _tag: "ExecutionPolicyError" },
    });
    return;
  }
  if (mode === "deny" || mode === "deep-deny") {
    expect({
      prompts: prompts.length,
      selected: h.selections,
      ran: h.executed,
      decisions,
      failure: Cause.findErrorOption(Exit.isFailure(exit) ? exit.cause : Cause.empty),
    }).toEqual({
      prompts: 0,
      selected: [],
      ran: [],
      decisions: ["host-shell"],
      failure: Option.some(denied),
    });
    return;
  }
  expect(Exit.isSuccess(exit), JSON.stringify(exit)).toBe(true);
  expect(h.executed).toEqual(
    mode === "inactive" || mode === "unrelated"
      ? ["fixture-body", "fixture-child"]
      : [
          "fixture-body",
          mode === "argv" ? "fixture-argv" : "fixture-hook",
          ...(deep ? ["fixture-grand"] : []),
          "fixture-child",
        ],
  );
  if (mode === "argv") expect(decisions[0]).toBe("host-argv");
  else if (mode === "allow" || mode === "deep-allow") expect(decisions[0]).toBe("host-shell");
  else expect(decisions).toEqual([]);
});

const countingStore = (reads: string[]): SecretStoreShape => ({
  id: "fixture",
  get: (reference) =>
    Effect.sync(() => {
      reads.push(reference);
      return "synthetic-sentinel";
    }),
  has: () => Effect.die("unexpected fixture store probe"),
  list: Effect.die("unexpected fixture store enumeration"),
});

test.each(["tooling", "exec"] as const)(
  "known invocation environment admission for captured App %s",
  async (receiver) => {
    const prompts: string[] = [];
    const storeReads: string[] = [];
    const execEnvironments: Array<CommandSpec["env"]> = [];
    const h = harness({
      execEnvironments,
      inertProcess: true,
      tooling: { build: { service: "web", cmd: "fixture-body" } },
      approval: promptedApproval(prompts),
      secretStore: countingStore(storeReads),
    });
    const env: Environment = {
      EXPLICIT: "supplied",
      FIRST: { _tag: "BoundText", parts: ["fixture:", { reference: "FIXTURE_FIRST", encoding: "raw" }] },
      SECOND: { _tag: "SecretRef", reference: "FIXTURE_SECOND" },
    };
    const denied = new ExecutionPolicyError({
      message: "Fixture denied.",
      remediation: "Use a permitted fixture.",
    });
    const closed = new ExecutionSessionClosedError({
      message: "Fixture closed.",
      remediation: "Open a fixture.",
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* h.captured;
          const run =
            receiver === "tooling"
              ? handle.tooling("build", { env }).pipe(Effect.asVoid)
              : handle.exec({ command: ["fixture-body"], env }).pipe(Effect.asVoid);
          const counts = () => ({
            prompts: prompts.length,
            selections: h.selections.length,
            inspections: h.inspections.length,
            executed: h.executed.length,
            storeReads: storeReads.length,
          });

          const authorizeService = makeServiceDecision(
            { operations: ["service"], mutableEnvironments: [{ kind: "borrowed", appId: h.plan.id }] },
            Effect.void,
            (intent) => {
              if (intent.target.plan !== h.plan) return;
              if (intent.kind === "handle" && intent.handle !== handle) return;
              if (intent.kind === "dispatch" && !h.selectedProviders.has(intent.provider)) return;
              return "borrowed";
            },
          );
          const serviceDecision = {
            authorizeService: receiver === "exec" ? authorizeService : h.toolingDecision,
          };
          if (receiver === "exec") {
            const before = counts();
            const refusal = yield* run.pipe(
              Effect.provideService(ExecutionAdmission, {
                authorizeSecret: () => Effect.die("unexpected reference"),
              }),
              Effect.flip,
            );
            expect(refusal._tag).toBe("ExecutionPolicyError");
            expect(counts()).toEqual(before);
            for (const stage of ["handle", "app"] as const) {
              const failure = yield* run.pipe(
                Effect.provideService(ExecutionAdmission, {
                  authorizeSecret: () => Effect.die("unexpected reference"),
                  authorizeService: (intent) =>
                    intent.kind === stage ? Effect.fail(denied) : authorizeService(intent),
                }),
                Effect.flip,
              );
              expect(failure).toBe(denied);
              expect(counts()).toEqual(before);
            }
          }
          yield* run.pipe(
            Effect.provideService(ExecutionAdmission, {
              ...serviceDecision,
              authorizeSecret: () => Effect.void,
            }),
          );
          expect(h.selections.length).toBeGreaterThan(0);
          expect(h.executed).toHaveLength(1);
          expect(storeReads).toEqual(["FIXTURE_FIRST", "FIXTURE_SECOND"]);
          if (receiver === "exec") {
            expect(execEnvironments[0]?.EXPLICIT).toBe("supplied");
            expect(execEnvironments[0]?.FIXTURE_MARKER).toBeUndefined();
          }
          const warm = counts();

          for (const [refused, stopAt] of [
            [denied, "FIXTURE_FIRST"],
            [closed, "FIXTURE_SECOND"],
          ] as const) {
            const decisions: string[] = [];
            const exit = yield* run.pipe(
              Effect.provideService(ExecutionAdmission, {
                ...serviceDecision,
                authorizeSecret: (reference) =>
                  Effect.suspend(() => {
                    decisions.push(reference);
                    return reference === stopAt ? Effect.fail(refused) : Effect.void;
                  }),
              }),
              Effect.exit,
            );
            expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toEqual(Option.some(refused));
            expect(decisions).toEqual(
              stopAt === "FIXTURE_FIRST" ? ["FIXTURE_FIRST"] : ["FIXTURE_FIRST", "FIXTURE_SECOND"],
            );
            expect(counts()).toEqual(warm);
          }

          // Approval of the batch cannot replace the resolver's live check.
          const revoked = yield* run.pipe(
            Effect.provideService(ExecutionAdmission, {
              ...serviceDecision,
              authorizeSecret: () =>
                h.selections.length === warm.selections ? Effect.void : Effect.fail(denied),
            }),
            Effect.exit,
          );
          expect(Exit.isFailure(revoked) && Cause.findErrorOption(revoked.cause)).toEqual(
            Option.some(denied),
          );
          expect(h.executed).toHaveLength(1);
          expect(storeReads).toHaveLength(warm.storeReads);

          yield* run;
          expect(h.executed).toHaveLength(2);
          if (receiver === "exec") expect(execEnvironments[1]?.FIXTURE_MARKER).toBe("synthetic");
          expect(storeReads.length).toBeGreaterThan(warm.storeReads);
        }).pipe(
          Effect.provideService(HostExecutionDefaults, {
            cwd: h.plan.root,
            env: { FIXTURE_MARKER: "synthetic" },
            platform: "linux",
          }),
        ),
      ),
    );
  },
);

test("known step environment admission precedes the first command and respects overrides", async () => {
  const prompts: string[] = [];
  const decisions: string[] = [];
  const storeReads: string[] = [];
  const root = fixtureRoot();
  const h = harness({
    root,
    inertProcess: true,
    secretStore: countingStore(storeReads),
    approval: promptedApproval(prompts),
    events: { "post-build": [{ service: ":host", cmd: "fixture-after", dir: PortablePath.make(root) }] },
    tooling: {
      build: {
        service: "web",
        env: { VALUE: "${secret:FIXTURE_SHADOWED}" },
        cmds: [
          { cmd: "fixture-first", env: { VALUE: "literal" } },
          { cmd: "fixture-second", env: { VALUE: "${secret:FIXTURE_STEP}" } },
        ],
      },
    },
  });
  const denied = new ExecutionPolicyError({
    message: "Fixture denied.",
    remediation: "Use a permitted fixture.",
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* h.captured;
        const exit = yield* Effect.exit(handle.tooling("build"));
        expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toEqual(Option.some(denied));
        expect(decisions).toEqual(["FIXTURE_STEP"]);
        expect([prompts, h.selections, h.inspections, h.executed]).toEqual([[], [], [], []]);
        yield* handle.tooling("build", { env: { VALUE: "override" } });
        expect(h.executed).toEqual(["fixture-first", "fixture-second", "fixture-after"]);
        expect(prompts).toHaveLength(1);
        expect(storeReads).toEqual([]);
        expect(decisions).toEqual(["FIXTURE_STEP"]);
      }),
    ).pipe(
      Effect.provideService(ExecutionAdmission, {
        authorizeService: h.toolingDecision,
        ...makeHostDecision(["host-shell"], Effect.void, (cwd) =>
          cwd === h.plan.root ? Effect.succeed(cwd) : Effect.fail(denied),
        ),
        authorizeSecret: (reference) => {
          decisions.push(reference);
          return Effect.fail(denied);
        },
      }),
    ),
  );
});

test.each(["later service", "no grant", "closed at engine"] as const)(
  "private service tooling stops before dispatch for %s",
  async (mode) => {
    const prompts: string[] = [];
    const h = harness({
      inertProcess: true,
      approval: promptedApproval(prompts),
      tooling: {
        build: {
          service: "web",
          cmds: [{ cmd: "first" }, { cmd: "second", service: mode === "later service" ? "worker" : "web" }],
        },
      },
    });
    const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Reopen." });
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* h.captured;
          const run = handle.tooling("build");
          return yield* Effect.flip(
            run.pipe(
              Effect.provideService(ExecutionAdmission, {
                authorizeSecret: () => Effect.die("unexpected"),
                ...(mode === "no grant"
                  ? {}
                  : {
                      authorizeService: (intent) =>
                        mode === "closed at engine" &&
                        intent.kind === "tooling" &&
                        intent.engine !== undefined
                          ? Effect.fail(closed)
                          : h.toolingDecision(intent),
                    }),
              }),
            ),
          );
        }),
      ),
    );
    expect(h.executed).toEqual([]);
    if (mode === "closed at engine") {
      expect(result).toBe(closed);
      expect(h.selections.length).toBeGreaterThan(0);
    } else {
      expect(result._tag).toBe("ExecutionPolicyError");
      expect([prompts, h.selections, h.inspections]).toEqual([[], [], []]);
    }
  },
);

test.each(["allowed", "no hooks", "nested", "ephemeral"] as const)(
  "private service tooling post-hook %s",
  async (mode) => {
    const prompts: string[] = [];
    const h = harness({
      inertProcess: true,
      denyHooks: mode === "no hooks" || mode === "nested",
      approval: promptedApproval(prompts),
      tooling: { build: { service: "web", cmd: "body" }, child: { service: "web", cmd: "child" } },
      events: {
        "post-build": [
          mode === "nested"
            ? { lando: "app:child" }
            : { service: "web", cmd: "after", ...(mode === "ephemeral" ? { ephemeral: true } : {}) },
        ],
      },
    });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* h.captured;
          return yield* handle.tooling("build").pipe(
            Effect.provideService(ExecutionAdmission, {
              authorizeSecret: () => Effect.die("unexpected"),
              authorizeService: h.toolingDecision,
            }),
          );
        }),
      ),
    );
    if (mode === "allowed") {
      expect(exit._tag).toBe("Success");
      expect(h.executed).toEqual(["body", "after"]);
    } else {
      expect([h.executed, prompts, h.selections, h.inspections]).toEqual([[], [], [], []]);
      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: { reasons: [{ error: { _tag: "ExecutionPolicyError" } }] },
      });
    }
  },
);

test("issuing owner checks captured tooling inputs and hooks before the unbound service", async () => {
  const root = fixtureRoot();
  const reads: string[] = [];
  const prompts: string[] = [];
  const h = harness({
    root,
    inertProcess: true,
    tooling: { build: { service: "web", cmd: "fixture-body" } },
    events: { "post-build": [{ service: ":host", cmd: "fixture-hook" }] },
    approval: promptedApproval(prompts),
    secretStore: countingStore(reads),
  });
  const reference = "FIXTURE_INPUT";
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const handle = yield* h.captured;
        const run = handle.tooling("build", { env: { INPUT: { _tag: "SecretRef", reference } } });
        const options = (grantSecret: boolean, grantShell: boolean) =>
          Schema.decodeUnknownSync(ExecutionSessionOptions)({
            workspaceRoot: root,
            policy: {
              operations: ["tooling", "service", "hooks", ...(grantShell ? ["host-shell"] : [])],
              sourceRoots: [root],
              mutableEnvironments: [{ kind: "borrowed", appId: handle.id }],
              secretReferences: grantSecret ? [reference] : [],
            },
          });
        for (const [secret, shell, reason] of [
          [false, true, "secret reference"],
          [true, false, "Host execution"],
          [true, true, "No service environment"],
        ] as const) {
          const owner = yield* retainExecutionOwner(options(secret, shell), () => run);
          const failure = yield* Effect.flip(owner.invoke({ name: "tooling" }, undefined));
          expect(failure).toMatchObject({
            _tag: "ExecutionPolicyError",
            message: expect.stringContaining(reason),
          });
        }
        // Resume a child in the test scope with the original inherited decision.
        // No invocation identity is copied or manually provided.
        for (const afterClose of [false, true]) {
          const resume = yield* Deferred.make<void>();
          const capture = Effect.gen(function* () {
            const owner = yield* retainExecutionOwner(options(true, true), () =>
              Effect.forkIn(Deferred.await(resume).pipe(Effect.andThen(run), Effect.flip), scope),
            );
            return yield* owner.invoke({ name: "capture" }, undefined);
          });
          const late = yield* afterClose ? Effect.scoped(capture) : capture;
          yield* Deferred.succeed(resume, undefined);
          expect((yield* Fiber.join(late))._tag).toBe("ExecutionSessionClosedError");
        }
      }),
    ),
  );
  expect({
    reads,
    prompts,
    selections: h.selections,
    inspections: h.inspections,
    commands: h.executed,
    shells: h.shellCalls,
  }).toEqual({ reads: [], prompts: [], selections: [], inspections: [], commands: [], shells: [] });
});
