import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  PortablePath,
  ServiceName,
  type ToolingInvocationInput,
  type ToolingTaskShape,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry, ShellRunner, StreamFrameSink } from "@lando/sdk/services";
import {
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { prepareToolingInvocation } from "../../src/operations/tooling-prepare.ts";
import { attachEffectiveTooling } from "../../src/planner/effective-tooling.ts";
import * as ProviderExec from "../../src/services/tooling-engine.ts";
import { approvedToolingFixture } from "../_support/project-tooling-approval.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";

const plan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
  id: AppId.make("prepare"),
  name: "prepare",
  slug: "prepare",
  root: AbsolutePath.make(process.cwd()),
  services: {
    [ServiceName.make("worker")]: makeServicePlanFixture({ name: ServiceName.make("worker") }),
    [ServiceName.make("database")]: makeServicePlanFixture({ name: ServiceName.make("database") }),
  },
});

const literalInput = "two words [literal]";

const fixtureShell = ShellRunner.of({
  exec: Effect.fnUntraced(function* (command, options) {
    const sink = yield* Effect.serviceOption(StreamFrameSink);
    if (sink._tag === "None") return yield* Effect.die("Missing tooling output fixture");
    const emit = (stream: "stdout" | "stderr", text: string) =>
      sink.value.emit({ _tag: stream, kind: "bytes", chunk: new TextEncoder().encode(text) });
    let exitCode = 0;
    switch (command) {
      case "printf opaque-sensitive-value":
        yield* emit("stdout", "opaque-sensitive-value");
        break;
      case "printf opaque-sensitive-value 1>&2; exit 7":
        yield* emit("stderr", "opaque-sensitive-value");
        exitCode = 7;
        break;
      case "printf unknown-secret 1>&2; exit 7":
        yield* emit("stderr", "unknown-secret");
        exitCode = 7;
        break;
      case "pwd":
        yield* emit("stdout", options?.cwd ?? process.cwd());
        break;
      case `printf '%s' '${literalInput}'`:
        yield* emit("stdout", literalInput);
        break;
      case "printf '%s' nosuch":
        yield* emit("stdout", "nosuch");
        break;
      case "echo fixture-overflow":
        return yield* emit("stdout", "x".repeat(65_537)).pipe(Effect.andThen(Effect.never));
      default: {
        const bound = Object.values(options?.env ?? {}).find(
          (value): value is string => typeof value === "string",
        );
        if (command.startsWith("printf '%s' ") && bound !== undefined) {
          yield* emit("stdout", bound);
          break;
        }
        return yield* Effect.die("Unexpected shell command in tooling preparation fixture");
      }
    }
    return { exitCode, stdout: "", stderr: "" };
  }),
  run: () => Effect.die("Unexpected direct shell run"),
  runScript: () => Effect.die("Unexpected script run"),
  interactive: () => Effect.die("Unexpected interactive shell"),
});

const run = (
  task: ToolingTaskShape,
  input: ToolingInvocationInput = { _tag: "RawArgv", argv: [] },
  currentPlan = plan,
  shell?: typeof ShellRunner.Service,
) => {
  const root = mkdtempSync(join(tmpdir(), "lando-tooling-prepare-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const layer = Layer.mergeAll(
    shell === undefined ? approvedToolingFixture(root) : Layer.empty,
    testEnvironmentResolverLayer,
    Layer.succeed(RedactionService, makeRedactionService()),
    Layer.succeed(ShellRunner, shell ?? fixtureShell),
    ProviderExec.layer.pipe(Layer.provide(testEnvironmentResolverLayer)),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([plan.provider]),
      }),
    ),
  );
  return Effect.runPromise(
    prepareToolingInvocation({
      plan: { ...currentPlan, root: AbsolutePath.make(root) },
      options: {
        name: "probe",
        lookupKey: "probe",
        task,
        input,
        source: { path: ".lando.yml", task: "probe" },
        agentEnvAllowlist: [],
      },
      sites: authoredInvocationSites(task, "test"),
    }).pipe(Effect.provide(layer), Effect.result),
  );
};

test.each([
  {
    task: { service: "nosuch", cmd: ":" },
    path: "service",
    origin: undefined,
    edit: "tooling.probe.service",
  },
  {
    task: { service: "web", cmds: [{ cmd: ":", service: "nosuch" }] },
    path: "cmds[0].service",
    origin: undefined,
    edit: "tooling.probe.cmds[0].service",
  },
  {
    task: {
      service: "web",
      vars: { TARGET: { sh: "printf '%s' nosuch", service: ":host" } },
      cmds: [{ cmd: ":", service: "{{ vars.TARGET }}" }],
    },
    path: "cmds[0].service",
    origin: "vars.TARGET",
    edit: "tooling.probe.vars.TARGET.sh",
  },
  {
    task: { service: "{{ vars.TARGET }}", vars: { TARGET: "nosuch" }, cmd: ":" },
    path: "service",
    origin: "vars.TARGET",
    edit: "tooling.probe.vars.TARGET",
  },
  {
    task: { service: "web", vars: { TARGET: { sh: ":", service: "nosuch" } }, cmd: ":" },
    path: "vars.TARGET.service",
    origin: undefined,
    edit: "tooling.probe.vars.TARGET.service",
  },
  {
    task: { service: "web", flags: { target: {} }, cmds: [{ cmd: ":", service: ":target" }] },
    argv: ["--target=nosuch"],
    path: "cmds[0].service",
    origin: "--target",
    edit: "--target",
  },
  {
    task: { service: "{{ args.target }}", args: { target: { required: true } }, cmd: ":" },
    argv: ["nosuch"],
    path: "service",
    origin: "arg target",
    edit: "arg target",
  },
] satisfies readonly {
  readonly task: ToolingTaskShape;
  readonly argv?: readonly string[];
  readonly path: string;
  readonly origin: string | undefined;
  readonly edit: string;
}[])("unknown service names the $path target from $origin", async ({ task, argv, path, origin, edit }) => {
  const result = await run(
    task,
    { _tag: "RawArgv", argv: argv ?? [] },
    {
      ...plan,
      primaryService: ServiceName.make("web"),
      services: {
        [ServiceName.make("web")]: makeServicePlanFixture({ name: ServiceName.make("web") }),
        [ServiceName.make("worker")]: makeServicePlanFixture({ name: ServiceName.make("worker") }),
      },
    },
  );

  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingExecError" } });
  if (result._tag !== "Failure") return;
  expect(result.failure.message).toContain(`tooling.probe.${path}`);
  expect(result.failure.message).toContain("nosuch");
  if (origin === undefined) expect(result.failure.message).not.toContain("(from");
  else expect(result.failure.message).toContain(origin);
  expect(result.failure.remediation).toContain(edit);
  expect(result.failure.remediation).toContain("web, worker");
});

test("lowers using the flag-selected service after evaluating authored argv indexes", async () => {
  const task = {
    service: ":target",
    flags: { target: { default: "worker" } },
    cmd: [":local", "tool", "{{ flags.target }}", "two words"],
  };
  const result = await run(
    task,
    undefined,
    attachEffectiveTooling(
      plan,
      { probe: task },
      {
        launcherServices: {
          web: { serviceTypeId: "custom", launchers: { ":local": ["other"] } },
          worker: { serviceTypeId: "custom", launchers: { ":local": ["manager", "exec"] } },
        },
      },
    ),
  );
  expect(result).toMatchObject({
    _tag: "Success",
    success: {
      invocations: [{ service: "worker", commands: [["manager", "exec", "tool", "worker", "two words"]] }],
    },
  });
});

test.each([
  {
    service: "worker",
    cmd: [":unknown", "tool"],
    reason: "launcher-undeclared-marker",
    message: "is not declared",
  },
  { service: "worker", cmd: [":local"], reason: "launcher-missing-command", message: "requires a command" },
  {
    service: "worker",
    cmd: [":local", ":other", "tool"],
    reason: "launcher-chained-marker",
    message: "another launcher marker",
  },
  { service: ":host", cmd: [":local", "tool"], reason: "launcher-unavailable-target", message: "the host" },
  {
    service: "database",
    cmd: [":local", "tool"],
    reason: "launcher-unavailable-target",
    message: "service database (compose)",
  },
])(
  "rejects launcher misuse only in the selected task ($message)",
  async ({ service, cmd, reason, message }) => {
    const badTask = { service, cmd };
    const result = await run(
      badTask,
      undefined,
      attachEffectiveTooling(
        plan,
        { probe: badTask },
        {
          launcherServices: {
            worker: { serviceTypeId: "custom", launchers: { ":local": ["manager"] } },
            database: { serviceTypeId: "compose" },
          },
        },
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ToolingCompileError",
        issues: [{ path: ["tooling", "probe", "cmd"], reason, message: expect.stringContaining(message) }],
      },
    });
  },
);

test("registers a sensitive var before a later var reports it in stderr", async () => {
  const result = await run({
    service: ":host",
    cmd: "echo body",
    vars: {
      A: { sh: "printf opaque-sensitive-value", sensitive: true },
      B: { sh: "printf opaque-sensitive-value 1>&2; exit 7" },
    },
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingExecError", variable: "B", exitCode: 7 },
  });
  expect(JSON.stringify(result)).not.toContain("opaque-sensitive-value");
});

test("registers plan secrets before disclosing declaration keys and authored paths", async () => {
  const secret = "opaque-plan-credential";
  const task = { cmd: "echo", flags: { [secret]: { alias: "q" }, other: { alias: "q" } } };
  const currentPlan = attachEffectiveTooling(
    plan,
    { probe: task, credentials: { env: { API_TOKEN: secret } } },
    {
      provenance: {
        probe: {
          origin: {
            _tag: "Known",
            source: { layer: "local", file: `/app/${secret}/tasks.yml`, path: ["tooling", "probe"] },
          },
          overrides: [],
        },
      },
    },
  );
  const result = await run(task, { _tag: "RawArgv", argv: [] }, currentPlan);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ToolingCompileError",
      omittedIssueCount: 0,
      issues: [
        {
          reason: "alias-collision",
          source: { file: "/app/[redacted]/tasks.yml" },
          related: [
            {
              path: ["tooling", "probe", "flags", "[redacted]", "alias"],
              source: { file: "/app/[redacted]/tasks.yml" },
            },
          ],
        },
      ],
    },
  });
  expect(JSON.stringify(result)).not.toContain(secret);
});

test.each([":host", "worker"])(
  "explicit host var target resets task placement (%s task)",
  async (service) => {
    const result = await run({
      service,
      user: "task-user",
      dir: PortablePath.make("/does-not-exist"),
      cmd: "echo {{ vars.WHERE }}",
      vars: {
        WHERE: { sh: "pwd", service: ":host" },
      },
    });
    expect(result).toMatchObject({ _tag: "Success" });
    if (result._tag !== "Success") return;
    const invocation = result.success.invocations[0];
    const binding = Object.entries(invocation?.env ?? {}).find(
      ([, value]) => typeof value === "string" && value.includes(process.cwd()),
    );
    expect(binding).toBeDefined();
    expect(invocation?.commands[0]?.[2]).toContain(binding?.[0] ?? "<missing>");
  },
);

test("rejects an invalid later var target before any shell command", async () => {
  const result = await run({
    service: ":host",
    cmd: "echo body",
    vars: {
      A: { sh: "exit 8" },
      B: { sh: "echo late", service: ":missing" },
    },
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ToolingCompileError",
      message: expect.stringContaining("tooling.probe.vars.B.service"),
    },
  });
});

test("withholds all diagnostics of a failing sensitive var", async () => {
  const result = await run({
    service: ":host",
    cmd: "echo body",
    vars: {
      API_TOKEN: { sh: "printf unknown-secret 1>&2; exit 7" },
    },
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingExecError", message: expect.stringContaining("withheld") },
  });
  expect(JSON.stringify(result)).not.toContain("unknown-secret");
});

test("only a var whose name counts tokens shows why it failed", async () => {
  const failed = async (name: string, sensitive?: true) =>
    JSON.stringify(
      await run({
        service: ":host",
        cmd: "echo body",
        vars: {
          [name]: {
            sh: "printf unknown-secret 1>&2; exit 7",
            ...(sensitive === undefined ? {} : { sensitive }),
          },
        },
      }),
    );
  expect(await failed("MAX_TOKENS")).toContain("unknown-secret");
  expect(await failed("MAX_TOKENS", true)).not.toContain("unknown-secret");
  for (const name of ["github-tokens", "refresh-tokens", "session-tokens", "NPM_TOKENS"]) {
    const failure = await failed(name);
    expect(failure).toContain("withheld");
    expect(failure).not.toContain("unknown-secret");
  }
});

test("cancels an endless producer when stdout crosses 64 KiB", async () => {
  const result = await run({
    service: ":host",
    cmd: "echo body",
    vars: {
      X: { sh: "echo fixture-overflow" },
    },
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingExecError", variable: "X", message: expect.stringContaining("64 KiB") },
  });
  if (result._tag === "Failure") expect(result.failure).not.toHaveProperty("exitCode");
}, 3000);

test("binds declared input in var shell text before capture and consumes it once", async () => {
  const value = literalInput;
  const result = await run(
    {
      service: ":host",
      flags: { name: {} },
      cmd: "echo {{ vars.VALUE }}",
      vars: { VALUE: { sh: "printf '%s' {{ flags.name }}" } },
    },
    { _tag: "RawArgv", argv: [`--name=${value}`] },
  );
  expect(result).toMatchObject({ _tag: "Success" });
  if (result._tag !== "Success") return;
  const command = result.success.invocations[0]?.commands[0];
  expect(command?.slice(0, 2)).toEqual(["sh", "-c"]);
  expect(command).toHaveLength(4);
  expect(result.success.invocations[0]?.env).toMatchObject({ LANDO_BOUND_VALUE_0: literalInput });
});

test("refuses raw placement before any dynamic command starts", async () => {
  const result = await run({ service: ":host", cmd: "echo prefix{{ raw }}", vars: { X: { sh: "exit 8" } } });
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingCompileError" } });
});

test.each([{ argv: [] }, { argv: ["--unknown"] }, { argv: ["--target=web"] }])(
  "malformed wrapper fails before input binding or dynamic commands for %j",
  async ({ argv }) => {
    const result = await run(
      {
        service: ":host",
        wrapper: true,
        cmd: "exit 9",
        flags: { target: { required: true } },
        vars: { X: { sh: "exit 8" } },
      },
      { _tag: "RawArgv", argv },
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ToolingCompileError", message: expect.stringContaining("wrapper:") },
    });
  },
);

test("missing invocation values name the input and remediation before dynamic commands", async () => {
  const result = await run({
    service: ":host",
    cmd: "echo {{ flags.name }}",
    flags: { name: {} },
    vars: { X: { sh: "exit 8" } },
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ToolingInputError",
      field: "flags.name",
      remediation: expect.stringContaining("default()"),
    },
  });
});

test("a host variable preserves its approval refusal before any shell call", async () => {
  let shellCalls = 0;
  const sentry = () =>
    Effect.sync(() => {
      shellCalls += 1;
      throw new Error("unexpected shell call");
    });
  const result = await run({ service: ":host", cmd: ":", vars: { FIXTURE: { sh: ":" } } }, undefined, plan, {
    exec: sentry,
    run: sentry,
    runScript: sentry,
    interactive: sentry,
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "HostApprovalRequiredError",
    },
  });
  if (result._tag === "Failure" && result.failure._tag === "HostApprovalRequiredError")
    expect(result.failure.items).toContainEqual(expect.objectContaining({ kind: "tooling-var" }));
  expect(shellCalls).toBe(0);
});
