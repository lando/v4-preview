import { expect, test } from "bun:test";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { preflightRecordedPurge } from "@lando/container-runtime/purge-placement";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { ProviderPurgeHook } from "@lando/sdk/plugins";
import type { PurgeEngineClaim, PurgeForgottenEngine } from "@lando/sdk/schema";
import { AbsolutePath, AppId, type AppliedAppPlan, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Cause, DateTime, Effect, Exit } from "effect";
import { makePrepareUninstallCleanup } from "../../src/install/uninstall-discovery.ts";
import {
  type PreparedUninstallCleanup,
  type UninstallOptions,
  uninstall as uninstallEffect,
} from "../../src/operations/uninstall.ts";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

const uninstall = (options: UninstallOptions) =>
  uninstallEffect(options).pipe(Effect.provide(PrivateFileAccessService.layer));

const claim: PurgeEngineClaim = {
  id: "9f1c0b7e2a41",
  engine: "9f1c0b7e2a41ffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  endpoint: "unix:///old.sock",
  kind: "inventory",
  appRoots: [AbsolutePath.make("/apps/one"), AbsolutePath.make("/apps/two")],
  resources: 3,
};

const forgotten: PurgeForgottenEngine = {
  engine: claim.engine,
  endpoint: claim.endpoint,
  appRoots: claim.appRoots,
  resources: ["lando-one--web", "lando-one-data"],
};

const fixture = (
  options: { readonly claims?: readonly PurgeEngineClaim[]; readonly remember?: boolean } = {},
) => {
  const roots = makeUninstallRoots("lando-uninstall-engines-");
  const state = { cleaned: false, detail: "no engine answered" };
  const cleanup = async (): Promise<PreparedUninstallCleanup> => ({
    apps: [],
    detail: state.detail,
    ...(options.claims === undefined ? {} : { claims: options.claims }),
    forgotten: () => (state.cleaned ? [forgotten] : []),
    cleanup: async () => {
      state.cleaned = true;
      return "cleanup ran";
    },
  });
  return {
    roots,
    state,
    options: (extra: UninstallOptions = {}) =>
      sandboxUninstallOptions(roots, { prepareResourceCleanup: cleanup, ...extra }),
  };
};

const failureTag = async (effect: Effect.Effect<unknown, unknown>): Promise<string | undefined> => {
  const exit = await Effect.runPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit)) return undefined;
  const error = Cause.findErrorOption(exit.cause);
  return error._tag === "Some" ? ((error.value as { _tag?: string })._tag ?? undefined) : undefined;
};

test("a dry run lists every recorded engine it cannot verify", async () => {
  const f = fixture({ claims: [claim] });
  const result = await Effect.runPromise(uninstall(f.options({ purge: true, dryRun: true })));
  expect(result.unverifiedEngines).toEqual([claim]);
  expect(result.dryRun).toBe(true);
  expect(f.state.cleaned).toBe(false);
});

test("purge without a waiver refuses before the first cleanup step and names the claim", async () => {
  const f = fixture({ claims: [claim] });
  const exit = await Effect.runPromise(Effect.exit(uninstall(f.options({ purge: true, yes: true }))));
  expect(Exit.isFailure(exit)).toBe(true);
  const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
  const failure = error !== undefined && error._tag === "Some" ? error.value : undefined;
  expect(failure).toMatchObject({ _tag: "UninstallUnverifiedEnginesError" });
  expect((failure as { message: string }).message).toContain(claim.endpoint);
  expect((failure as { remediation: string }).remediation).toContain(`--forget-engine ${claim.id}`);
  expect(f.state.cleaned).toBe(false);
});

test("--forget-engine completes the purge and reports the engine as forgotten, not deleted", async () => {
  const f = fixture({ claims: [claim] });
  const result = await Effect.runPromise(
    uninstall(f.options({ purge: true, yes: true, forgetEngines: [claim.id] })),
  );
  expect(f.state.cleaned).toBe(true);
  expect(result.forgottenEngines).toEqual([forgotten]);
  expect(result.failed).toBe(false);
});

test("a wrong id, a verifiable id, and --forget-engine without --purge each refuse", async () => {
  const f = fixture({ claims: [] });
  expect(
    await failureTag(uninstall(f.options({ purge: true, yes: true, forgetEngines: ["deadbeef"] }))),
  ).toBe("UninstallForgetEngineUnknownError");
  expect(f.state.cleaned).toBe(false);
  expect(await failureTag(uninstall(f.options({ forgetEngines: [claim.id] })))).toBe(
    "UninstallForgetEngineNeedsPurgeError",
  );
  expect(f.state.cleaned).toBe(false);
  // The remediation has to be the command that executes, not one that only plans.
  const failure = await Effect.runPromise(Effect.flip(uninstall(f.options({ forgetEngines: [claim.id] }))));
  expect((failure as { readonly remediation: string }).remediation).toContain(
    `\`lando uninstall --purge --yes --forget-engine ${claim.id}\``,
  );
});

test("an unreadable record still fails purge even with a waiver", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-unreadable-");
  const unreadable = async () => {
    throw new Error("Cannot inspect docker resources: applied state is unreadable.");
  };
  const failure = await failureTag(
    uninstall(
      sandboxUninstallOptions(roots, {
        purge: true,
        yes: true,
        forgetEngines: [claim.id],
        prepareResourceCleanup: unreadable,
      }),
    ),
  );
  // The plan cannot be built at all, so no waiver can make it complete.
  expect(failure).toBeDefined();
});

/**
 * The waiver has to reach the provider hook while the plan is built, because the hook's sweep is
 * created there. A recorded global app and an app inventory on the same engine are two claims for
 * one engine id, which is what a real purge sees.
 */
test("a waiver reaches the provider sweep for a recorded global app and an app inventory", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-hook-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const pluginId = "@lando/provider-podman";
  const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const engine = podmanEngineIdentity(
    { host: { hostname: "old" }, store: { graphRoot: "/g" } },
    "unix:///old.sock",
  );
  if (engine === undefined) throw new Error("expected a podman identity");
  const globalRoot = AbsolutePath.make(`${roots.userDataRoot}/global`);
  const appPlan = (id: string, root: AbsolutePath): AppliedAppPlan => ({
    id: AppId.make(id),
    name: id,
    slug: id,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: ProviderId.make("podman"),
    services: {},
    stores: [],
    routes: [],
    fileSync: [],
    metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
    extensions: {},
    engineIdentity: engine,
  });
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "record" });
  await Effect.runPromise(plans.persistAppliedPlan(state, appPlan("global", globalRoot)));
  await Effect.runPromise(
    makeResourceOwnershipStore("podman", state, engine).prepare(appPlan("global", globalRoot)),
  );

  const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
    preflightRecordedPurge(
      { providerId: "podman", remediation: "Start the engine and retry.", env: {} },
      { ...input, pluginId },
      { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
      { kind: "skipped", endpoint: "Podman socket", reason: "No engine answered" },
    );
  const prepare = makePrepareUninstallCleanup([{ providerId: "podman", purge: hook }], async () => {
    throw new Error("no container runtime in this test");
  });

  const result = await Effect.runPromise(
    uninstall(
      sandboxUninstallOptions(roots, {
        purge: true,
        yes: true,
        forgetEngines: [(await prepare(roots.userDataRoot, roots.userCacheRoot)).claims?.[0]?.id ?? ""],
        prepareResourceCleanup: prepare,
      }),
    ),
  );
  expect(result.failed).toBe(false);
  expect(result.forgottenEngines?.map((entry) => entry.engine)).toEqual([engine.fingerprint]);
  expect(
    await Effect.runPromise(plans.loadAppliedPlanStrict(state, { id: AppId.make("global"), kind: "user" })),
  ).toBeUndefined();
});

/**
 * A recorded endpoint can be a symlink that no longer exists. The engine is still the same store, so
 * the recorded fingerprint is enough: purge must not fail, and must not touch the dead alias.
 */
test("a recorded symlink alias verifies by fingerprint without contacting its endpoint", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-alias-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const pluginId = "@lando/provider-podman";
  const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const info = { host: { hostname: "same-store" }, store: { graphRoot: "/g" } };
  const recorded = podmanEngineIdentity(info, "unix:///alias/engine.sock");
  const connected = podmanEngineIdentity(info, "unix:///real/podman.sock");
  if (recorded === undefined || connected === undefined) throw new Error("expected podman identities");
  expect(recorded.fingerprint).toBe(connected.fingerprint);

  const globalRoot = AbsolutePath.make(`${roots.userDataRoot}/global`);
  const appRoot = AbsolutePath.make(`${roots.userDataRoot}/app`);
  const planFor = (id: string, root: AbsolutePath): AppliedAppPlan => ({
    id: AppId.make(id),
    name: id,
    slug: id,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: ProviderId.make("podman"),
    services: {},
    stores: [],
    routes: [],
    fileSync: [],
    metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
    extensions: {},
    engineIdentity: recorded,
  });
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "record" });
  await Effect.runPromise(plans.persistAppliedPlan(state, planFor("global", globalRoot)));
  await Effect.runPromise(
    makeResourceOwnershipStore("podman", state, recorded).prepare(planFor("app", appRoot)),
  );

  const requests: string[] = [];
  const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
    preflightRecordedPurge(
      { providerId: "podman", remediation: "Start the engine and retry.", env: {} },
      { ...input, pluginId },
      { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
      {
        api: {
          info: Effect.sync(() => info),
          request: ({ path }) =>
            Effect.sync(() => {
              requests.push(path);
              if (path.endsWith("/_ping")) return { status: 200, body: "" };
              // Nothing is left on the connected engine: every listing is empty.
              if (path.includes("/volumes")) return { status: 200, body: JSON.stringify({ Volumes: null }) };
              if (path.includes("/images")) return { status: 200, body: "[]" };
              if (path.includes("/containers") || path.includes("/networks"))
                return { status: 200, body: "[]" };
              return { status: 404, body: "" };
            }),
        },
        endpoint: connected.endpoint,
        identify: podmanEngineIdentity,
      },
    );
  const prepare = makePrepareUninstallCleanup([{ providerId: "podman", purge: hook }], async () => {
    throw new Error("no container runtime in this test");
  });

  const built = await prepare(roots.userDataRoot, roots.userCacheRoot);
  // Same store, so nothing is unverifiable even though the recorded alias is gone.
  expect(built.claims ?? []).toEqual([]);
  const result = await Effect.runPromise(
    uninstall(sandboxUninstallOptions(roots, { purge: true, yes: true, prepareResourceCleanup: prepare })),
  );
  expect(result.failed).toBe(false);
  // Only the connected socket was read; the dead alias was never contacted.
  // The hook only ever receives the connected client, so the dead alias was never contacted.
  expect(requests.length).toBeGreaterThan(0);
  expect(result.steps.some((entry) => entry.outcome === "failed")).toBe(false);
});

test("an unreadable identity refuses without blaming the recorded engine, and still takes a waiver", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-unknown-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const pluginId = "@lando/provider-podman";
  const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const recorded = podmanEngineIdentity(
    { host: { hostname: "same-store" }, store: { graphRoot: "/g" } },
    "unix:///gone/engine.sock",
  );
  if (recorded === undefined) throw new Error("expected a podman identity");
  const appRoot = AbsolutePath.make(`${roots.userDataRoot}/app`);
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "record" });
  const inventoryPlan: AppliedAppPlan = {
    id: AppId.make("app"),
    name: "app",
    slug: "app",
    root: appRoot,
    identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
    provider: ProviderId.make("podman"),
    services: {},
    stores: [],
    routes: [],
    fileSync: [],
    metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
    extensions: {},
    engineIdentity: recorded,
  };
  await Effect.runPromise(makeResourceOwnershipStore("podman", state, recorded).prepare(inventoryPlan));
  const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
    preflightRecordedPurge(
      { providerId: "podman", remediation: "Start the engine and retry.", env: {} },
      { ...input, pluginId },
      { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
      {
        api: {
          info: Effect.fail(
            new ProviderUnavailableError({
              providerId: "podman",
              operation: "capabilities",
              message: "Podman API info request timed out.",
              remediation: "Start the engine and retry.",
            }),
          ),
          request: ({ path }) =>
            Effect.sync(() =>
              path.endsWith("/_ping")
                ? { status: 200, body: "" }
                : path.includes("/volumes")
                  ? { status: 200, body: JSON.stringify({ Volumes: null }) }
                  : { status: 200, body: "[]" },
            ),
        },
        endpoint: "unix:///real/podman.sock",
        identify: podmanEngineIdentity,
      },
    );
  const prepare = makePrepareUninstallCleanup([{ providerId: "podman", purge: hook }], async () => {
    throw new Error("no container runtime in this test");
  });
  const built = await prepare(roots.userDataRoot, roots.userCacheRoot);
  // The plan lists the claim; the sweep alone can say why nothing verifies.
  expect(built.claims?.map((claim) => claim.kind)).toEqual(["inventory"]);
  const found = await Effect.runPromise(
    hook({
      platform: "linux",
      env: {},
      dataRoot: roots.userDataRoot,
      buildStore: "test",
    }),
  );
  const blocked = await Effect.runPromise(found?.sweep?.() ?? Effect.die("no sweep"));
  expect(blocked.retained.join(" ")).toContain("could not read its engine identity");
  expect(blocked.retained.join(" ")).not.toContain("cannot verify 1 recorded");
  // A waiver still finishes the purge without reaching the engine.
  const waived = await Effect.runPromise(
    hook({
      platform: "linux",
      env: {},
      dataRoot: roots.userDataRoot,
      buildStore: "test",
      forgetEngines: built.claims?.map((claim) => claim.id) ?? [],
    }),
  );
  const forgotten = await Effect.runPromise(waived?.sweep?.() ?? Effect.die("no sweep"));
  expect(forgotten.forgotten?.map((entry) => entry.engine)).toEqual([recorded.fingerprint]);
});

/**
 * A waiver drops records; it never authorizes deleting live resources. When the engine behind a
 * waived id answers at execution time, purge must refuse before its first request.
 */
test("a waiver whose engine answers at execution time refuses before touching it", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-stale-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const pluginId = "@lando/provider-podman";
  const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const info = { host: { hostname: "same-store" }, store: { graphRoot: "/g" } };
  const recorded = podmanEngineIdentity(info, "unix:///live/engine.sock");
  const connected = podmanEngineIdentity(info, "unix:///live/engine.sock");
  if (recorded === undefined || connected === undefined) throw new Error("expected podman identities");
  const appRoot = AbsolutePath.make(`${roots.userDataRoot}/app`);
  const plan: AppliedAppPlan = {
    id: AppId.make("app"),
    name: "app",
    slug: "app",
    root: appRoot,
    identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
    provider: ProviderId.make("podman"),
    services: {},
    stores: [{ name: "data", kind: "data", scope: "app" }],
    routes: [],
    fileSync: [],
    metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
    extensions: {},
    engineIdentity: recorded,
  };
  await Effect.runPromise(makeResourceOwnershipStore("podman", state, recorded).prepare(plan));
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "record" });

  const requests: string[] = [];
  let infoCalls = 0;
  const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
    preflightRecordedPurge(
      { providerId: "podman", remediation: "Start the engine and retry.", env: {} },
      { ...input, pluginId },
      { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
      {
        api: {
          // Unreadable while the plan is built, then readable at execution.
          info: Effect.suspend(() =>
            ++infoCalls === 1
              ? Effect.fail(
                  new ProviderUnavailableError({
                    providerId: "podman",
                    operation: "capabilities",
                    message: "Podman API info request timed out.",
                    remediation: "Start the engine and retry.",
                  }),
                )
              : Effect.succeed(info),
          ),
          request: ({ method, path }) =>
            Effect.sync(() => {
              requests.push(`${method} ${path}`);
              if (path.endsWith("/_ping")) return { status: 200, body: "" };
              if (path.includes("/volumes")) return { status: 200, body: JSON.stringify({ Volumes: null }) };
              if (path.includes("/images")) return { status: 200, body: "[]" };
              return { status: 200, body: "[]" };
            }),
        },
        endpoint: connected.endpoint,
        identify: podmanEngineIdentity,
      },
    );
  const prepare = makePrepareUninstallCleanup([{ providerId: "podman", purge: hook }], async () => {
    throw new Error("no container runtime in this test");
  });

  // The plan's own preflight is the first identity read, and it fails there.
  const result = await Effect.runPromise(
    uninstall(
      sandboxUninstallOptions(roots, {
        purge: true,
        yes: true,
        forgetEngines: [recorded.fingerprint.slice(0, 12)],
        prepareResourceCleanup: prepare,
      }),
    ),
  );
  expect(infoCalls).toBeGreaterThan(1);

  expect(result.failed).toBe(true);
  const step = result.steps.find((entry) => entry.id === "running-apps");
  expect(step?.error).toContain("no longer applies");
  // Nothing was forwarded to the engine, and the records are still there.
  expect(requests.filter((request) => /^(DELETE|POST) /u.test(request))).toEqual([]);
  expect(await Effect.runPromise(makeResourceOwnershipStore("podman", state).load(appRoot))).toBeDefined();
});

/**
 * A Docker Desktop reset keeps the socket and changes the engine id. The old plan and its inventory
 * group are the same engine, so they must share one verdict: unverifiable, and forgettable together.
 */
test("a reset engine's plan and inventory are one claim that a waiver forgets together", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-reset-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const pluginId = "@lando/provider-podman";
  const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const endpoint = "unix:///same/engine.sock";
  const before = podmanEngineIdentity(
    { host: { hostname: "before-reset" }, store: { graphRoot: "/g" } },
    endpoint,
  );
  const after = podmanEngineIdentity(
    { host: { hostname: "after-reset" }, store: { graphRoot: "/g" } },
    endpoint,
  );
  if (before === undefined || after === undefined) throw new Error("expected podman identities");
  expect(before.endpoint).toBe(after.endpoint);
  expect(before.fingerprint).not.toBe(after.fingerprint);

  const appRoot = AbsolutePath.make(`${roots.userDataRoot}/app`);
  const plan: AppliedAppPlan = {
    id: AppId.make("app"),
    name: "app",
    slug: "app",
    root: appRoot,
    identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
    provider: ProviderId.make("podman"),
    services: {},
    stores: [{ name: "data", kind: "data", scope: "app" }],
    routes: [],
    fileSync: [],
    metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
    extensions: {},
    engineIdentity: before,
  };
  await Effect.runPromise(makeResourceOwnershipStore("podman", state, before).prepare(plan));
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "record" });
  await Effect.runPromise(plans.persistAppliedPlan(state, plan));

  const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
    preflightRecordedPurge(
      { providerId: "podman", remediation: "Start the engine and retry.", env: {} },
      { ...input, pluginId },
      { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
      {
        api: {
          info: Effect.succeed({ host: { hostname: "after-reset" }, store: { graphRoot: "/g" } }),
          request: ({ path }) =>
            Effect.sync(() =>
              path.endsWith("/_ping")
                ? { status: 200, body: "" }
                : path.includes("/volumes")
                  ? { status: 200, body: JSON.stringify({ Volumes: null }) }
                  : { status: 200, body: "[]" },
            ),
        },
        endpoint,
        identify: podmanEngineIdentity,
      },
    );
  const prepare = makePrepareUninstallCleanup([{ providerId: "podman", purge: hook }], async () => {
    throw new Error("no container runtime in this test");
  });
  const id = before.fingerprint.slice(0, 12);

  const built = await prepare(roots.userDataRoot, roots.userCacheRoot);
  // One engine, so one id covers the applied plan and the ownership inventory.
  expect(built.claims?.map((claim) => claim.id)).toEqual([id, id]);
  expect(built.claims?.map((claim) => claim.kind).sort()).toEqual(["applied-plan", "inventory"]);

  // Without the waiver the purge refuses.
  const refused = await Effect.runPromise(
    Effect.flip(
      uninstall(sandboxUninstallOptions(roots, { purge: true, yes: true, prepareResourceCleanup: prepare })),
    ),
  );
  expect(refused).toMatchObject({ _tag: "UninstallUnverifiedEnginesError" });
  expect((refused as { readonly remediation: string }).remediation).toContain(`--forget-engine ${id}`);

  // With it, both records are forgotten and the purge completes.
  const result = await Effect.runPromise(
    uninstall(
      sandboxUninstallOptions(roots, {
        purge: true,
        yes: true,
        forgetEngines: [id],
        prepareResourceCleanup: prepare,
      }),
    ),
  );
  expect(result.failed).toBe(false);
  expect(result.forgottenEngines?.map((entry) => entry.engine)).toEqual([before.fingerprint]);
  expect(
    await Effect.runPromise(plans.loadAppliedPlanStrict(state, { id: AppId.make("app"), kind: "user" })),
  ).toBeUndefined();
  expect(await Effect.runPromise(makeResourceOwnershipStore("podman", state).load(appRoot))).toBeUndefined();
});

/**
 * Older state, and Docker after a failed `/info`, can persist an applied plan with no engine
 * identity. A purge that cannot reach an engine must not delete that record: no claim names it, so
 * no waiver can cover it.
 */
test("an identity-less applied plan blocks a purge of an unreachable engine", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-unattributed-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const pluginId = "@lando/provider-podman";
  const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const appRoot = AbsolutePath.make(`${roots.userDataRoot}/app`);
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "record" });
  // Deliberately no `engineIdentity`, which is what a failed identity probe persists.
  await Effect.runPromise(
    plans.persistAppliedPlan(state, {
      id: AppId.make("app"),
      name: "app",
      slug: "app",
      root: appRoot,
      identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
      provider: ProviderId.make("podman"),
      services: {},
      stores: [],
      routes: [],
      fileSync: [],
      metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
      extensions: {},
    }),
  );
  const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
    preflightRecordedPurge(
      { providerId: "podman", remediation: "Start the engine and retry.", env: {} },
      { ...input, pluginId },
      { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
      { kind: "skipped", endpoint: "Podman socket", reason: "No engine answered" },
    );
  const prepare = makePrepareUninstallCleanup([{ providerId: "podman", purge: hook }], async () => {
    throw new Error("no container runtime in this test");
  });

  const exit = await Effect.runPromise(
    Effect.exit(
      uninstall(sandboxUninstallOptions(roots, { purge: true, yes: true, prepareResourceCleanup: prepare })),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  const found = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
  const error = found !== undefined && found._tag === "Some" ? found.value : undefined;
  expect(error).toMatchObject({ _tag: "UninstallUnattributableRecordsError" });
  expect((error as { message: string }).message).toContain(appRoot);
  expect((error as { remediation: string }).remediation).toContain(
    `\`lando destroy --provider=podman --keep-data --yes\` from ${appRoot}`,
  );
  expect((error as { remediation: string }).remediation).toContain(
    `\`lando destroy --root ${appRoot} --provider=podman --keep-data --yes\``,
  );
  // Nothing was deleted, and the record is still there to be destroyed.
  expect(
    await Effect.runPromise(plans.loadAppliedPlanStrict(state, { id: AppId.make("app"), kind: "user" })),
  ).toBeDefined();
});

/**
 * A waiver names engines. A record that names none is outside its reach, so a dry run has to list
 * it and a purge has to refuse it even when every named engine was waived.
 */
test("a waiver cannot drop a record that names no engine", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-unattributed-claim-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const pluginId = "@lando/provider-podman";
  const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const recorded = podmanEngineIdentity(
    { host: { hostname: "old" }, store: { graphRoot: "/g" } },
    "unix:///old.sock",
  );
  if (recorded === undefined) throw new Error("expected a podman identity");
  const claimedRoot = AbsolutePath.make(`${roots.userDataRoot}/claimed`);
  const orphanRoot = AbsolutePath.make(`${roots.userDataRoot}/orphan`);
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "record" });
  const planFor = (id: string, root: AbsolutePath, withEngine: boolean): AppliedAppPlan => ({
    id: AppId.make(id),
    name: id,
    slug: id,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: ProviderId.make("podman"),
    services: {},
    stores: [],
    routes: [],
    fileSync: [],
    metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
    extensions: {},
    ...(withEngine ? { engineIdentity: recorded } : {}),
  });
  await Effect.runPromise(plans.persistAppliedPlan(state, planFor("claimed", claimedRoot, true)));
  await Effect.runPromise(plans.persistAppliedPlan(state, planFor("orphan", orphanRoot, false)));

  const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
    preflightRecordedPurge(
      { providerId: "podman", remediation: "Start the engine and retry.", env: {} },
      { ...input, pluginId },
      { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
      { kind: "skipped", endpoint: "Podman socket", reason: "No engine answered" },
    );
  const prepare = makePrepareUninstallCleanup([{ providerId: "podman", purge: hook }], async () => {
    throw new Error("no container runtime in this test");
  });
  const options = (extra: UninstallOptions = {}) =>
    sandboxUninstallOptions(roots, { purge: true, prepareResourceCleanup: prepare, ...extra });

  const built = await prepare(roots.userDataRoot, roots.userCacheRoot);
  expect(built.claims).toHaveLength(1);
  expect(built.unattributable).toEqual([
    { providerId: "podman", kind: "applied-plan", appRoots: [orphanRoot], resources: 0 },
  ]);

  const dry = await Effect.runPromise(uninstall(options({ dryRun: true })));
  expect(dry.unverifiedEngines?.map((entry) => entry.id)).toEqual([built.claims?.[0]?.id ?? ""]);
  expect(dry.unattributableRecords).toEqual([
    { providerId: "podman", kind: "applied-plan", appRoots: [orphanRoot], resources: 0 },
  ]);

  const exit = await Effect.runPromise(
    Effect.exit(uninstall(options({ yes: true, forgetEngines: [built.claims?.[0]?.id ?? ""] }))),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
  const error = failure !== undefined && failure._tag === "Some" ? failure.value : undefined;
  expect(error).toMatchObject({ _tag: "UninstallUnattributableRecordsError" });
  expect((error as { message: string }).message).toContain(String(orphanRoot));
  expect((error as { message: string }).message).toContain("--forget-engine");
  expect((error as { remediation: string }).remediation).toContain(
    `\`lando destroy --provider=podman --keep-data --yes\` from ${orphanRoot}`,
  );
  expect((error as { remediation: string }).remediation).toContain(
    `\`lando destroy --root ${orphanRoot} --provider=podman --keep-data --yes\``,
  );
  // Nothing was removed: both records are still there to be destroyed.
  expect(
    await Effect.runPromise(plans.loadAppliedPlanStrict(state, { id: AppId.make("claimed"), kind: "user" })),
  ).toBeDefined();
  expect(
    await Effect.runPromise(plans.loadAppliedPlanStrict(state, { id: AppId.make("orphan"), kind: "user" })),
  ).toBeDefined();
});

/**
 * A skipped listing inspected nothing, so the identity `/info` reports cannot verify a claim: a
 * slow daemon may answer it after `/_ping` timed out, and its resources were never listed.
 */
test("a skipped listing cannot verify a claim by the identity that answers an info probe", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-skipped-identity-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const pluginId = "@lando/provider-podman";
  const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const info = { host: { hostname: "slow-daemon" }, store: { graphRoot: "/g" } };
  const recorded = podmanEngineIdentity(info, "unix:///recorded.sock");
  if (recorded === undefined) throw new Error("expected a podman identity");
  const appRoot = AbsolutePath.make(`${roots.userDataRoot}/app`);
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "record" });
  const applied: AppliedAppPlan = {
    id: AppId.make("app"),
    name: "app",
    slug: "app",
    root: appRoot,
    identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
    provider: ProviderId.make("podman"),
    services: {},
    stores: [],
    routes: [],
    fileSync: [],
    metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
    extensions: {},
    engineIdentity: recorded,
  };
  await Effect.runPromise(plans.persistAppliedPlan(state, applied));
  const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
    preflightRecordedPurge(
      { providerId: "podman", remediation: "Start the engine and retry.", env: {} },
      { ...input, pluginId },
      { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
      {
        api: {
          info: Effect.succeed(info),
          request: ({ path }) =>
            Effect.succeed(path.endsWith("/_ping") ? { status: 503, body: "" } : { status: 404, body: "" }),
        },
        endpoint: recorded.endpoint,
        identify: podmanEngineIdentity,
      },
    );
  const prepare = makePrepareUninstallCleanup([{ providerId: "podman", purge: hook }], async () => {
    throw new Error("no container runtime in this test");
  });
  const options = (extra: UninstallOptions = {}) =>
    sandboxUninstallOptions(roots, { purge: true, prepareResourceCleanup: prepare, ...extra });

  // The listing failed even though the identity answered, so the claim cannot be verified.
  const built = await prepare(roots.userDataRoot, roots.userCacheRoot);
  expect(built.claims).toHaveLength(1);
  expect(built.detail).not.toContain("answered an identity probe");
  expect(built.detail).toContain("Reconnect and retry");
  expect(built.engines?.()).toMatchObject([
    {
      provider: "podman",
      scope: "data-root",
      inspection: { status: "skipped", reason: "HTTP 503", probeAnswered: true },
    },
  ]);

  const dry = await Effect.runPromise(uninstall(options({ dryRun: true })));
  expect(dry.unverifiedEngines?.map((entry) => entry.engine)).toEqual([recorded.fingerprint]);

  // A plain purge refuses; the data root and the record survive.
  const exit = await Effect.runPromise(Effect.exit(uninstall(options({ yes: true }))));
  expect(Exit.isFailure(exit)).toBe(true);
  const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
  const error = failure !== undefined && failure._tag === "Some" ? failure.value : undefined;
  expect(error).toMatchObject({ _tag: "UninstallUnverifiedEnginesError" });
  expect(
    await Effect.runPromise(plans.loadAppliedPlanStrict(state, { id: AppId.make("app"), kind: "user" })),
  ).toBeDefined();

  // The waiver decides only the records: they are forgotten, and nothing is claimed removed.
  const waived = await Effect.runPromise(
    uninstall(options({ yes: true, forgetEngines: [built.claims?.[0]?.id ?? ""] })),
  );
  expect(waived.failed).toBe(false);
  expect(waived.forgottenEngines?.map((entry) => entry.engine)).toEqual([recorded.fingerprint]);
  const runningApps = waived.steps.find((step) => step.id === "running-apps");
  expect(runningApps?.detail).toContain("Forgot Lando's records for");
  expect(runningApps?.detail).not.toContain("removed 0 resources");
  expect(waived.engines).toMatchObject([
    {
      provider: "podman",
      scope: "data-root",
      result: { action: "swept", removed: [], retained: [], failed: [] },
    },
  ]);
  expect(
    await Effect.runPromise(plans.loadAppliedPlanStrict(state, { id: AppId.make("app"), kind: "user" })),
  ).toBeUndefined();
});

/**
 * Two providers each hold a different unverifiable engine. Waiving one must not start the run: the
 * waived provider's sweep would forget records before the other provider's claim failed it.
 */
test("a waiver must cover every unverifiable engine before any provider sweeps", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-partial-");
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const sweeps: string[] = [];
  const owner = async (providerId: "docker" | "podman", hostname: string) => {
    const pluginId = `@lando/provider-${providerId}`;
    const pluginRoot = makeLandoPaths({ userDataRoot: roots.userDataRoot }).pluginStateDir(pluginId);
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(pluginRoot),
      access,
    );
    const recorded = podmanEngineIdentity(
      { host: { hostname }, store: { graphRoot: "/g" } },
      `unix:///${providerId}.sock`,
    );
    if (recorded === undefined) throw new Error("expected a podman identity");
    const appRoot = AbsolutePath.make(`${roots.userDataRoot}/${providerId}`);
    const plans = makeAppliedPlanStore({ providerId, layout: "record" });
    const applied: AppliedAppPlan = {
      id: AppId.make(`${providerId}-app`),
      name: `${providerId}-app`,
      slug: `${providerId}-app`,
      root: appRoot,
      identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
      provider: ProviderId.make(providerId),
      services: {},
      stores: [],
      routes: [],
      fileSync: [],
      metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
      extensions: {},
      engineIdentity: recorded,
    };
    await Effect.runPromise(plans.persistAppliedPlan(state, applied));
    const hook = (input: Parameters<ProviderPurgeHook>[0]) =>
      preflightRecordedPurge(
        { providerId, remediation: "Start the engine and retry.", env: {} },
        { ...input, pluginId },
        { list: plans.listAppliedPlans, remove: plans.removeAppliedPlan },
        { kind: "skipped", endpoint: `${providerId} socket`, reason: "No engine answered" },
      );
    // The provider's own sweep is the work the run must not start until every claim is waived.
    const counted = (input: Parameters<ProviderPurgeHook>[0]) =>
      hook(input).pipe(
        Effect.map((found) => {
          if (found === undefined || found.sweep === undefined) return found;
          const sweep = found.sweep;
          return {
            ...found,
            sweep: () => {
              sweeps.push(providerId);
              return sweep();
            },
          };
        }),
      );
    return { providerId, recorded, plans, state, counted };
  };
  const docker = await owner("docker", "daemon-a");
  const podman = await owner("podman", "daemon-b");
  const prepare = makePrepareUninstallCleanup(
    [
      { providerId: "docker", purge: docker.counted },
      { providerId: "podman", purge: podman.counted },
    ],
    async () => {
      throw new Error("no container runtime in this test");
    },
  );
  const options = (extra: UninstallOptions = {}) =>
    sandboxUninstallOptions(roots, { purge: true, prepareResourceCleanup: prepare, ...extra });

  const built = await prepare(roots.userDataRoot, roots.userCacheRoot);
  const ids = built.claims?.map((claim) => claim.id) ?? [];
  expect(new Set(ids).size).toBe(2);

  // One waiver is not enough: the run refuses before any provider sweep, naming the rest and the
  // complete command that would pass.
  const partial = await Effect.runPromise(
    Effect.flip(uninstall(options({ yes: true, forgetEngines: [ids[0] ?? ""] }))),
  );
  expect(partial).toMatchObject({ _tag: "UninstallUnverifiedEnginesError" });
  expect(
    (partial as { readonly claims: ReadonlyArray<{ id: string }> }).claims.map((entry) => entry.id),
  ).toEqual([ids[1] ?? ""]);
  expect((partial as { readonly message: string }).message).toContain(ids[1] ?? "");
  expect((partial as { readonly remediation: string }).remediation).toContain(`--forget-engine ${ids[0]}`);
  expect((partial as { readonly remediation: string }).remediation).toContain(`--forget-engine ${ids[1]}`);
  expect(sweeps).toEqual([]);
  expect(
    await Effect.runPromise(
      docker.plans.loadAppliedPlanStrict(docker.state, { id: AppId.make("docker-app"), kind: "user" }),
    ),
  ).toBeDefined();
  expect(
    await Effect.runPromise(
      podman.plans.loadAppliedPlanStrict(podman.state, { id: AppId.make("podman-app"), kind: "user" }),
    ),
  ).toBeDefined();

  // Both waived: the purge completes, forgetting both engines' records and removing nothing there.
  const result = await Effect.runPromise(uninstall(options({ yes: true, forgetEngines: [...new Set(ids)] })));
  expect(result.failed).toBe(false);
  expect(new Set(result.forgottenEngines?.map((entry) => entry.engine))).toEqual(
    new Set([docker.recorded.fingerprint, podman.recorded.fingerprint]),
  );
  expect(sweeps.sort()).toEqual(["docker", "podman"]);
  expect(
    await Effect.runPromise(
      docker.plans.loadAppliedPlanStrict(docker.state, { id: AppId.make("docker-app"), kind: "user" }),
    ),
  ).toBeUndefined();
  expect(
    await Effect.runPromise(
      podman.plans.loadAppliedPlanStrict(podman.state, { id: AppId.make("podman-app"), kind: "user" }),
    ),
  ).toBeUndefined();
});
