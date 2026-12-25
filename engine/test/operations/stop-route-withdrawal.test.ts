import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeLandoPaths } from "@lando/paths";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { HostApprovalRequiredError, ProxyError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppRouteOwner,
  ProviderId,
  appIdentityKey,
} from "@lando/sdk/schema";
import { PathsService, RouterService } from "@lando/sdk/services";
import { startChildTaskId } from "@lando/sdk/task-progress";
import { TestRouterService, makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Exit } from "effect";

import type { ResolvedAppTarget } from "../../src/landofile/app-resolution.ts";
import { routeOwnerFromRoot } from "../../src/lifecycle/route-owner.ts";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { executeTeardown } from "../../src/operations/destroy-execute.ts";
import type { TeardownPlan } from "../../src/operations/destroy-plan.ts";
import { destroyTreeId } from "../../src/operations/destroy-progress.ts";
import { haltAppRuntime, stopAppForTarget } from "../../src/operations/stop.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { layerUnavailable } from "../../src/subsystems/proxy/api.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import {
  plan as destroyPlan,
  makeHarness as makeDestroyHarness,
} from "./destroy-progress-topology-support.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { byTag, makeHarness, plan } from "./start-progress-topology-support.ts";

const recordingRouter = (calls: string[]) => ({
  ...TestRouterService,
  setup: () => Effect.die("route withdrawal must not set up the router"),
  prepare: () => Effect.die("route withdrawal must not prepare the router"),
  applyRoutes: () => Effect.die("route withdrawal must not apply routes"),
  removeRoutes: (owner: AppRouteOwner) => Effect.sync(() => void calls.push(`remove:${owner.ownerKey}`)),
  reconcileAppNetworks: Effect.sync(() => {
    calls.push("networks");
    return { failed: [] };
  }),
});

const route = (app: AppPlan): AppPlan["routes"][number] => {
  const service = Object.values(app.services)[0];
  if (service === undefined) throw new TypeError("fixture plan has no service");
  return {
    hostname: `${app.slug}.lndo.site`,
    priority: 2,
    scheme: "http",
    service: service.name,
    backend: { service: service.name, protocol: "http", port: 80 },
  };
};

const withBase = async (use: (base: string) => Promise<void>) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-stop-route-withdrawal-")));
  try {
    await use(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
};

const appAt = (root: AbsolutePath): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    primaryService: plan.primaryService,
  });

/** A target whose post-stop hook invokes a command, so a test decides how that command ends. */
const postStopTarget = () => {
  const hooked = withAuthoredProjectEvents(plan, { "post-stop": [{ command: "app:info" }] });
  return {
    plan: hooked,
    root: hooked.root,
    app: { kind: "user", id: hooked.id, root: hooked.root },
    landofile: literalTestLandofile({ name: hooked.name, services: {} }, hooked.root),
  } satisfies ResolvedAppTarget;
};

describe("public stop route withdrawal", () => {
  test("running stop withdraws the plan owner's routes after destroying containers", async () => {
    // Given a running applied app
    const calls: string[] = [];
    const harness = makeHarness({ onDestroy: () => void calls.push("destroy") });
    const target = { plan, root: plan.root, app: { kind: "user" as const, id: plan.id, root: plan.root } };

    // When the public stop runs
    await Effect.runPromise(
      stopAppForTarget({}, target).pipe(
        Effect.provideService(RouterService, recordingRouter(calls)),
        Effect.provide(harness.layer),
      ),
    );

    // Then containers go first, routes are withdrawn once by the canonical owner key, and the
    // router's app-network membership is reconciled
    expect(calls).toEqual(["destroy", `remove:${appIdentityKey("owner", plan.root)}`, "networks"]);
  });

  test("stopping a routed app reconciles the router's app networks after withdrawing its routes", async () => {
    // Given a running applied app that publishes an exact hostname
    const calls: string[] = [];
    const routed: AppPlan = makeAppPlanFixture({
      ...plan,
      routes: [route(plan)],
      primaryService: plan.primaryService,
    });
    const harness = makeHarness({
      plannedApp: routed,
      appliedPlans: [routed],
      onDestroy: () => void calls.push("destroy"),
    });
    const target = {
      plan: routed,
      root: routed.root,
      app: { kind: "user" as const, id: routed.id, root: routed.root },
    };

    // When the public stop runs
    await Effect.runPromise(
      stopAppForTarget({}, target).pipe(
        Effect.provideService(RouterService, recordingRouter(calls)),
        Effect.provide(harness.layer),
      ),
    );

    // Then the router's app networks are reconciled after its routes are withdrawn
    expect(calls).toEqual(["destroy", `remove:${appIdentityKey("owner", plan.root)}`, "networks"]);
  });

  test("halting the runtime for restart or rebuild retains published routes", async () => {
    // Given a running applied app
    const calls: string[] = [];
    const harness = makeHarness({ onDestroy: () => void calls.push("destroy") });
    const target = { plan, root: plan.root, app: { kind: "user" as const, id: plan.id, root: plan.root } };

    // When the runtime is halted
    await Effect.runPromise(
      haltAppRuntime(target).pipe(
        Effect.provideService(RouterService, recordingRouter(calls)),
        Effect.provide(harness.layer),
      ),
    );

    // Then containers are destroyed and no route definition is withdrawn
    expect(calls).toEqual(["destroy"]);
  });

  test.each(["absent", "orphans"] as const)(
    "stop with %s evidence withdraws by the canonical-root owner key",
    async (kind) => {
      await withBase(async (base) => {
        // Given an app root whose provider holds no applied plan
        const root = AbsolutePath.make(join(base, "app"));
        await mkdir(root);
        const desired = appAt(root);
        const calls: string[] = [];
        const harness = makeHarness({
          plannedApp: desired,
          onDestroy: () => void calls.push("destroy"),
          resolveTeardownEvidence: () => Effect.succeed(kind === "absent" ? { kind } : { kind, groups: [] }),
        });

        // When the public stop runs against the desired Landofile
        await Effect.runPromise(
          stopAppForTarget(
            {},
            {
              plan: desired,
              root,
              app: { kind: "user", id: desired.id, root },
              landofile: literalTestLandofile({ name: desired.name, services: {} }, root),
            },
          ).pipe(
            Effect.provideService(RouterService, recordingRouter(calls)),
            Effect.provideService(
              PathsService,
              makeLandoPaths({ userDataRoot: base, env: {}, platform: "linux" }),
            ),
            Effect.provide(harness.layer),
            Effect.provide(BunFileSystem.layer),
          ),
        );

        // Then nothing is destroyed, the root-derived definition is withdrawn, and the router's
        // app-network membership is reconciled even without an applied plan
        expect(calls).toEqual([`remove:${routeOwnerFromRoot(desired.id, root).ownerKey}`, "networks"]);
      });
    },
  );

  test("an unavailable router warns and lets stop succeed", async () => {
    // Given no selectable router
    const harness = makeHarness();
    const target = { plan, root: plan.root, app: { kind: "user" as const, id: plan.id, root: plan.root } };

    // When the public stop runs
    const result = await Effect.runPromise(
      stopAppForTarget({}, target).pipe(Effect.provide(layerUnavailable), Effect.provide(harness.layer)),
    );

    // Then stop succeeds with one warning naming the route owner and the missing router
    expect(result.outcome).toBe("stopped");
    const warnings = byTag(harness.events, "message.warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_ROUTES_NOT_WITHDRAWN",
      context: { owner: String(plan.id), cause: "no-router" },
      remediation: "Install a RouterService plugin and set `defaultRouterService` to an installed router id.",
    });
    expect(warnings[0]?.body).toContain("were not withdrawn");
  });

  test.each([
    [
      "a crash",
      "defect",
      "post-stop command crashed",
      Effect.die(new TypeError("post-stop command crashed")),
    ],
    [
      "a refused host step",
      "typed",
      "Host steps need approval.",
      Effect.fail(
        new HostApprovalRequiredError({
          appRoot: "/srv/app",
          items: [
            {
              kind: "event-command",
              file: ".lando.yml",
              path: ["events", "post-stop", 0],
              detail: ["run a step"],
            },
          ],
          message: "Host steps need approval.",
          remediation: "Run lando app:trust.",
        }),
      ),
    ],
  ])(
    "%s in post-stop still withdraws routes, then fails stop",
    async (_name, kind, message, commandFailure) => {
      // Given an app whose post-stop command cannot finish
      const calls: string[] = [];
      const target = postStopTarget();
      const harness = makeHarness({
        plannedApp: target.plan,
        appliedPlans: [target.plan],
        onDestroy: () => void calls.push("destroy"),
      });

      // When the public stop runs
      const exit = await Effect.runPromiseExit(
        stopAppForTarget({}, target).pipe(
          Effect.provideService(EventCommandExecutor, { run: () => commandFailure }),
          Effect.provideService(RouterService, recordingRouter(calls)),
          Effect.provide(harness.layer),
          Effect.provide(BunFileSystem.layer),
        ),
      );

      // Then the routes of the stopped app are gone and the original failure is reported
      expect(calls).toEqual(["destroy", `remove:${appIdentityKey("owner", plan.root)}`, "networks"]);
      if (!Exit.isFailure(exit)) throw new TypeError("expected stop to fail");
      expect(failureOutcomeFromCause(exit.cause)).toMatchObject({ kind, error: { message } });
    },
  );

  test("a post-stop crash stays the main failure when routes cannot be withdrawn either", async () => {
    // Given a post-stop command that crashes and a router that cannot withdraw
    const target = postStopTarget();
    const harness = makeHarness({ plannedApp: target.plan, appliedPlans: [target.plan] });
    const failure = new ProxyError({
      proxyId: "test",
      message: "route withdrawal failed",
      remediation: "Repair route storage.",
    });

    // When the public stop runs
    const exit = await Effect.runPromiseExit(
      stopAppForTarget({}, target).pipe(
        Effect.provideService(EventCommandExecutor, {
          run: () => Effect.die(new TypeError("post-stop command crashed")),
        }),
        Effect.provideService(RouterService, {
          ...TestRouterService,
          removeRoutes: () => Effect.fail(failure),
        }),
        Effect.provide(harness.layer),
        Effect.provide(BunFileSystem.layer),
      ),
    );

    // Then both are reported, the crash first
    if (!Exit.isFailure(exit)) throw new TypeError("expected stop to fail");
    const outcome = failureOutcomeFromCause(exit.cause);
    expect(outcome.kind).toBe("defect");
    expect(outcome.additionalErrors).toMatchObject([{ error: { _tag: "ProxyError" } }]);
  });

  test("a failing router fails stop after host workers are cleaned", async () => {
    await withBase(async (base) => {
      // Given a running app with host worker state and a router that cannot withdraw
      const paths = makeLandoPaths({ userDataRoot: base, env: {}, platform: "linux" });
      const root = AbsolutePath.make(join(base, "app"));
      await mkdir(root);
      const applied = appAt(root);
      const app = { kind: "user" as const, id: applied.id, root };
      const directories = [
        paths.hostProxyRunDir(app.id, root),
        paths.agentRelayRunDir("ssh", app.id, root),
        paths.agentRelayRunDir("gpg", app.id, root),
      ];
      for (const directory of directories) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(join(directory, "credentials"), "stale", { mode: 0o600 });
      }
      const failure = new ProxyError({
        proxyId: "test",
        message: "route withdrawal failed",
        remediation: "Repair route storage.",
      });

      // When the public stop runs
      const result = await Effect.runPromise(
        stopAppForTarget({}, { plan: applied, root, app }).pipe(
          Effect.provideService(RouterService, {
            ...TestRouterService,
            removeRoutes: () => Effect.fail(failure),
          }),
          Effect.provideService(PathsService, paths),
          Effect.provide(makeHarness({ plannedApp: applied, appliedPlans: [applied] }).layer),
          Effect.provide(BunFileSystem.layer),
          Effect.result,
        ),
      );

      // Then the router failure surfaces and worker state is gone
      expect(result).toMatchObject({ _tag: "Failure", failure });
      for (const directory of directories)
        await expect(stat(join(directory, "credentials"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});

describe("destroy route withdrawal without an applied plan", () => {
  test("orphan destroy withdraws by the canonical-root owner key and completes the routes task", async () => {
    // Given orphaned runtime evidence and no applied plan for a canonical app root
    const root = AbsolutePath.make("/srv/apps/orphaned");
    const appId = AppId.make("orphaned");
    const calls: string[] = [];
    const harness = makeDestroyHarness();
    const teardown: TeardownPlan = {
      evidence: "orphans",
      root,
      name: "orphaned",
      refs: [{ kind: "user", id: appId, root }],
      applied: undefined,
      authored: undefined,
      retained: undefined,
      target: undefined,
      groups: [{ appId, providerId: ProviderId.make("lando"), services: [], volumes: [] }],
      inventory: [],
      snapshots: [],
      workers: [],
      otherProviderWorkers: [],
      leftoverRoots: [],
      recordRoots: [],
      followUpOrphans: false,
      options: {},
    };

    // When destroy executes
    await Effect.runPromise(
      executeTeardown(teardown).pipe(
        Effect.provideService(RouterService, recordingRouter(calls)),
        Effect.provide(harness.layer),
      ),
    );

    // Then the root-owned definition is withdrawn under a completed routes task, and the router
    // leaves the networks of apps that are gone
    expect(calls).toEqual([`remove:${appIdentityKey("owner", root)}`, "networks"]);
    const workerTask = startChildTaskId(destroyTreeId(String(appId)), "host-proxy");
    expect(
      byTag(harness.events, "task.tree.start").flatMap(({ children }) => children.map(({ id }) => id)),
    ).toContain(workerTask);
    expect(byTag(harness.events, "task.complete").map(({ taskId }) => taskId)).toContain(workerTask);
    expect(byTag(harness.events, "task.complete").map((event) => event.taskId)).toContain(
      startChildTaskId(destroyTreeId(String(appId)), "routes"),
    );
  });
});

describe("destroy reconciles the router's app networks", () => {
  test("destroying a routed app withdraws its routes, then reconciles the router's app networks", async () => {
    // Given an applied app that publishes an exact hostname
    const calls: string[] = [];
    const routed: AppPlan = makeAppPlanFixture({
      ...destroyPlan,
      routes: [route(destroyPlan)],
      primaryService: destroyPlan.primaryService,
    });
    const harness = makeDestroyHarness({ router: recordingRouter(calls) });

    // When destroy runs for it
    await Effect.runPromise(
      destroyAppForTarget(
        {},
        { plan: routed, root: routed.root, app: { kind: "user", id: routed.id, root: routed.root } },
      ).pipe(Effect.provide(harness.layer)),
    );

    // Then the router's app networks are reconciled after the routes are withdrawn
    expect(calls).toEqual([`remove:${appIdentityKey("owner", routed.root)}`, "networks"]);
  });
});
