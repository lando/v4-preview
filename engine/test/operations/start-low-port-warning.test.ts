import { expect, test } from "bun:test";
import { ProviderId } from "@lando/sdk/schema";
import { BuildOrchestrator, RuntimeProviderRegistry, ToolingEngine } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

for (const providerId of ["lando", "docker", "custom-runtime"]) {
  for (const rootless of [true, false]) {
    test(`warns before hooks/builds without rejecting ${providerId}, rootless=${rootless}`, async () => {
      // Given: no capability here proves effective container bind permission.
      const provider = ProviderId.make(providerId);
      const plannedApp = withAuthoredProjectEvents(
        {
          ...plan,
          provider,
          services: {
            [web.name]: {
              ...web,
              provider,
              user: "www-data",
              processUser: { source: "user", user: "www-data" },
              endpoints: [
                { kind: "internal" as const, protocol: "http" as const, port: 80 },
                { kind: "published" as const, protocol: "http" as const, port: 80, publication: {} },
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
      const selectedProvider = await Effect.runPromise(harness.runtimeProviderRegistry.select());

      // When: drive the actual start operation, with an authored hook and both build phases.
      const result = await Effect.runPromise(
        startApp(
          {},
          {
            plan: plannedApp,
            root: plannedApp.root,
            app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
          },
        ).pipe(
          Effect.provideService(CommandWarnings, {
            ...warnings,
            // The event service admits every publication here, so this is where the run records
            // that a warning was reported.
            admit: (warning, safe) => {
              trace.push("warning");
              return warnings.admit(warning, safe);
            },
          }),
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              base: harness.runtimeProviderRegistry,
              select: () =>
                Effect.succeed({
                  ...selectedProvider,
                  id: providerId,
                  capabilities: { ...selectedProvider.capabilities, rootless },
                }),
            }),
          ),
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

      // Then: the advisory is early and non-blocking, once per service/container port.
      expect(result.servicesStarted.map((service) => service.name)).toEqual(["web"]);
      const recorded = await Effect.runPromise(warnings.list);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        code: "LANDO_NONROOT_LOW_PORT_UNVERIFIED",
        context: { service: "web", provider: providerId, user: "www-data", port: "80", policy: "unknown" },
      });
      expect(byTag(harness.events, "message.warn")).toHaveLength(1);
      expect(trace).toEqual([
        "warning",
        "message.warn",
        "pre-app-start",
        "pre-start",
        "hook",
        "build",
        "apply",
        "build-app",
      ]);
    });
  }
}
