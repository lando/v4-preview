import { expect, test } from "bun:test";
import { ExecutionSessionClosedError } from "@lando/sdk/errors";
import { AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { EnvironmentValueResolver } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Option, Result, Stream } from "effect";
import { ExecutionAdmission, makeServiceDecision } from "../../src/execution/admission.ts";
import { execServiceCommand } from "../../src/operations/exec.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";

const raw = makeServicePlanFixture({
  name: ServiceName.make("web"),
  type: "node",
  provider: ProviderId.make("test"),
});
const plan = makeAppPlanFixture({ id: AppId.make("synthetic"), services: { [raw.name]: raw } });
const service = plan.services[raw.name];
if (!service) throw new Error("Missing fixture service");

test.each([
  "legacy",
  "borrowed",
  "owned",
  "secret only",
  "no service",
  "no mutation",
  "other app",
  "unverified",
  "foreign plan",
  "foreign service",
  "foreign provider",
  "closure",
  "replaced user",
  "replaced container",
] as const)("service command checks before resolution and at subscription for %s", async (mode) => {
  const calls = { opens: 0, dispatch: 0, pulls: 0 };
  const target = {
    plan: mode === "foreign plan" ? { ...plan } : plan,
    app: plan.id,
    service: service.name,
    user: "fixture",
    expectedContainerId: "fixture",
  };
  const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Reopen." });
  let active = true;
  const provider = {
    ...TestRuntimeProvider,
    execStream: () => {
      calls.dispatch++;
      return Stream.suspend(() => {
        calls.pulls++;
        return Stream.make({ exitCode: 8 });
      });
    },
  };
  const authorizeService = makeServiceDecision(
    {
      operations: mode === "no service" ? ["host-argv"] : ["service"],
      mutableEnvironments:
        mode === "no mutation"
          ? []
          : mode === "owned"
            ? [{ kind: "owned" }]
            : [{ kind: "borrowed", appId: mode === "other app" ? "other" : plan.id }],
    },
    Effect.suspend(() => (active ? Effect.void : Effect.fail(closed))),
    (intent) => {
      if (
        mode === "unverified" ||
        intent.kind !== "dispatch" ||
        intent.target !== target ||
        intent.target.plan !== plan ||
        intent.service !== service ||
        intent.provider !== provider ||
        intent.target.user !== "fixture" ||
        intent.target.expectedContainerId !== "fixture"
      )
        return;
      return mode === "owned" ? "owned" : "borrowed";
    },
  );
  const command = execServiceCommand(
    {
      provider: mode === "foreign provider" ? { ...provider } : provider,
      service: mode === "foreign service" ? { ...service } : service,
      target,
      options: { command: ["fixture"] },
    },
    Option.none(),
  ).pipe(
    Effect.provideService(HostExecutionDefaults, { cwd: "/fixture", env: {}, platform: "linux" }),
    Effect.provideService(EnvironmentValueResolver, {
      openSession: () =>
        Effect.sync(() => {
          calls.opens++;
          if (mode === "closure") active = false;
          if (mode === "replaced user") target.user = "other";
          if (mode === "replaced container") target.expectedContainerId = "other";
          return {
            resolveEnvironment: () => Effect.succeed({}),
            resolveSecretFiles: () => Effect.die("unexpected"),
            resolveBuildSecrets: () => Effect.die("unexpected"),
          };
        }),
    }),
  );
  const result = await Effect.runPromise(
    Effect.result(
      mode === "legacy"
        ? command
        : command.pipe(
            Effect.provideService(ExecutionAdmission, {
              ...(mode === "secret only" ? {} : { authorizeService }),
              authorizeSecret: () => Effect.die("unexpected"),
            }),
          ),
    ),
  );
  if (["legacy", "owned", "borrowed"].includes(mode)) {
    expect(calls).toEqual({ opens: 1, dispatch: 1, pulls: 1 });
    expect(Result.isSuccess(result) && result.success.exitCode).toBe(8);
  } else {
    expect(calls).toEqual({
      opens: ["closure", "replaced user", "replaced container"].includes(mode) ? 1 : 0,
      dispatch: 0,
      pulls: 0,
    });
    if (!Result.isFailure(result)) throw new Error("unexpected service access");
    if (mode === "closure") expect(result.failure).toBe(closed);
    else expect(result.failure._tag).toBe("ExecutionPolicyError");
  }
});
