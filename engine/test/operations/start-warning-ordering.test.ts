import { expect, test } from "bun:test";
import { PortablePath } from "@lando/sdk/schema";
import { BuildOrchestrator, ToolingEngine } from "@lando/sdk/services";
import { Effect } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

test("start records and publishes its helper-command warning before hooks and builds", async () => {
  const plannedApp = withAuthoredProjectEvents(
    {
      ...plan,
      services: {
        [web.name]: {
          ...web,
          mounts: [
            {
              type: "bind",
              origin: "authored",
              source: plan.root,
              realization: "passthrough",
              target: PortablePath.make("/usr/local/bin"),
              readOnly: false,
            },
          ],
        },
      },
    },
    { "pre-start": ["hook"] },
  );
  const trace: string[] = [];
  const warnings = makeCommandWarnings();
  const harness = makeHarness({
    plannedApp,
    onPublish: (event) =>
      Effect.sync(() => {
        if (["pre-app-start", "pre-start", "message.warn"].includes(event._tag)) trace.push(event._tag);
      }),
    onApply: () => trace.push("apply"),
  });

  const result = await Effect.runPromise(
    startApp(
      {},
      {
        plan: plannedApp,
        root: plannedApp.root,
        app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
      },
    ).pipe(
      Effect.provideService(CommandWarnings, warnings),
      Effect.provideService(BuildOrchestrator, {
        build: (appPlan) =>
          Effect.sync(() => {
            trace.push("build");
            return { plan: appPlan, artifacts: new Map() };
          }),
        buildApp: () =>
          Effect.sync(() => {
            trace.push("build-app");
          }),
      }),
      Effect.provideService(ToolingEngine, {
        id: "recording",
        run: (invocation) =>
          Effect.sync(() => {
            trace.push("hook");
            return {
              tool: invocation.tool,
              service: invocation.service ?? web.name,
              exitCode: 0,
              stdout: "",
              stderr: "",
            };
          }),
      }),
      Effect.provide(harness.layer),
    ),
  );

  expect(result.servicesStarted.map((service) => service.name)).toEqual(["web"]);
  const recorded = await Effect.runPromise(warnings.list);
  expect(recorded.map(({ code, context }) => [code, context?.service, context?.mount])).toEqual([
    ["LANDO_HELPER_COMMANDS_UNAVAILABLE", "web", "/usr/local/bin"],
  ]);
  expect(byTag(harness.events, "message.warn").map(({ code }) => code)).toEqual([
    "LANDO_HELPER_COMMANDS_UNAVAILABLE",
  ]);
  expect(trace).toEqual([
    "message.warn",
    "pre-app-start",
    "pre-start",
    "hook",
    "build",
    "apply",
    "build-app",
  ]);
});
