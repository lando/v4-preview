import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { infoApp } from "../../src/operations/info.ts";
import { logsApp } from "../../src/operations/logs.ts";
import { plan as basePlan, makeHarness, web } from "./start-progress-topology-support.ts";

test.each([
  { command: "info", hasApplied: true },
  { command: "info", hasApplied: false },
  { command: "logs", hasApplied: true },
  { command: "logs", hasApplied: false },
] as const)("$command resolves state once with applied=$hasApplied", async ({ command, hasApplied }) => {
  const root = AbsolutePath.make(mkdtempSync(join(tmpdir(), "lando-single-read-")));
  const plan = {
    ...basePlan,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
  };
  writeFileSync(join(root, ".lando.yml"), `name: ${plan.name}\nservices: {}\n`);
  const harness = makeHarness({
    plannedApp: plan,
    appliedPlans: hasApplied ? [plan] : [],
    resolveAppliedPlan: () => Effect.succeed(hasApplied ? plan : undefined),
    inspect: ({ service }) =>
      Effect.succeed({
        app: plan.id,
        service,
        providerId: plan.provider,
        status: hasApplied ? "running" : "absent",
        publications: { status: "missing" },
      }),
    logs: ({ service }) =>
      hasApplied ? Stream.make({ service, stream: "stdout", line: "ready" }) : Stream.empty,
  });
  let loads = 0;
  let resolutions = 0;
  let placements = 0;
  let strictReads = 0;
  const registry = makeTestRuntimeProviderRegistry({
    base: harness.runtimeProviderRegistry,
    resolveAppliedPlan: (...args) =>
      Effect.sync(() => resolutions++).pipe(
        Effect.andThen(harness.runtimeProviderRegistry.resolveAppliedPlan(...args)),
      ),
    appliedPlansFor: (...args) =>
      Effect.sync(() => placements++).pipe(
        Effect.andThen(harness.runtimeProviderRegistry.appliedPlansFor(...args)),
      ),
    readAppliedPlanStrict: (...args) =>
      Effect.sync(() => strictReads++).pipe(
        Effect.andThen(harness.runtimeProviderRegistry.readAppliedPlanStrict(...args)),
      ),
  });
  try {
    await Effect.runPromise(
      withResolvedCwd(
        plan.root,
        Effect.gen(function* () {
          const service = yield* LandofileService;
          const load = Effect.sync(() => loads++).pipe(Effect.andThen(service.discover));
          if (command === "info") {
            const result = yield* infoApp().pipe(Effect.provideService(LandofileService, { discover: load }));
            expect(result.app).toBe(plan.name);
            expect(result.services.map(({ service, status }) => ({ service, status }))).toEqual([
              { service: web.name, status: hasApplied ? "running" : "stopped" },
            ]);
          } else {
            const result = yield* logsApp({ services: [web.name] }).pipe(
              Effect.provideService(LandofileService, { discover: load }),
            );
            expect(result.app).toBe(plan.name);
            expect(result.lines).toEqual(
              hasApplied ? [{ service: web.name, stream: "stdout", line: "ready" }] : [],
            );
          }
        }),
      ).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(harness.layer)),
    );
    expect({ loads, resolutions, placements, strictReads }).toEqual({
      loads: command === "info" || !hasApplied ? 1 : 0,
      resolutions: 1,
      placements: 0,
      strictReads: command === "info" ? 1 : 0,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});
