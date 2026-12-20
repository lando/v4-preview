import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { selectProcessUserChangedWarnings } from "../../src/operations/process-user-warning.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const worker = ServiceName.make("worker");
const projectUser = { name: "www-data", uid: 33, gid: 33 };

const imageService = (name: ServiceName, extra: Partial<ServicePlan> = {}): ServicePlan =>
  makeServicePlanFixture({
    ...web,
    name,
    type: "php:8.3",
    endpoints: [],
    processUser: { source: "image" },
    ...extra,
  });

const projectService = (name: ServiceName, extra: Partial<ServicePlan> = {}): ServicePlan =>
  imageService(name, {
    projectUser,
    processUser: { source: "project-user", user: "www-data" },
    ...extra,
  });

const baseline = (services: Readonly<Record<string, ServicePlan>>): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services,
    primaryService: web.name,
  });

const desired = (services: Readonly<Record<string, ServicePlan>>): AppPlan =>
  makeExecutableAppPlanFixture({
    ...plan,
    services,
    primaryService: web.name,
  });

describe("selectProcessUserChangedWarnings", () => {
  const previous = baseline({ [web.name]: imageService(web.name), [worker]: imageService(worker) });
  const next = desired({ [web.name]: projectService(web.name), [worker]: projectService(worker) });

  test("warns for image default to project user in the applied slice with service-kind remediation", () => {
    const derived = projectService(worker, {
      provenance: { derivedFrom: web.name },
      name: worker,
    });
    const scheduled = projectService(ServiceName.make("web-schedule"), {
      provenance: { clonedBy: { feature: "schedule.compile", from: String(web.name) } },
    });
    const warnings = selectProcessUserChangedWarnings(
      desired({ [web.name]: next.services[web.name]!, [worker]: derived, "web-schedule": scheduled }),
      baseline({
        [web.name]: imageService(web.name),
        [worker]: imageService(worker),
        "web-schedule": imageService(ServiceName.make("web-schedule")),
      }),
    );
    expect(warnings).toEqual([
      {
        code: "LANDO_PROCESS_USER_CHANGED",
        message:
          "Service `web` will start as `www-data` (project user) instead of using the image's default user. Existing files keep their owners.",
        remediation: expect.stringContaining("services.web.user: root"),
        context: { service: "web", from: "image", to: "www-data" },
      },
      expect.objectContaining({
        context: { service: "worker", from: "image", to: "www-data" },
        remediation: expect.stringContaining("services.web.user: root"),
      }),
      expect.objectContaining({
        context: { service: "web-schedule", from: "image", to: "www-data" },
        remediation: expect.stringContaining("services.web.schedule"),
      }),
    ]);
  });

  test("warns only for services in the applied slice", () => {
    expect(
      selectProcessUserChangedWarnings(desired({ [web.name]: projectService(web.name) }), previous).map(
        ({ context }) => context.service,
      ),
    ).toEqual(["web"]);
  });

  test.each([
    ["no baseline", undefined],
    ["unchanged image identity", desired({ [web.name]: imageService(web.name) })],
    [
      "explicit user change",
      desired({
        [web.name]: imageService(web.name, { user: "root", processUser: { source: "user", user: "root" } }),
      }),
    ],
  ] as const)("skips %s", (_label, current) => {
    expect(
      selectProcessUserChangedWarnings(current ?? desired({}), current === undefined ? undefined : previous),
    ).toEqual([]);
  });

  test("skips another realization and non-user apps", () => {
    expect(
      selectProcessUserChangedWarnings(
        { ...next, identity: { ...next.identity, appRoot: AbsolutePath.make("/srv/other") } } as AppPlan,
        previous,
      ),
    ).toEqual([]);
    expect(selectProcessUserChangedWarnings(next, previous)).toHaveLength(2);
    const scratch = {
      ...next,
      id: AppId.make("scratch-1"),
      extensions: { "@lando/core/scratch": { id: "scratch-1" } },
    };
    expect(selectProcessUserChangedWarnings(scratch as AppPlanBase, previous)).toEqual([]);
  });
});

const operation = async (input: {
  readonly name: "start" | "restart" | "rebuild";
  readonly services?: ReadonlyArray<ServiceName>;
  readonly plannedApp: AppPlan;
  readonly appliedPlans?: ReadonlyArray<AppPlanBase>;
}) => {
  const warnings = makeCommandWarnings();
  const harness = makeHarness({
    plannedApp: input.plannedApp,
    ...(input.appliedPlans === undefined ? {} : { appliedPlans: input.appliedPlans }),
    ...(input.services === undefined
      ? {}
      : {
          resolveAppliedPlan: () =>
            Effect.succeed(input.appliedPlans?.find((entry) => entry.id === input.plannedApp.id)),
        }),
  });
  const target = {
    plan: input.plannedApp,
    root: input.plannedApp.root,
    app: { kind: "user" as const, id: input.plannedApp.id, root: input.plannedApp.root },
  };
  const call =
    input.name === "start"
      ? startApp(input.services === undefined ? {} : { services: [...input.services] }, target)
      : input.name === "restart"
        ? restartApp(input.services === undefined ? {} : { services: [...input.services] }, target)
        : rebuildApp(input.services === undefined ? {} : { services: [...input.services] }, target);
  const result = await Effect.runPromise(
    call.pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(harness.layer)),
  );
  return {
    result,
    warnings: await Effect.runPromise(warnings.list),
    events: byTag(harness.events, "message.warn"),
  };
};

const previous = baseline({
  [web.name]: imageService(web.name),
  [worker]: imageService(worker),
});
const next = desired({
  [web.name]: projectService(web.name),
  [worker]: projectService(worker),
});
const changedOnlyWeb = desired({
  [web.name]: projectService(web.name),
  [worker]: imageService(worker),
});

test("a whole start warns before apply for each service whose image default became the project user", async () => {
  const run = await operation({ name: "start", plannedApp: next, appliedPlans: [previous] });
  expect(run.result.servicesStarted.map(({ name }) => name).sort()).toEqual(["web", "worker"]);
  expect(run.warnings.map(({ code, context }) => [code, context?.service])).toEqual([
    ["LANDO_PROCESS_USER_CHANGED", "web"],
    ["LANDO_PROCESS_USER_CHANGED", "worker"],
  ]);
  expect(run.events).toHaveLength(2);
});

test("a selected start warns only for the selected service", async () => {
  const run = await operation({
    name: "start",
    services: [web.name],
    plannedApp: next,
    appliedPlans: [previous],
  });
  expect(run.warnings.map(({ context }) => context?.service)).toEqual(["web"]);
  expect(run.result.servicesStarted.map(({ name }) => name)).toEqual(["web"]);
});

test("a selected relaunch warns for its selected service", async () => {
  for (const name of ["restart", "rebuild"] as const) {
    const run = await operation({
      name,
      services: [web.name],
      plannedApp: changedOnlyWeb,
      appliedPlans: [previous],
    });
    expect(run.warnings.map(({ code, context }) => [code, context?.service])).toEqual([
      ["LANDO_PROCESS_USER_CHANGED", "web"],
    ]);
  }
});

test("a first create and an unchanged identity warn nothing", async () => {
  expect((await operation({ name: "start", plannedApp: next, appliedPlans: [] })).warnings).toEqual([]);
  const unchanged = desired({
    [web.name]: projectService(web.name),
    [worker]: projectService(worker),
  });
  expect(
    (
      await operation({
        name: "start",
        plannedApp: unchanged,
        appliedPlans: [unchanged],
      })
    ).warnings,
  ).toEqual([]);
});

test("a deliberate user override warns nothing", async () => {
  const explicit = desired({
    [web.name]: imageService(web.name, {
      user: "root",
      projectUser,
      processUser: { source: "user", user: "root" },
    }),
  });
  const run = await operation({
    name: "start",
    plannedApp: explicit,
    appliedPlans: [baseline({ [web.name]: imageService(web.name, { projectUser }) })],
  });
  expect(run.warnings.map(({ code }) => code)).not.toContain("LANDO_PROCESS_USER_CHANGED");
});
