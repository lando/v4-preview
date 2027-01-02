import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { appliedPlanRecord } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { startApp } from "../../src/operations/start.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";
import { writeAgentRelayWorker, writeHostProxyWorker } from "./start-worker-retirement-support.ts";

const app = { kind: "user", id: plan.id, root: plan.root } as const;

test.each([
  ["host-proxy", "retained"],
  ["ssh", "retained"],
  ["gpg", "retained"],
  ["host-proxy", "successor"],
  ["ssh", "successor"],
  ["gpg", "successor"],
] as const)(
  "plain start on a replacement store only keeps the exact forgotten worker (%s, %s)",
  async (kind, session) => {
    const foreign = podmanStorage("unix:///fixture.sock").identity;
    const connected = podmanStorage(foreign.endpoint, true).identity;
    const appliedPlans = [appliedPlanRecord({ ...plan, engineIdentity: foreign })];
    const harness = makeHarness({
      appliedPlans,
      resolveAppliedPlan: () => Effect.sync(() => appliedPlans[0]),
      providerOverrides: { readEngineIdentity: Effect.succeed(connected) },
    });
    const target = { plan, root: plan.root, app };
    const seed = () =>
      kind === "host-proxy" ? writeHostProxyWorker(harness, app) : writeAgentRelayWorker(harness, app, kind);
    const recordPath = await seed();
    const original = await Bun.file(recordPath).text();
    const mountedPath = join(dirname(recordPath), "bound-state");
    await Bun.write(mountedPath, "bind contents");
    const run = <A, E>(
      operation: Effect.Effect<
        A,
        E,
        Effect.Services<ReturnType<typeof startApp>> | Effect.Services<ReturnType<typeof destroyAppForTarget>>
      >,
    ) =>
      Effect.runPromise(
        operation.pipe(
          Effect.provideService(RuntimeProviderRegistry, {
            ...harness.runtimeProviderRegistry,
            pruneAppliedPlan: () =>
              Effect.sync(() => ({ status: appliedPlans.pop() === undefined ? "kept" : "removed" })),
          }),
          Effect.provide(harness.layer),
        ),
      );
    const forgotten = await run(destroyAppForTarget({ providerId: plan.provider, yes: true }, target));
    expect(forgotten.outcome).toBe("destroyed");
    expect(await Bun.file(recordPath).text()).toBe(original);
    if (session === "successor") {
      // Change the session identity while leaving the old mark on disk.
      const successor: unknown = JSON.parse(original, (key, value: unknown) =>
        key === "sessionId" ? "successor-session" : value,
      );
      await writeFile(recordPath, JSON.stringify(successor), { mode: 0o600 });
      expect(await Bun.file(recordPath).text()).not.toBe(original);
    }
    await run(startApp({}, target));
    if (session === "retained") {
      expect(await Bun.file(recordPath).text()).toBe(original);
      expect(await Bun.file(mountedPath).text()).toBe("bind contents");
    } else {
      expect(await Bun.file(recordPath).exists()).toBe(false);
      expect(await Bun.file(mountedPath).exists()).toBe(false);
    }
  },
);
