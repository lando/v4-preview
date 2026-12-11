import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, PluginManifest } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Fiber, Schema } from "effect";
import { readGlobalPolicy, writeGlobalPolicy } from "../../src/global-app/catalog.ts";
import {
  mergeGlobalRecordedPlan,
  removableDisabledGlobalIds,
  withGlobalServiceAdmissionLocks,
} from "../../src/operations/global-ensure.ts";
import { globalDisable, globalReconcile } from "../../src/operations/global-policy.ts";
import { makeGlobalLifecycleFixture } from "../../src/testing/global-lifecycle.ts";

const withFixture = async (use: (f: ReturnType<typeof makeGlobalLifecycleFixture>) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), "lando-policy-cleanup-"));
  try {
    const module = join(directory, "global.ts");
    await writeFile(
      module,
      'import { Effect } from "effect"; export default Effect.succeed({ type: "compose", image: "fixture:v1" });\n',
    );
    const manifest = Schema.decodeUnknownSync(PluginManifest)({
      name: "@example/global",
      version: "1.0.0",
      api: 4,
      contributes: { globalServices: ["mail", "sibling"].map((id) => ({ id, module })) },
    });
    const f = makeGlobalLifecycleFixture(directory, [manifest]);
    await mkdir(f.root);
    const plan = f.planFor(["mail", "sibling"]);
    f.setApplied(plan);
    f.startContainer(plan, "sibling");
    await use(f);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test("disable refuses a global record from another engine before observing it", async () => {
  await withFixture(async (f) => {
    const engine = (host: string) => ({ fingerprint: host, endpoint: `unix:///${host}/podman.sock` });
    const observed: string[] = [];
    const provider = new Proxy(
      { ...f.provider, engineIdentity: engine("second") },
      {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function"
            ? (...args: ReadonlyArray<unknown>) => {
                observed.push(String(property));
                return (value as (...inner: ReadonlyArray<unknown>) => unknown).apply(target, [...args]);
              }
            : value;
        },
      },
    );
    const recorded = { ...f.planFor(["mail", "sibling"]), engineIdentity: engine("first") };
    f.setApplied(recorded);

    const error = await Effect.runPromise(
      Effect.flip(
        globalDisable({ selectors: ["mail"] }).pipe(
          Effect.provideService(RuntimeProviderRegistry, {
            ...f.registry,
            select: () => Effect.succeed(provider),
          }),
          Effect.provide(f.layer),
        ),
      ),
    );

    expect(error._tag).toBe("AppPlacementError");
    expect(error.message).toContain("unix:///first/podman.sock");
    expect(observed).toEqual([]);
    expect(f.removed).toEqual([]);
  });
});

test("disable removes running container, republishes retained sibling routes, and saves policy", async () => {
  await withFixture(async (f) => {
    f.startContainer(f.planFor(["mail", "sibling"]), "mail");
    const result = await Effect.runPromise(
      globalDisable({ selectors: ["mail"] }).pipe(Effect.provide(f.layer)),
    );
    expect(result.pending).toEqual([]);
    expect(result.policySaved).toBe(true);
    expect(result.servicesRemoved).toEqual(["mail"]);
    expect(f.removed).toEqual(["mail"]);
    expect([...f.containers.keys()]).toEqual(["sibling"]);
    expect(f.published).toEqual([["sibling"]]);
    expect((await Effect.runPromise(readGlobalPolicy().pipe(Effect.provide(f.layer)))).revision).toBe(1);
  });
});

test("disable withdraws missing planned service routes without claiming removal", async () => {
  await withFixture(async (f) => {
    const result = await Effect.runPromise(
      globalDisable({ selectors: ["mail"] }).pipe(Effect.provide(f.layer)),
    );
    expect(result.pending).toEqual([]);
    expect(result.servicesRemoved).toEqual([]);
    expect(f.removed).toEqual([]);
    expect(f.published).toEqual([["sibling"]]);
  });
});

test("disable dry-run previews impact without saving policy or mutating containers", async () => {
  await withFixture(async (f) => {
    f.startContainer(f.planFor(["mail", "sibling"]), "mail");
    const result = await Effect.runPromise(
      globalDisable({ selectors: ["mail"], dryRun: true }).pipe(Effect.provide(f.layer)),
    );
    expect(result.dryRun).toBe(true);
    expect(result.policySaved).toBe(false);
    expect(result.impact.policyChanges).toBe(true);
    expect(result.impact.routes).toEqual([{ service: "mail", hostname: "mail.lndo.site" }]);
    expect(result.servicesRemoved).toEqual([]);
    expect(f.removed).toEqual([]);
    expect(f.published).toEqual([]);
    expect((await Effect.runPromise(readGlobalPolicy().pipe(Effect.provide(f.layer)))).revision).toBe(0);
  });
});

test("reconcile removes containers and routes for disabled services after a prior route failure", async () => {
  await withFixture(async (f) => {
    f.setFailRoutes(true);
    const failed = await Effect.runPromise(
      Effect.result(globalDisable({ selectors: ["mail"] })).pipe(Effect.provide(f.layer)),
    );
    expect(failed._tag).toBe("Failure");
    expect((await Effect.runPromise(readGlobalPolicy().pipe(Effect.provide(f.layer)))).revision).toBe(1);
    f.setFailRoutes(false);
    const result = await Effect.runPromise(globalReconcile().pipe(Effect.provide(f.layer)));
    expect(result.pending).toEqual([]);
    expect(result.servicesRemoved).toEqual([]);
    expect(f.published).toEqual([["sibling"]]);
  });
});

test("unrelated generation failure cleans disabled routes before surfacing validation failure", async () => {
  await withFixture(async (f) => {
    await writeFile(
      join(f.root, "..", "global.ts"),
      'import { Effect } from "effect"; export default Effect.fail("broken contribution");\n',
    );
    const result = await Effect.runPromise(
      Effect.result(globalDisable({ selectors: ["mail"] })).pipe(Effect.provide(f.layer)),
    );
    expect(result._tag).toBe("Failure");
    expect(f.published).toEqual([["sibling"]]);
  });
});

test("disable blocks active consumers unless allowDisruption is passed", async () => {
  await withFixture(async (f) => {
    const consumerRoot = AbsolutePath.make(join(f.root, "..", "app"));
    const baseConsumer = f.planFor(["web"]);
    const consumerPlan = {
      ...baseConsumer,
      id: AppId.make("user-app"),
      name: "user-app",
      root: consumerRoot,
      ...(baseConsumer.identity === undefined
        ? {}
        : { identity: { ...baseConsumer.identity, appRoot: consumerRoot } }),
      requires: { globalServices: ["mail"] },
    };
    f.setConsumers([consumerPlan]);
    f.startContainer(f.planFor(["mail", "sibling"]), "mail");
    f.startContainer(consumerPlan, "web");

    const preview = await Effect.runPromise(
      globalDisable({ selectors: ["mail"], dryRun: true }).pipe(Effect.provide(f.layer)),
    );
    expect(preview.impact.consumers).toHaveLength(1);
    expect(preview.impact.consumers[0]).toMatchObject({
      id: "user-app",
      globalServices: ["mail"],
    });

    const refused = await Effect.runPromise(
      Effect.flip(globalDisable({ selectors: ["mail"] }).pipe(Effect.provide(f.layer))),
    );
    expect(refused._tag).toBe("GlobalAppError");
    expect(refused.message).toContain("user-app");
    expect((await Effect.runPromise(readGlobalPolicy().pipe(Effect.provide(f.layer)))).revision).toBe(0);
    expect(f.removed).toEqual([]);

    const forced = await Effect.runPromise(
      globalDisable({ selectors: ["mail"], allowDisruption: true }).pipe(Effect.provide(f.layer)),
    );
    expect(forced.policySaved).toBe(true);
    expect(forced.servicesRemoved).toEqual(["mail"]);
    expect(forced.impact.consumers).toHaveLength(1);
  });
});

test("disable fails instead of succeeding silently when provider runtime is unavailable", async () => {
  await withFixture(async (f) => {
    const offlineProvider = {
      ...f.provider,
      isAvailable: Effect.succeed(false),
      getStatus: Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "status",
          message: "Provider runtime is offline.",
          remediation: "Start the provider runtime and retry.",
        }),
      ),
    };
    const error = await Effect.runPromise(
      Effect.flip(
        globalDisable({ selectors: ["mail"] }).pipe(
          Effect.provideService(RuntimeProviderRegistry, {
            ...f.registry,
            select: () => Effect.succeed(offlineProvider),
          }),
          Effect.provide(f.layer),
        ),
      ),
    );
    expect(error._tag).toBe("GlobalAppError");
    expect(error.message).toContain("unavailable");
    expect(error.remediation).toContain("global:reconcile");
    expect((await Effect.runPromise(readGlobalPolicy().pipe(Effect.provide(f.layer)))).revision).toBe(1);
  });
});

test("writeGlobalPolicy rejects stale expectedRevision", async () => {
  await withFixture(async (f) => {
    const initial = await Effect.runPromise(readGlobalPolicy().pipe(Effect.provide(f.layer)));
    await Effect.runPromise(writeGlobalPolicy({ ...initial, revision: 1 }, 0).pipe(Effect.provide(f.layer)));
    const conflict = await Effect.runPromise(
      Effect.flip(writeGlobalPolicy({ ...initial, revision: 2 }, 0).pipe(Effect.provide(f.layer))),
    );
    expect(conflict._tag).toBe("GlobalAppError");
    expect(conflict.message).toContain("expected revision 0, found 1");
  });
});

test("removableDisabledGlobalIds preserves disabled services whose containers still exist", async () => {
  await withFixture(async (f) => {
    const prior = f.planFor(["mail", "sibling"]);
    f.startContainer(prior, "mail");
    const removable = await Effect.runPromise(
      removableDisabledGlobalIds(f.provider, prior, new Set(["mail"])),
    );
    expect(removable.has("mail")).toBe(false);
    const merged = await Effect.runPromise(mergeGlobalRecordedPlan(f.planFor(["sibling"]), prior, removable));
    expect(Object.keys(merged.services).sort()).toEqual(["mail", "sibling"]);
  });
});

test("shared consumer admission lock blocks disable of reserved service while allowing siblings", async () => {
  await withFixture(async (f) => {
    f.startContainer(f.planFor(["mail", "sibling"]), "mail");
    await Effect.runPromise(
      withGlobalServiceAdmissionLocks(
        ["mail"],
        "shared",
        Effect.gen(function* () {
          const blocked = yield* Fiber.join(
            yield* Effect.forkChild(
              Effect.flip(globalDisable({ selectors: ["mail"], allowDisruption: true })),
            ),
          );
          expect(blocked._tag).toBe("GlobalAppError");
          expect(blocked.message).toContain("reserves");
          const sibling = yield* Fiber.join(
            yield* Effect.forkChild(globalDisable({ selectors: ["sibling"], allowDisruption: true })),
          );
          expect(sibling.policySaved).toBe(true);
        }),
      ).pipe(Effect.provide(f.layer)),
    );
    expect((await Effect.runPromise(readGlobalPolicy().pipe(Effect.provide(f.layer)))).revision).toBe(1);
    expect(f.removed).toEqual(["sibling"]);
  });
});
