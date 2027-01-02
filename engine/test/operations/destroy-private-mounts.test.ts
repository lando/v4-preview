import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import {
  makeOwnedResourcesCleanup,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { switchableEngine } from "@lando/container-runtime/testing/seeded-engine";
import { privateMountsContainerDir, privateMountsDir, privateMountsOwnerDir } from "@lando/paths";
import { AbsolutePath, AppId, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { retainPrivateMounts } from "../../src/lifecycle/app-records.ts";
import { destroyApp, destroyAppAtRoot } from "../../src/operations/destroy.ts";
import { stopAppForTarget } from "../../src/operations/stop.ts";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan } from "./destroy-progress-topology-support.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const target = {
  plan,
  root: plan.root,
  app: { kind: "user" as const, id: plan.id, root: plan.root },
};

describe("private-mount cleanup on destroy and stop", () => {
  test.each([
    { label: "with volumes", volumes: true },
    { label: "with --keep-data (volumes: false)", volumes: false },
  ])("user destroy removes private mounts $label", async ({ volumes }) => {
    const harness = makeHarness();
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const landoCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"),
      "copy-a",
    );
    const dockerCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "docker", "web"),
      "copy-b",
    );
    await Bun.write(landoCopy, "secret-a");
    await Bun.write(dockerCopy, "secret-b");

    const result = await Effect.runPromise(
      destroyApp({ volumes, yes: true }, target).pipe(Effect.provide(harness.layer)),
    );
    expect(result.outcome).toBe("destroyed");
    expect(existsSync(privateMountsOwnerDir(harness.userDataRoot, ownerKey))).toBe(false);
  });

  test("stop keeps private mounts", async () => {
    const harness = makeHarness();
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const copy = join(privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"), "copy-a");
    await Bun.write(copy, "kept-on-stop");

    await Effect.runPromise(stopAppForTarget({}, target).pipe(Effect.provide(harness.layer)));
    expect(existsSync(copy)).toBe(true);
  });

  test("provider-scoped destroy removes only that provider's private mounts", async () => {
    const harness = makeHarness();
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const landoCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"),
      "copy-a",
    );
    const dockerCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "docker", "web"),
      "copy-b",
    );
    await Bun.write(landoCopy, "lando-secret");
    await Bun.write(dockerCopy, "docker-secret");

    await Effect.runPromise(
      destroyApp({ providerId: ProviderId.make("lando"), yes: true }, target).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(existsSync(landoCopy)).toBe(false);
    expect(existsSync(dockerCopy)).toBe(true);
  });

  test.each([
    ["scoped mixed", true, true, true],
    ["scoped connected only", true, false, true],
    ["scoped abandoned host only", true, false, false],
    ["plain mixed", false, true, true],
  ] as const)("destroy protects foreign copies (%s)", async (_, scoped, mixed, realized) => {
    const state = makeTestStateStore();
    const harness = makeHarness({ stateStore: state.service });
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const directory = privateMountsContainerDir(harness.userDataRoot, ownerKey, plan.provider, "web");
    const contents = "podman-private-copy";
    const copy = join(directory, "copy-a");
    const otherCopy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, "docker", "web"),
      "copy",
    );
    await Bun.write(copy, contents);
    await Bun.write(otherCopy, "docker-private-copy");

    const marker = podmanStorage("unix:///fixture.sock").identity;
    const legacy = { endpoint: marker.endpoint, fingerprint: "a".repeat(64) };
    const plugin = makePluginStateStore(state.service, plan.root, {
      enforce: async () => undefined,
      verify: async () => undefined,
    });
    const connected = makeResourceOwnershipStore(plan.provider, plugin, marker, {});
    const foreign = makeResourceOwnershipStore(plan.provider, plugin, legacy);
    const legacyApp = AppId.make("legacy-app");
    const connectedApp = AppId.make("connected-app");
    const database = { name: "database", scope: "app", kind: "data" } as const;
    const connectedPlan = {
      ...plan,
      id: connectedApp,
      services: {},
      stores: [database],
    };
    if (mixed) await Effect.runPromise(foreign.prepare({ ...connectedPlan, id: legacyApp }));
    if (realized) await Effect.runPromise(connected.prepare(connectedPlan));
    const { engine, info } = switchableEngine();
    if (realized)
      engine.assets.volumes.set(database.name, {
        Name: database.name,
        Labels: volumeCreationLabels(connectedPlan, database),
      });
    const records = EngineRecords.of({
      groups: (_id, root) => connected.load(root).pipe(Effect.map((inventory) => inventory?.groups)),
      forget: ({ current, root, appIds }) =>
        makeResourceOwnershipStore(plan.provider, plugin, current, {}).forgetUnverifiedStorageRecords(
          root,
          appIds,
        ),
      observe: Effect.die("not a sweep"),
    });
    const provider = {
      ...TestRuntimeProvider,
      id: plan.provider,
      readEngineIdentity: Effect.succeed(marker),
      list: () => Effect.succeed([]),
      listVolumes: () => Effect.succeed([]),
      cleanupOwnedResources: makeOwnedResourcesCleanup({
        ctx: { providerId: plan.provider, remediation: "Retry cleanup.", env: {} },
        store: connected,
        endpointNamespace: marker.endpoint,
        api: {
          info,
          request: (request) =>
            request.method === "GET" && request.path.startsWith("/networks/")
              ? Effect.succeed({ status: 404, body: "" })
              : engine.request(request),
        },
      }),
    } satisfies RuntimeProviderShape;
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([plan.provider]),
      select: () => Effect.succeed(provider),
      resourceOwnership: (_id, root) => connected.summary(root),
      appliedState: (root, app) =>
        resolveTeardownEvidence(
          root,
          [
            {
              ...provider,
              canCleanupOwnedResources: Effect.succeed(true),
              resourceOwnership: connected.summary,
            },
          ],
          app,
        ),
    });
    const run = () =>
      Effect.runPromise(
        withResolvedCwd(
          plan.root,
          destroyApp({ ...(scoped ? { providerId: plan.provider } : {}), volumes: true, yes: true }),
        ).pipe(
          Effect.provideService(RuntimeProviderRegistry, registry),
          Effect.provideService(EngineRecords, records),
          Effect.provide(harness.layer),
        ),
      );

    const result = await run();
    expect(result.dataVolumesRemoved).toBe(realized);
    expect(engine.assets.volumes.has(database.name)).toBe(false);
    if (scoped) expect(result.skipped).toBeUndefined();
    expect((await Effect.runPromise(connected.summary(plan.root)))?.appIds).toEqual(
      mixed && !scoped ? [legacyApp] : undefined,
    );
    expect(existsSync(otherCopy)).toBe(scoped);
    expect(existsSync(copy)).toBe(mixed);
    if (scoped && mixed) {
      expect((await Effect.runPromise(registry.resolveTeardownEvidence(plan.root))).kind).toBe("absent");
      const retry = await run();
      expect(retry.outcome).toBe("unchanged");
      expect(await Bun.file(copy).text()).toBe(contents);
      expect(existsSync(otherCopy)).toBe(true);
    }
  });

  test("destroy --root of a missing folder removes its private mounts", async () => {
    const harness = makeHarness();
    const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-missing-root-")));
    folders.push(harness.userDataRoot, temp);
    const missingRoot = join(temp, "deleted-app");
    const ownerKey = appIdentityKey("owner", missingRoot);
    const copy = join(privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"), "copy-a");
    await Bun.write(copy, "missing-root-secret");

    await Effect.runPromise(destroyAppAtRoot(missingRoot, { yes: true }).pipe(Effect.provide(harness.layer)));
    expect(existsSync(privateMountsOwnerDir(harness.userDataRoot, ownerKey))).toBe(false);
  });

  test("a missing-root destroy removes newer private copies without deleting retained copies", async () => {
    const harness = makeHarness();
    const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-missing-root-")));
    folders.push(harness.userDataRoot, temp);
    const root = AbsolutePath.make(join(temp, "deleted-app"));
    const ownerKey = appIdentityKey("owner", root);
    const directory = privateMountsContainerDir(harness.userDataRoot, ownerKey, plan.provider, "web");
    const retiredText = "potentially still bound";
    const retired = join(directory, "earlier-copy");
    const active = join(directory, "later-copy");
    await Bun.write(retired, retiredText);
    await Effect.runPromise(retainPrivateMounts(root, plan.provider).pipe(Effect.provide(harness.layer)));
    await Bun.write(active, "active new plan");

    await Effect.runPromise(destroyAppAtRoot(root, { yes: true }).pipe(Effect.provide(harness.layer)));
    expect(await Bun.file(retired).text()).toBe(retiredText);
    expect(existsSync(active)).toBe(false);
  });

  test("retention and missing-root destroy do not follow a linked copy directory", async () => {
    const harness = makeHarness();
    const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-missing-root-")));
    folders.push(harness.userDataRoot, temp);
    const root = AbsolutePath.make(join(temp, "deleted-app"));
    const ownerKey = appIdentityKey("owner", root);
    const directory = privateMountsContainerDir(harness.userDataRoot, ownerKey, plan.provider, "web");
    const external = join(temp, "not-private-mounts");
    await Bun.write(join(external, "outside-copy"), "untouched");
    await mkdir(dirname(directory), { recursive: true });
    await symlink(external, directory, "junction");

    await Effect.runPromise(retainPrivateMounts(root, plan.provider).pipe(Effect.provide(harness.layer)));
    await Effect.runPromise(destroyAppAtRoot(root, { yes: true }).pipe(Effect.provide(harness.layer)));

    expect(await readdir(external)).toEqual(["outside-copy"]);
    expect(await Bun.file(join(external, "outside-copy")).text()).toBe("untouched");
  });

  test.each([
    { kind: "container", kept: true },
    { kind: "volume", kept: false },
  ] as const)("a $kind left in place keeps the private mounts: $kept", async ({ kind, kept }) => {
    const harness = makeHarness({
      bringDownOutcome: {
        kind: "removed",
        containers: [],
        volumesRemoved: { data: 0, cache: 0 },
        skipped: [{ appId: plan.id, kind, resource: "test-destroy-left", reason: "left in place" }],
      },
    });
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    const copy = join(privateMountsContainerDir(harness.userDataRoot, ownerKey, "lando", "web"), "copy-a");
    await Bun.write(copy, "still-bound");

    const result = await Effect.runPromise(
      destroyApp({ yes: true }, target).pipe(Effect.provide(harness.layer)),
    );
    expect(result.skipped).toHaveLength(1);
    expect(existsSync(copy)).toBe(kept);
  });

  test("a removal failure warns with LANDO_APP_RECORD_NOT_REMOVED and destroy still succeeds", async () => {
    const harness = makeHarness();
    folders.push(harness.userDataRoot);
    const ownerKey = appIdentityKey("owner", plan.root);
    await mkdir(harness.userDataRoot, { recursive: true });
    // Placing a file at private-mounts causes rm(<base>/<ownerKey>) to fail with ENOTDIR.
    await writeFile(privateMountsDir(harness.userDataRoot), "not-a-directory");
    const expectedPath = privateMountsOwnerDir(harness.userDataRoot, ownerKey);

    const result = await Effect.runPromise(
      destroyApp({ yes: true }, target).pipe(Effect.provide(harness.layer)),
    );
    expect(result.outcome).toBe("destroyed");
    const warnings = harness.events.filter(
      (event) => event._tag === "message.warn" && event.code === "LANDO_APP_RECORD_NOT_REMOVED",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_APP_RECORD_NOT_REMOVED",
      context: { path: expectedPath },
    });
  });
});
