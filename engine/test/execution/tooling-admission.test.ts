import { expect, test } from "bun:test";
import { ExecutionSessionClosedError } from "@lando/sdk/errors";
import { AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  type CommandSpec,
  EnvironmentValueResolver,
  RuntimeProviderRegistry,
  ToolingEngine,
  type ToolingInvocation,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Result, Stream } from "effect";
import { ExecutionAdmission, makeServiceDecision } from "../../src/execution/admission.ts";
import { executeToolingInvocations } from "../../src/operations/tooling-compile.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { layer, runEphemeralToolingInvocation } from "../../src/services/tooling-engine.ts";

const web = makeServicePlanFixture({
  name: ServiceName.make("web"),
  type: "node",
  provider: ProviderId.make("test"),
});
const plan = makeAppPlanFixture({
  id: AppId.make("synthetic"),
  primaryService: web.name,
  services: { [web.name]: web },
});
const service = plan.services[web.name];
if (!service) throw new Error("Missing fixture service");

const invocation: ToolingInvocation = {
  tool: "fixture",
  user: "fixture",
  commands: [["first"], ["second"]],
  env: { FIXTURE: "yes" },
};

const resolver = (onOpen: () => void) =>
  EnvironmentValueResolver.of({
    openSession: () =>
      Effect.sync(() => {
        onOpen();
        return {
          resolveEnvironment: () => Effect.succeed({}),
          resolveSecretFiles: () => Effect.die("unexpected"),
          resolveBuildSecrets: () => Effect.die("unexpected"),
        };
      }),
  });

const denied = [
  "no tooling",
  "no service",
  "no mutation",
  "unverified",
  "borrowed",
  "foreign provider",
  "foreign plan",
  "ephemeral",
] as const;

const run = async (
  mode: (typeof denied)[number] | "legacy" | "owned" | "close on open" | "close between commands",
) => {
  const commands: CommandSpec["command"][] = [];
  const calls = { opens: 0, commands };
  let active = true;
  const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Reopen." });
  const dispatch = (_target: unknown, spec: CommandSpec) => {
    commands.push(spec.command);
    return Stream.suspend(() => {
      if (mode === "close between commands") active = false;
      return Stream.make({ exitCode: commands.length === 1 ? 0 : 8 });
    });
  };
  const provider = { ...TestRuntimeProvider, execStream: dispatch };
  const authorizeService = makeServiceDecision(
    {
      operations:
        mode === "no tooling" ? ["service"] : mode === "no service" ? ["tooling"] : ["service", "tooling"],
      mutableEnvironments:
        mode === "no mutation"
          ? []
          : mode === "borrowed"
            ? [{ kind: "owned" }, { kind: "borrowed", appId: plan.id }]
            : [{ kind: "owned" }],
    },
    Effect.suspend(() => (active ? Effect.void : Effect.fail(closed))),
    (intent) =>
      mode !== "unverified" &&
      intent.kind === "tooling" &&
      intent.target.plan === plan &&
      intent.provider === provider &&
      intent.service === service &&
      intent.target.user === "fixture"
        ? mode === "borrowed"
          ? "borrowed"
          : "owned"
        : undefined,
  );
  const command = (
    mode === "ephemeral"
      ? runEphemeralToolingInvocation(invocation, plan, provider, dispatch)
      : Effect.flatMap(ToolingEngine, (engine) =>
          engine.run(
            invocation,
            mode === "foreign plan" ? { ...plan } : plan,
            mode === "foreign provider" ? { ...provider } : provider,
          ),
        ).pipe(Effect.provide(layer))
  ).pipe(
    Effect.provideService(HostExecutionDefaults, { cwd: "/fixture", env: {}, platform: "linux" }),
    Effect.provideService(
      EnvironmentValueResolver,
      resolver(() => {
        calls.opens++;
        if (mode === "close on open") active = false;
      }),
    ),
  );
  const result = await Effect.runPromise(
    Effect.result(
      mode === "legacy"
        ? command
        : command.pipe(
            Effect.provideService(ExecutionAdmission, {
              authorizeService,
              authorizeSecret: () => Effect.die("unexpected"),
            }),
          ),
    ),
  );
  return { result, calls, closed };
};

test.each(denied)("tooling refuses %s before opening a resolver", async (mode) => {
  const { result, calls } = await run(mode);
  expect(calls).toEqual({ opens: 0, commands: [] });
  expect(Result.isFailure(result) && result.failure._tag).toBe("ExecutionPolicyError");
});

test.each(["legacy", "owned"] as const)(
  "tooling preserves primary service and nonzero exit for %s",
  async (mode) => {
    const { result, calls } = await run(mode);
    expect(calls).toEqual({ opens: 1, commands: [...invocation.commands] });
    expect(Result.isSuccess(result) && result.success.service).toBe(service.name);
    expect(Result.isSuccess(result) && result.success.exitCode).toBe(8);
  },
);

test.each(["close on open", "close between commands"] as const)(
  "tooling preserves the original refusal for %s",
  async (mode) => {
    const { result, calls, closed } = await run(mode);
    expect(calls).toEqual({ opens: 1, commands: mode === "close on open" ? [] : [["first"]] });
    expect(Result.isFailure(result) && result.failure).toBe(closed);
  },
);

test.each(["legacy", "owned", "foreign engine"] as const)(
  "compiled tooling checks the selected engine before resolution and limits preparation for %s",
  async (mode) => {
    const calls = { opens: 0, prepares: 0, runs: 0 };
    const engine = ToolingEngine.of({
      id: "fixture",
      run: () => {
        calls.runs++;
        return Effect.succeed({
          tool: invocation.tool,
          service: service.name,
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      },
    });
    const authorizeService = makeServiceDecision(
      { operations: ["service", "tooling"], mutableEnvironments: [{ kind: "owned" }] },
      Effect.void,
      (intent) =>
        intent.kind === "tooling" &&
        intent.target.plan === plan &&
        intent.service === service &&
        ((intent.provider === undefined && intent.engine === undefined) ||
          (intent.provider === TestRuntimeProvider && intent.engine === engine))
          ? "owned"
          : undefined,
    );
    const command = executeToolingInvocations({
      plan,
      tool: invocation.tool,
      invocations: [{ ...invocation, whenStopped: "start" }],
      requiresProvider: true,
      provider: TestRuntimeProvider,
      prepareContainerStep: () => {
        calls.prepares++;
        return Effect.succeed({ refreshed: false, started: [], parked: [], inconclusive: false });
      },
    }).pipe(
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({ readAppliedPlanStrict: () => Effect.succeed(undefined) }),
      ),
      Effect.provideService(ToolingEngine, mode === "foreign engine" ? { ...engine } : engine),
      Effect.provideService(
        EnvironmentValueResolver,
        resolver(() => calls.opens++),
      ),
      Effect.provideService(
        ExecutionAdmission,
        mode === "legacy" ? undefined : { authorizeService, authorizeSecret: () => Effect.die("unexpected") },
      ),
      Effect.scoped,
      Effect.result,
    );
    const result = await Effect.runPromise(command);
    if (mode === "foreign engine") {
      expect(calls).toEqual({ opens: 0, prepares: 0, runs: 0 });
      expect(Result.isFailure(result) && result.failure._tag).toBe("ExecutionPolicyError");
    } else {
      expect(calls).toEqual({ opens: 1, prepares: mode === "legacy" ? 1 : 0, runs: 1 });
      expect(Result.isSuccess(result)).toBe(true);
    }
  },
);
