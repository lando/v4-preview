import { expect, test } from "bun:test";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { DateTime, Effect, Layer } from "effect";
import { destroyAppAtRoot } from "../../src/operations/destroy.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { makeHarness as makeDestroyHarness } from "./destroy-progress-topology-support.ts";

const providerId = ProviderId.make("podman");
const root = AbsolutePath.make("/missing/eplive-gone");
const engineA = { fingerprint: "a".repeat(64), endpoint: "unix:///old.sock" };
const engineB = { fingerprint: "b".repeat(64), endpoint: "unix:///now.sock" };

/**
 * The folders are gone and only another engine holds their records, so `apps:gc --prune` refuses.
 * The commands it names have to work while connected to a different engine.
 */
const fixture = async (options: { readonly mixed?: boolean } = {}) => {
  const harness = makeDestroyHarness();
  const pluginRoot = makeLandoPaths({ userDataRoot: harness.userDataRoot }).pluginStateDir(
    "@lando/provider-podman",
  );
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const state = makePluginStateStore(
    (await import("@lando/state-store/service")).makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(pluginRoot),
    access,
  );
  const storeFor = (engine: typeof engineA) => makeResourceOwnershipStore("podman", state, engine);
  const app: AppliedAppPlan = {
    id: AppId.make("eplive"),
    name: "eplive",
    slug: "eplive",
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: providerId,
    services: {
      [ServiceName.make("web")]: {
        name: ServiceName.make("web"),
        type: "compose",
        provider: providerId,
        artifact: { kind: "ref", ref: "nginx:1.26-alpine" },
        environment: {},
        mounts: [],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
        extensions: {},
      },
    },
    stores: [{ name: "data", kind: "data", scope: "app" }],
    routes: [],
    fileSync: [],
    metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 as const },
    extensions: {},
    engineIdentity: engineA,
  };
  await Effect.runPromise(storeFor(engineA).prepare(app));
  if (options.mixed === true) await Effect.runPromise(storeFor(engineB).prepare(app));
  const ownership = {
    appRoot: root,
    ownerKey: appIdentityKey("owner", root),
    providerId,
    appIds: [app.id],
  };
  const provider = {
    ...TestRuntimeProvider,
    id: providerId,
    engineIdentity: engineB,
    isAvailable: Effect.succeed(true),
    getStatus: Effect.succeed({ state: "running" as const }),
    cleanupOwnedResources: () =>
      Effect.succeed({
        servicesRemoved: options.mixed === true ? [ServiceName.make("web")] : [],
        networksRemoved: 0,
        volumesRemoved: { data: 0, cache: 0 },
      }),
  };
  const warnings = makeCommandWarnings();
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(CommandWarnings, warnings),
    // The real event service is the invocation's only admission point.
    Events.layerRuntime,
    Layer.succeed(
      EngineRecords,
      EngineRecords.of({
        groups: () =>
          storeFor(engineB)
            .load(root)
            .pipe(Effect.map((inventory) => inventory?.groups)),
        forget: (input) => storeFor(engineB).forgetForeign(input.root, input.appIds),
        observe: Effect.die("observe is not used here"),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        capabilities: Effect.succeed(provider.capabilities),
        select: () => Effect.succeed(provider),
        resolveAppliedPlan: () => Effect.succeed(undefined),
        resolveTeardownEvidence: () => Effect.succeed({ kind: "owned" as const, ownership: [ownership] }),
        appliedStateInventory: () => Effect.succeed({ plans: [], unreadable: [] }),
      }),
    ),
  );
  return { layer, storeFor, warnings };
};

test("destroy --root --provider forgets another engine's records for a missing root", async () => {
  const f = await fixture();
  expect((await Effect.runPromise(f.storeFor(engineA).load(root)))?.groups).toHaveLength(1);

  const result = await Effect.runPromise(
    destroyAppAtRoot(root, { providerId, yes: true }).pipe(Effect.provide(f.layer)),
  );

  // The named command works from the connected engine: the records are gone, nothing was claimed.
  expect(await Effect.runPromise(f.storeFor(engineA).load(root))).toBeUndefined();
  expect(result.outcome).toBe("unchanged");
  expect(result.dataVolumesRemoved).toBe(false);
  const recorded = await Effect.runPromise(f.warnings.list);
  expect(recorded.map((warning) => warning.code)).toEqual(["LANDO_ENGINE_RECORDS_FORGOTTEN"]);
  expect(recorded[0]?.context?.engine).toBe(engineA.fingerprint);
});

test("a missing root's refusal names destroy --root, not a cwd destroy", async () => {
  const f = await fixture();
  // No `--provider`: a plain destroy of this root must refuse and name a command that reaches it.
  const failure = await Effect.runPromise(
    Effect.flip(destroyAppAtRoot(root, { yes: true }).pipe(Effect.provide(f.layer))),
  );
  expect((failure as { readonly remediation: string }).remediation).toContain(
    `\`lando destroy --root ${root} --provider=${providerId} --yes\``,
  );
  expect((failure as { readonly remediation: string }).remediation).not.toContain(
    "`lando destroy --provider=",
  );
  // Nothing was forgotten by the refusal itself.
  expect((await Effect.runPromise(f.storeFor(engineA).load(root)))?.groups).toHaveLength(1);
});

test("the mixed-root destroy it prints removes this engine's leftovers and forgets the other's", async () => {
  const f = await fixture({ mixed: true });
  const mixed = await Effect.runPromise(f.storeFor(engineB).load(root));
  expect(mixed?.groups.map((group) => group.engine?.fingerprint).sort()).toEqual(
    [engineA.fingerprint, engineB.fingerprint].sort(),
  );

  // The command apps:gc prints for a mixed root: `lando destroy --root <root> --provider=<id> --yes`.
  const result = await Effect.runPromise(
    destroyAppAtRoot(root, { providerId, yes: true }).pipe(Effect.provide(f.layer)),
  );

  expect(result.servicesDestroyed).toEqual([ServiceName.make("web")]);
  const after = await Effect.runPromise(f.storeFor(engineB).load(root));
  expect(after?.groups.some((group) => group.engine?.fingerprint === engineA.fingerprint)).toBe(false);
  expect(after?.groups.some((group) => group.engine?.fingerprint === engineB.fingerprint)).toBe(true);
  const recorded = await Effect.runPromise(f.warnings.list);
  expect(recorded.map((warning) => warning.code)).toEqual(["LANDO_ENGINE_RECORDS_FORGOTTEN"]);
  expect(recorded[0]?.context?.engine).toBe(engineA.fingerprint);
});
