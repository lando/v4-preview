import { describe, expect, test } from "bun:test";
import { ProviderUnavailableError, StateStoreError, appliedStateVersionError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  AppId,
  type AppPlan,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { makeAppliedPlanCache } from "../src/applied-plan-cache.ts";
import { plan as valuePlan, service as valueService } from "./fixtures/environment-values.ts";

const appId = AppId.make("app");

const appPlan = (name: string, services: ReadonlyArray<string>): AppliedAppPlan => ({
  ...appliedPlanRecord(valuePlan),
  id: appId,
  name,
  slug: "app",
  services: Object.fromEntries(
    services.map((service) => [service, { ...valueService, name: ServiceName.make(service) }]),
  ),
});

const stateStore = (lockFails: boolean): PluginStateStore => ({
  open: () => Effect.die("unused"),
  withLock: (_key, body) =>
    lockFails
      ? Effect.fail(
          new StateStoreError({
            reason: "lock",
            operation: "withLock",
            remediation: "Retry after the concurrent app operation completes.",
          }),
        )
      : body,
});

describe("applied plan cache", () => {
  test.each([false, true])(
    "refuses unreadable durable state before persisting complete=%s",
    async (complete) => {
      const error = new ProviderUnavailableError({
        providerId: "docker",
        operation: "applied-state.read",
        message: "Unreadable state",
        remediation: "Restore the file from backup.",
      });
      let readable = true;
      let writes = 0;
      const cache = makeAppliedPlanCache({
        providerId: ProviderId.make("docker"),
        providerName: "Docker",
        appliedPlanState: stateStore(false),
        load: () =>
          Effect.suspend(() => (readable ? Effect.succeed(appPlan("saved", ["db"])) : Effect.fail(error))),
        persist: () =>
          Effect.sync(() => {
            writes += 1;
          }),
        remove: () => Effect.void,
      });
      await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }));
      readable = false;
      expect(
        await Effect.runPromise(
          cache.rememberPlan(appPlan("incoming", ["web"]), { complete }).pipe(Effect.flip),
        ),
      ).toBe(error);
      expect(writes).toBe(0);
      expect(await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }).pipe(Effect.flip))).toBe(
        error,
      );
    },
  );
  test.each([false, true])(
    "projects hooks before memory caching with persistent state=%s",
    async (persistent) => {
      const desired: AppPlan = makeAppPlanFixture({
        ...valuePlan,
        events: { "pre-stop": [{ step: "stale", source: "project", sourceIndex: 0, status: "active" }] },
        extensions: { eventSites: ["stale"], retainedTooling: { task: "cleanup" } },
        primaryService: valuePlan.primaryService,
      });
      const written: AppliedAppPlan[] = [];
      let stored: AppliedAppPlan | undefined;
      const cache = makeAppliedPlanCache({
        providerId: desired.provider,
        providerName: "test",
        ...(persistent ? { appliedPlanState: stateStore(false) } : {}),
        sanitizeAppliedPlan: (input) => {
          const { eventSites: _sites, ...extensions } = input.extensions;
          return { ...input, extensions };
        },
        load: () => Effect.sync(() => stored),
        persist: (_state, input) =>
          Effect.sync(() => {
            written.push(input);
            stored = input;
          }),
        remove: () => Effect.void,
      });
      await Effect.runPromise(cache.rememberPlan(desired, { complete: true }));
      const observed = await Effect.runPromise(cache.resolvePlan(desired));
      const record = appliedPlanRecord(desired);
      const expected = { ...record, extensions: { retainedTooling: { task: "cleanup" } } };
      expect(observed).toEqual(expected);
      expect(written).toEqual(persistent ? [expected] : []);
      expect(desired.events?.["pre-stop"]).toHaveLength(1);
    },
  );
  test("a warm decision read diagnoses an external newer-version write", async () => {
    const firstPlan = appPlan("stored", ["db"]);
    let newer = false;
    const protection = appliedStateVersionError({
      providerId: "docker",
      operation: "applied-state.read",
      path: "/state/applied.json",
      appId,
      scope: "app",
      storedVersion: 12,
      supportedVersion: 11,
    });
    const cache = makeAppliedPlanCache({
      providerId: ProviderId.make("docker"),
      providerName: "Docker",
      appliedPlanState: stateStore(false),
      load: () => Effect.suspend(() => (newer ? Effect.fail(protection) : Effect.succeed(firstPlan))),
      persist: () => Effect.void,
      remove: () => Effect.void,
    });

    expect(await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }))).toBe(firstPlan);
    newer = true;
    expect(await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }).pipe(Effect.flip))).toBe(
      protection,
    );
  });

  test("merges and persists the sanitized plan when it does not name every service", async () => {
    const stored = new Map([[appId, appPlan("stored", ["db"])]]);
    const persisted: AppliedAppPlan[] = [];
    let loads = 0;
    const cache = makeAppliedPlanCache({
      providerId: ProviderId.make("docker"),
      providerName: "Docker",
      appliedPlanState: stateStore(false),
      sanitizeAppliedPlan: (plan) => ({ ...plan, name: `sanitized:${plan.name}` }),
      load: (_state, { id }) =>
        Effect.sync(() => {
          loads += 1;
          return stored.get(id);
        }),
      persist: (_state, plan) =>
        Effect.sync(() => {
          persisted.push(plan);
          stored.set(plan.id, plan);
        }),
      remove: () => Effect.void,
    });

    await Effect.runPromise(cache.rememberPlan(appPlan("incoming", ["web"]), { complete: false }));

    expect(loads).toBe(1);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.name).toBe("sanitized:incoming");
    expect(Object.keys(persisted[0]?.services ?? {}).sort()).toEqual(["db", "web"]);
  });

  test("verifies the previous plan even when the incoming plan is complete", async () => {
    const stored = new Map([[appId, appPlan("stored", ["db"])]]);
    const persisted: AppliedAppPlan[] = [];
    let loads = 0;
    const cache = makeAppliedPlanCache({
      providerId: ProviderId.make("docker"),
      providerName: "Docker",
      appliedPlanState: stateStore(false),
      sanitizeAppliedPlan: (plan) => ({ ...plan, name: `sanitized:${plan.name}` }),
      load: () =>
        Effect.sync(() => {
          loads += 1;
          return stored.get(appId);
        }),
      persist: (_state, plan) =>
        Effect.sync(() => {
          persisted.push(plan);
        }),
      remove: () => Effect.void,
    });

    await Effect.runPromise(cache.rememberPlan(appPlan("incoming", ["web"]), { complete: true }));

    expect(loads).toBe(1);
    expect(Object.keys(persisted[0]?.services ?? {})).toEqual(["web"]);
    expect(persisted[0]?.name).toBe("sanitized:incoming");
  });

  test("forgets a plan from the cache and from state", async () => {
    const stored = new Map([[appId, appPlan("stored", ["db"])]]);
    const removed: AppId[] = [];
    let loads = 0;
    const cache = makeAppliedPlanCache({
      providerId: ProviderId.make("docker"),
      providerName: "Docker",
      appliedPlanState: stateStore(false),
      load: (_state, { id }) =>
        Effect.sync(() => {
          loads += 1;
          return stored.get(id);
        }),
      persist: () => Effect.void,
      remove: (_state, { id }) =>
        Effect.sync(() => {
          removed.push(id);
          stored.delete(id);
        }),
    });

    await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }));
    await Effect.runPromise(cache.forgetPlan({ id: appId, kind: "user" }));
    const after = await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }));

    expect(removed).toEqual([appId]);
    expect(after).toBeUndefined();
    expect(loads).toBe(2);
  });

  test("keeps the cached plan when state removal fails", async () => {
    let stored: AppliedAppPlan | undefined;
    const cache = makeAppliedPlanCache({
      providerId: ProviderId.make("podman"),
      providerName: "provider-podman",
      appliedPlanState: stateStore(false),
      load: () => Effect.sync(() => stored),
      persist: (_state, plan) =>
        Effect.sync(() => {
          stored = plan;
        }),
      remove: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "podman",
            operation: "applied-state.remove",
            message: "Removal failed.",
            remediation:
              "Install or start the `podman` provider and confirm it can perform `applied-state.remove`.",
          }),
        ),
    });

    await Effect.runPromise(cache.rememberPlan(appPlan("sticky", ["web"]), { complete: true }));
    const failure = await Effect.runPromise(cache.forgetPlan({ id: appId, kind: "user" }).pipe(Effect.flip));
    const stillCached = await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }));

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(stillCached?.name).toBe("sticky");
  });

  test("keeps plans in memory when no state store is configured", async () => {
    let loads = 0;
    let persists = 0;
    let removes = 0;
    const cache = makeAppliedPlanCache({
      providerId: ProviderId.make("podman"),
      providerName: "provider-podman",
      load: () =>
        Effect.sync(() => {
          loads += 1;
          return undefined;
        }),
      persist: () =>
        Effect.sync(() => {
          persists += 1;
        }),
      remove: () =>
        Effect.sync(() => {
          removes += 1;
        }),
    });

    await Effect.runPromise(cache.rememberPlan(appPlan("memory", ["web"])));
    const cached = await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }));
    await Effect.runPromise(cache.forgetPlan({ id: appId, kind: "user" }));
    const forgotten = await Effect.runPromise(cache.resolvePlan({ id: appId, kind: "user" }));

    expect(cached?.name).toBe("memory");
    expect(forgotten).toBeUndefined();
    expect(loads).toBe(0);
    expect(persists).toBe(0);
    expect(removes).toBe(0);
  });

  test("maps a lock failure to ProviderUnavailableError", async () => {
    const cache = makeAppliedPlanCache({
      providerId: ProviderId.make("docker"),
      providerName: "Docker",
      appliedPlanState: stateStore(true),
      load: () => Effect.succeed(undefined),
      persist: () => Effect.void,
      remove: () => Effect.void,
    });

    const error = await Effect.runPromise(
      cache.rememberPlan(appPlan("incoming", ["web"]), { complete: true }).pipe(Effect.flip),
    );

    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.operation).toBe("applied-state.lock");
    expect(error.message).toBe("Unable to lock Docker applied plan state.");
  });
});
