import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { ToolingExecError } from "@lando/sdk/errors";
import {
  type AppPlan,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import type { LogTarget } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Option, Stream } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { logsApp, logsAppForTarget } from "../../src/operations/logs.ts";
import { plan as applied, makeHarness, web } from "./start-progress-topology-support.ts";

// The Landofile now also plans a dependency-environment job and a worker. The start that added them
// failed, so the applied plan has neither.
const job: ServicePlan = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("python-env"),
  endpoints: [],
  extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "python", consumers: ["web"] } },
});
const worker: ServicePlan = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("worker"),
  endpoints: [],
});
const desired: AppPlan = makeAppPlanFixture({
  ...applied,
  services: { ...applied.services, [job.name]: job, [worker.name]: worker },
  primaryService: applied.primaryService,
});

const dataRoots: string[] = [];
afterAll(() => {
  for (const root of dataRoots) rmSync(root, { recursive: true, force: true });
});

const readFromCli: typeof logsApp = (options) => withResolvedCwd(applied.root, logsApp(options));
const readFromHandle: typeof logsApp = (options) =>
  logsAppForTarget(options, {
    plan: desired,
    root: desired.root,
    app: { kind: "user", id: desired.id, root: desired.root },
  });

const readLogs = (services: ReadonlyArray<ServiceName>, read = readFromCli) => {
  const targets: LogTarget[] = [];
  const harness = makeHarness({
    plannedApp: desired,
    resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(applied)),
    appliedPlans: [appliedPlanRecord(applied)],
    logs: (target) => {
      targets.push(target);
      return Stream.make({ service: target.service, stream: "stdout" as const, line: "ready" });
    },
  });
  dataRoots.push(harness.userDataRoot);
  return Effect.runPromiseExit(read({ services }).pipe(Effect.provide(harness.layer))).then((exit) => ({
    exit,
    targets,
  }));
};

describe("logs for a service the applied plan lacks", () => {
  test("reads a requested dependency-environment job alongside an applied service", async () => {
    // When the job is requested together with a service that was applied.
    const { exit, targets } = await readLogs([job.name, web.name]);

    // Then both are read, and the plan handed to the provider gains the job but not the worker.
    expect(exit._tag).toBe("Success");
    expect(targets.map((target) => String(target.service))).toEqual(["web", "python-env"]);
    expect(targets.map((target) => Object.keys(target.plan?.services ?? {}))).toEqual([
      ["web", "python-env"],
      ["web", "python-env"],
    ]);
  });

  test.each([
    { caller: "the CLI", read: readFromCli },
    { caller: "a library handle", read: readFromHandle },
  ])("reads a service whose first start failed for $caller", async ({ read }) => {
    const { exit, targets } = await readLogs([worker.name], read);

    expect(exit).toMatchObject({
      _tag: "Success",
      value: { lines: [{ service: "worker", line: "ready" }] },
    });
    expect(targets.map((target) => Object.keys(target.plan?.services ?? {}))).toEqual([["web", "worker"]]);
  });

  test("refuses a service neither plan has, even next to one the Landofile adds", async () => {
    const { exit, targets } = await readLogs([worker.name, ServiceName.make("nope")]);

    expect(targets).toEqual([]);
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(ToolingExecError);
    expect(error).toMatchObject({
      message: "logs: service nope is not in the app plan (available: web, worker).",
    });
  });
});
