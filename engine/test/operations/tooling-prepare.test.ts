import { expect, test } from "bun:test";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  PortablePath,
  type ToolingInvocationInput,
  type ToolingTaskShape,
} from "@lando/sdk/schema";
import { ProcessRunner, RuntimeProviderRegistry, ShellRunner, ToolingEngine } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { prepareToolingInvocation } from "../../src/operations/tooling-prepare.ts";
import { attachEffectiveTooling } from "../../src/planner/effective-tooling.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { makeShellRunnerService } from "../../src/services/shell-runner.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

const plan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
  id: AppId.make("prepare"),
  name: "prepare",
  slug: "prepare",
  root: AbsolutePath.make(process.cwd()),
  services: {},
});

const run = (
  task: ToolingTaskShape,
  input: ToolingInvocationInput = { _tag: "RawArgv", argv: [] },
  currentPlan = plan,
  shell?: typeof ShellRunner.Service,
) => {
  const runner = Effect.runSync(ProcessRunner.pipe(Effect.provide(BunProcessRunner.layer)));
  const layer = Layer.mergeAll(
    BunProcessRunner.layer,
    testEnvironmentResolverLayer,
    Layer.succeed(RedactionService, makeRedactionService()),
    Layer.succeed(
      ShellRunner,
      shell ??
        makeShellRunnerService(
          () => {
            throw new Error("unused REPL");
          },
          ownerOnlyFileAccess,
          runner,
        ),
    ),
    Layer.succeed(ToolingEngine, ToolingEngine.of({ id: "unused", run: () => Effect.die("host only") })),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([plan.provider]),
        select: () => Effect.die("host only"),
      }),
    ),
  );
  return Effect.runPromise(
    prepareToolingInvocation({
      plan: currentPlan,
      options: {
        name: "probe",
        lookupKey: "probe",
        task,
        input,
        source: { path: ".lando.yml", task: "probe" },
      },
      sites: authoredInvocationSites(task, "test"),
    }).pipe(Effect.provide(layer), Effect.result),
  );
};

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

test.each([":host", "container"])(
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
    if (result._tag === "Success")
      expect(result.success.invocations[0]?.commands[0]?.[2]).toContain(process.cwd());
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

test("cancels an endless producer when stdout crosses 64 KiB", async () => {
  const result = await run({
    service: ":host",
    cmd: "echo body",
    vars: {
      X: { sh: "yes overflow" },
    },
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingExecError", variable: "X", message: expect.stringContaining("64 KiB") },
  });
  if (result._tag === "Failure") expect(result.failure).not.toHaveProperty("exitCode");
}, 3000);

test("binds declared input in var shell text before capture and consumes it once", async () => {
  const value = "safe; echo INJECTED";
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
  if (result._tag === "Success")
    expect(result.success.invocations[0]?.commands).toEqual([
      ["sh", "-c", "echo 'safe; echo INJECTED' \"$@\"", "lando-tooling"],
    ]);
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
