import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginManifest } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { readGlobalPolicy } from "../../src/global-app/catalog.ts";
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
