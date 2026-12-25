import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withScenarioContext } from "@lando/core/testing";
import { HostMaintenanceRegistry } from "@lando/engine/runtime/host-maintenance";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { buildPoweroffDocument, poweroff, renderPoweroffResult } from "../../src/cli/commands/poweroff.ts";
import { makePoweroffFixture } from "./poweroff-support";

const providerId = ProviderId.make("lando");
let dataRoot: string;

const planAt = (root: string): AppliedAppPlan =>
  makeAppliedAppPlanFixture({
    id: AppId.make("user-app"),
    name: "user-app",
    slug: "user-app",
    root: AbsolutePath.make(root),
    identity: { appRoot: AbsolutePath.make(root), ownerKey: appIdentityKey("owner", root) },
    provider: providerId,
    services: {},
  });

const serviceAt = (root: string): ServiceRuntimeInfo => ({
  app: AppId.make("user-app"),
  appRoot: AbsolutePath.make(root),
  service: ServiceName.make("web"),
  providerId,
  status: "running",
  containerId: "container-web",
  publications: { status: "unknown" },
  labels: { "dev.lando.data-root": dataRoot },
});

const scratchSummary = (root: string) => ({
  id: "scratch-1",
  app: { kind: "scratch" as const, id: AppId.make("scratch-1"), root: AbsolutePath.make(root) },
  source: { kind: "fork" as const },
  mode: "full" as const,
  created: "2026-08-01T00:00:00.000Z",
  status: "detached" as const,
});

beforeAll(async () => {
  dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-apps-poweroff-")));
});

describe("apps:poweroff command", () => {
  test("exits zero and carries a failed post-stop step in the JSON app result", async () => {
    const result = await Effect.runPromise(
      withScenarioContext({ guideId: "poweroff", scenarioId: "failed-post-stop" }, (context) =>
        Effect.gen(function* () {
          const root = yield* context.fixtures.use("poweroff-demo");
          const file = Bun.file(join(root, ".lando.yml"));
          yield* Effect.tryPromise(async () => {
            await Bun.write(
              file,
              `${await file.text()}\nevents:\n  post-stop:\n    - service: ':host'\n      cmd: exit 7\n`,
            );
          });
          const approved = yield* context.runCli(["app:trust"]);
          expect(approved.exitCode).toBe(0);
          const started = yield* context.runCli(["start"]);
          expect(started.exitCode).toBe(0);
          return yield* context.runCli(["poweroff", "--format=json"]);
        }),
      ),
    );

    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      result: {
        apps: expect.arrayContaining([
          expect.objectContaining({
            kind: "user",
            outcome: "stopped",
            landofileEvents: {
              status: "failed",
              event: "post-stop",
              stepFailure: {
                _tag: "LandofileEventStepFailedError",
                message: expect.any(String),
                remediation: expect.any(String),
              },
            },
          }),
        ]),
      },
    });
    expect(result.exitCode).toBe(0);
  });
  test("stops user apps, destroys scratch apps, then stops the global app", async () => {
    const fixture = await makePoweroffFixture({
      dataRoot,
      services: [serviceAt(dataRoot)],
      appliedPlans: [planAt(dataRoot)],
      scratch: [scratchSummary(dataRoot)],
    });
    const result = await Effect.runPromise(poweroff({ yes: true }).pipe(Effect.provide(fixture.layer)));
    expect(fixture.calls.slice(0, 3)).toEqual([
      `stop:${dataRoot}`,
      "scratch:scratch-1",
      "scratch-reason:scratch-1",
    ]);
    expect(result.apps.map((app) => [app.kind, app.outcome])).toEqual([
      ["user", "stopped"],
      ["scratch", "destroyed"],
      ["global", "unchanged"],
    ]);
    expect(fixture.calls.at(-1)).toBe("runtime");
  });

  test("stops the runtime service once after every app", async () => {
    const fixture = await makePoweroffFixture({
      dataRoot,
      services: [serviceAt(dataRoot)],
      appliedPlans: [planAt(dataRoot)],
    });
    const result = await Effect.runPromise(poweroff().pipe(Effect.provide(fixture.layer)));
    expect(fixture.calls.filter((call) => call === "runtime")).toHaveLength(1);
    expect(fixture.calls.at(-1)).toBe("runtime");
    expect(result.backgroundServices).toEqual({
      stopped: [{ plugin: "@lando/test", pid: 4242 }],
      notStopped: [],
    });
  });

  test("lists what stopped and what is still running, and warns about the latter", async () => {
    const fixture = await makePoweroffFixture({ dataRoot });
    const layer = Layer.merge(
      fixture.layer,
      Layer.succeed(
        HostMaintenanceRegistry,
        HostMaintenanceRegistry.of({
          maintainers: [
            { pluginId: "@lando/a", id: "a", teardown: () => Effect.succeed({ state: "stopped", pid: 1 }) },
            {
              pluginId: "@lando/b",
              id: "b",
              teardown: () => Effect.succeed({ state: "running", executable: "/opt/b", pid: 2 }),
            },
            {
              pluginId: "@lando/c",
              id: "c",
              teardown: () => Effect.succeed({ state: "running", executable: "/opt/c" }),
            },
          ],
        }),
      ),
    );
    const result = await Effect.runPromise(poweroff().pipe(Effect.provide(layer)));
    expect(result.backgroundServices).toEqual({
      stopped: [{ plugin: "@lando/a", pid: 1 }],
      notStopped: [
        { plugin: "@lando/b", executable: "/opt/b", pid: 2 },
        { plugin: "@lando/c", executable: "/opt/c" },
      ],
    });
    expect(renderPoweroffResult(result).split("\n").slice(-2)).toEqual([
      "Stopped Lando's background services",
      "Warning: /opt/b (process 2) and /opt/c are still running. End them, then run `lando poweroff` again.",
    ]);
    const document = buildPoweroffDocument(result);
    expect(document.tone).toBe("warn");
    expect(JSON.stringify(document)).toContain("/opt/b (process 2)");
  });

  test("runs host maintenance with runtime paths and reports its pid", async () => {
    const teardownInputs: Parameters<NonNullable<HostMaintenanceContribution["teardown"]>>[0][] = [];
    const fixture = await makePoweroffFixture({ dataRoot });
    const layer = Layer.merge(
      fixture.layer,
      Layer.succeed(
        HostMaintenanceRegistry,
        HostMaintenanceRegistry.of({
          maintainers: [
            {
              pluginId: "@lando/test",
              id: "fake-runtime",
              teardown: (input) => {
                teardownInputs.push(input);
                return Effect.succeed({ state: "stopped", pid: 4321 });
              },
            },
          ],
        }),
      ),
    );
    const result = await Effect.runPromise(poweroff().pipe(Effect.provide(layer)));
    expect(teardownInputs).toHaveLength(1);
    expect(teardownInputs[0]?.paths.runtimeBinDir).toBe(join(dataRoot, "runtime", "bin"));
    expect(result.backgroundServices.stopped).toEqual([{ plugin: "@lando/test", pid: 4321 }]);
  });

  test("skips host maintenance when the registry is absent", async () => {
    const fixture = await makePoweroffFixture({ dataRoot });
    const layer = Layer.merge(
      fixture.layer,
      Layer.succeed(HostMaintenanceRegistry, HostMaintenanceRegistry.of({ maintainers: [] })),
    );
    const result = await Effect.runPromise(poweroff().pipe(Effect.provide(layer)));
    expect(result.backgroundServices).toEqual({ stopped: [], notStopped: [] });
  });

  test("respects --keep-global and --keep-scratch", async () => {
    const fixture = await makePoweroffFixture({
      dataRoot,
      services: [serviceAt(dataRoot)],
      appliedPlans: [planAt(dataRoot)],
      scratch: [scratchSummary(dataRoot)],
    });
    const result = await Effect.runPromise(
      poweroff({ keepGlobal: true, keepScratch: true }).pipe(Effect.provide(fixture.layer)),
    );
    expect(fixture.calls).toEqual([`stop:${dataRoot}`]);
    expect(result.apps.filter((app) => app.kind === "user")).toHaveLength(1);
    expect(result.keptGlobalApp).toBe(true);
    expect(result.keptScratchApps).toBe(1);
    expect(result.apps.find((app) => app.kind === "global")?.outcome).toBe("skipped");
  });

  test("render shows the runtime stop line only when the runtime stopped", () => {
    const stopped = renderPoweroffResult({
      apps: [
        {
          kind: "user",
          appId: "user-app",
          appRoot: "/srv/user-app",
          providerId: "lando",
          outcome: "stopped",
          servicesStopped: [],
        },
      ],
      keptGlobalApp: false,
      keptScratchApps: 0,
      backgroundServices: { stopped: [{ plugin: "@lando/provider-lando", pid: 1234 }], notStopped: [] },
    });

    const notStopped = renderPoweroffResult({
      apps: [
        {
          kind: "user",
          appId: "user-app",
          appRoot: "/srv/user-app",
          providerId: "lando",
          outcome: "stopped",
          servicesStopped: [],
        },
      ],
      keptGlobalApp: false,
      keptScratchApps: 0,
      backgroundServices: { stopped: [], notStopped: [] },
    });
    expect(stopped.split("\n")).toEqual([notStopped, expect.stringMatching(/\S/u)]);
  });
});

afterAll(async () => {
  if (dataRoot !== undefined) await rm(dataRoot, { recursive: true, force: true });
});
