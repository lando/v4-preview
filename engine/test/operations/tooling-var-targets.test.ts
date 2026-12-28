import { expect, test } from "bun:test";
import { normalizeToolingTask } from "@lando/landofile/tooling-normalize";
import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  PortablePath,
  ServiceName,
} from "@lando/sdk/schema";
import { type CommandSpec, type ExecTarget, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import { makeDynamicToolingVarResolver } from "../../src/operations/tooling-dynamic-vars.ts";
import { admitToolingTask } from "../../src/operations/tooling-input-admission.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import * as ProviderExec from "../../src/services/tooling-engine.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";

test.each([":host", "worker"])(
  "explicit container var resets placement from %s in a subdirectory",
  async (service) => {
    const plan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
      id: AppId.make("targets"),
      name: "targets",
      slug: "targets",
      root: AbsolutePath.make("/project"),
      primaryService: ServiceName.make("worker"),
      services: {
        [ServiceName.make("worker")]: makeServicePlanFixture({
          name: ServiceName.make("worker"),
          type: "node",
          mounts: [
            {
              type: "bind",
              source: "/project",
              target: PortablePath.make("/app"),
              role: "app",
              readOnly: false,
              realization: "passthrough",
            },
          ],
        }),
      },
    });
    const calls: { readonly target: ExecTarget; readonly spec: CommandSpec }[] = [];
    const provider = {
      ...TestRuntimeProvider,
      execStream: (target: ExecTarget, spec: CommandSpec) => {
        calls.push({ target, spec });
        return Stream.make(
          { kind: "stdout" as const, chunk: new TextEncoder().encode("captured") },
          { exitCode: 0 },
        );
      },
    };
    const layer = Layer.mergeAll(
      testEnvironmentResolverLayer,
      ProviderExec.layer.pipe(Layer.provide(testEnvironmentResolverLayer)),
      Layer.succeed(HostExecutionDefaults, { cwd: "/project/subdir", env: {}, platform: "linux" }),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([plan.provider]),
          select: () => Effect.succeed(provider),
        }),
      ),
    );
    const task = {
      service,
      user: "task-user",
      dir: PortablePath.make("/task-dir"),
      cmd: "echo body",
      vars: { V: { sh: "compute", service: "worker" } },
    };
    const options = {
      name: "probe",
      lookupKey: "probe",
      task,
      source: { path: ".lando.yml", task: "probe" },
      agentEnvAllowlist: [],
    };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const admitted = yield* admitToolingTask(options);
        const resolver = makeDynamicToolingVarResolver({ plan, options, admitted });
        return yield* resolver({ name: "V", command: "compute", task });
      }).pipe(Effect.provide(layer)),
    );
    expect(result).toBe("captured");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.target.user).toBeUndefined();
    expect(calls[0]?.spec.cwd).toBe("/app/subdir");
    expect(normalizeToolingTask("probe", task)._tag).toBe("Success");
  },
);
