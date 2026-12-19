import { expect, test } from "bun:test";
import { AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { ExecChunk } from "@lando/sdk/services";
import { TestRuntimeProvider, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Option, Stream } from "effect";
import { execServiceCommand } from "../../src/operations/exec.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";

const providerId = ProviderId.make("test");
const service = makeServicePlanFixture({
  name: ServiceName.make("worker"),
  type: "node",
  provider: providerId,
});
const target = { app: AppId.make("exec-container-ended"), service: service.name };

const runExec = (chunk: ExecChunk, warnings: ReturnType<typeof makeCommandWarnings>) =>
  execServiceCommand(
    {
      provider: { ...TestRuntimeProvider, execStream: () => Stream.make(chunk) },
      target,
      service,
      options: { command: ["example"] },
    },
    Option.none(),
  ).pipe(
    Effect.provide(testEnvironmentResolverLayer),
    Effect.provide(Events.layerRuntime),
    Effect.provideService(CommandWarnings, warnings),
  );

test.each([
  { state: "running" as const, outcome: /restarted/u },
  { state: "exited" as const, outcome: /stopped \(exited\)/u },
])(
  "publishes one LANDO_EXEC_CONTAINER_ENDED warning when the container $state",
  async ({ state, outcome }) => {
    const warnings = makeCommandWarnings();
    const result = await Effect.runPromise(runExec({ exitCode: 137, containerEnded: { state } }, warnings));

    expect(result).toEqual({ exitCode: 137, stdout: "", stderr: "" });
    expect(result).not.toHaveProperty("containerEnded");
    expect(await Effect.runPromise(warnings.list)).toEqual([
      {
        code: "LANDO_EXEC_CONTAINER_ENDED",
        message: expect.stringMatching(outcome),
        remediation: "Run `lando logs -s worker` to see why the container stopped.",
        context: { service: "worker", state },
      },
    ]);
  },
);

test("does not publish a container-ended warning for a normal SIGKILL exit status", async () => {
  const warnings = makeCommandWarnings();
  const result = await Effect.runPromise(runExec({ exitCode: 137 }, warnings));

  expect(result).toEqual({ exitCode: 137, stdout: "", stderr: "" });
  expect(await Effect.runPromise(warnings.list)).toEqual([]);
});
