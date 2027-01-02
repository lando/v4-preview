import { expect, onTestFinished, test } from "bun:test";
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { privateMountsContainerDir } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, appliedPlanRecord, noVolumesRemoved, planAppIdentity } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect, Layer, Stream } from "effect";
import {
  type AppliedStateProvider,
  resolveTeardownEvidence,
} from "../../src/providers/applied-state-resolution.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import * as ProviderExec from "../../src/services/tooling-engine.ts";
import {
  HOST_PROXY_WORKER_PROTOCOL_VERSION,
  type HostProxyWorkerRecord,
} from "../../src/subsystems/host-proxy/worker-records.ts";
import { readWorkerRecord } from "../../src/subsystems/host-proxy/worker-state-file.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { openManagedHandle } from "./destroy-managed-handle-support.ts";
import { routeRetryNative } from "./destroy-route-retry-native.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

test.each([
  ["foreign applied", true, true, undefined],
  ["foreign container", true, true, undefined],
  ["foreign volume", true, true, undefined],
  ["foreign applied", false, true, undefined],
  ["foreign container", false, true, undefined],
  ["foreign applied", false, false, undefined],
  ["foreign container", false, false, undefined],
  ["foreign container", true, false, "fails"],
  ["foreign container", true, false, "init fails"],
  ["foreign container", true, false, "replaces"],
  ["foreign container", false, false, "creates"],
  ["foreign container", true, false, "succeeds"],
  ["foreign volume", true, false, "fails"],
] as const)(
  "same-ID connected cleanup respects foreign consumers (%s, detached worker: %s, retry: %s, hook: %s)",
  async (evidence, worker, retry, hook) => {
    const root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-destroy-shared-id-"))));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const targetPlan = { ...plan, root, identity: planAppIdentity({ root }) };
    const hookEvent = hook === "init fails" ? "pre-init" : "pre-destroy";
    const plannedApp =
      hook === undefined
        ? targetPlan
        : withAuthoredProjectEvents(targetPlan, { [hookEvent]: [{ cmd: "backup", ephemeral: true }] });
    if (hook !== undefined) await Bun.write(join(root, ".lando.yml"), `name: ${plan.name}\n`);
    const app = { kind: "user", id: targetPlan.id, root } as const;
    const original = podmanStorage("unix:///fixture.sock").identity;
    const current = podmanStorage(original.endpoint, true).identity;
    const state = makeTestStateStore();
    const plugin = makePluginStateStore(state.service, root, {
      enforce: async () => undefined,
      verify: async () => undefined,
    });
    const foreign = makeResourceOwnershipStore(plan.provider, plugin, original, {});
    const connected = makeResourceOwnershipStore(plan.provider, plugin, current, {});
    const summary = () => foreign.summary(root);
    const appliedPlans =
      evidence === "foreign applied"
        ? [appliedPlanRecord({ ...targetPlan, engineIdentity: original })]
        : hook !== undefined
          ? [appliedPlanRecord({ ...targetPlan, engineIdentity: current })]
          : [];
    const native = routeRetryNative(targetPlan, web.name, true);
    let oneOffs = 0;
    let publishNewSession = (): Promise<void> => Promise.resolve();
    const hookProvider = {
      capabilities: { ...TestRuntimeProvider.capabilities, ephemeralServiceRun: true },
      inspect: ({ service }) =>
        Effect.succeed({
          app: app.id,
          appRoot: root,
          service,
          providerId: plan.provider,
          status: "exited" as const,
          publications: { status: "unknown" as const },
        }),
      runEphemeralService: () =>
        Stream.unwrap(
          Effect.promise(async () => {
            oneOffs += 1;
            if (hook === "replaces" || hook === "creates") await publishNewSession();
            if (hook === "succeeds") return Stream.make({ exitCode: 0 });
            return Stream.fail(
              new ProviderUnavailableError({
                providerId: plan.provider,
                operation: "runEphemeralService",
                message: "Fixture cannot run the one-off.",
                remediation: "Restore the fixture runtime.",
              }),
            );
          }),
        ),
    } satisfies Partial<RuntimeProviderShape>;
    const provider = {
      ...TestRuntimeProvider,
      ...(hook === undefined ? {} : hookProvider),
      id: targetPlan.provider,
      isAvailable: Effect.succeed(true),
      runtimeOnline: Effect.succeed(true),
      readEngineIdentity: Effect.succeed(current),
      requiresStorageMarker: Effect.succeed(true),
      canCleanupOwnedResources: Effect.succeed(true),
      appliedStateInventory: Effect.sync(() => ({ plans: appliedPlans, unreadable: [] })),
      ownershipGroups: () => foreign.load(root).pipe(Effect.map((inventory) => inventory?.groups)),
      resourceOwnership: summary,
      list: () => Effect.succeed([]),
      listVolumes: () => Effect.succeed([]),
      bringDown: () =>
        hook === "succeeds"
          ? Effect.sync(() => {
              appliedPlans.pop();
              return { kind: "removed", containers: [], volumesRemoved: noVolumesRemoved } as const;
            })
          : Effect.die("only connected inventory authorizes native cleanup"),
      cleanupOwnedResources: native.cleanup(connected),
    } satisfies typeof TestRuntimeProvider & AppliedStateProvider;
    const harness = makeHarness({
      plannedApp,
      appliedPlans,
      stateStore: state,
      selectProvider: () => Effect.succeed(provider),
      resourceOwnership: summary,
      resolveTeardownEvidence: (root, app) => resolveTeardownEvidence(root, [provider], app),
    });
    const paths = harness.globalAdmission.paths;
    const roots = { ...paths.roots, platform: paths.platform };
    const directory = paths.hostProxyRunDir(targetPlan.id, root);
    const recordPath = join(directory, "worker.json");
    const hold = Bun.file(join(directory, ".retained-worker"));
    const copy = join(
      privateMountsContainerDir(harness.userDataRoot, targetPlan.identity.ownerKey, plan.provider, "web"),
      "copy-a",
    );
    const record = {
      appId: targetPlan.id,
      appRoot: root,
      providerId: plan.provider,
      protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
      transport: "unix-socket",
      socketPath: join(directory, "never-created.sock"),
      pid: 2_147_483_647,
      controlToken: "fixture-control",
      shimPath: join(directory, "fixture-shim"),
      startedAt: "2026-01-01T00:00:00Z",
      sessionId: "original-session",
      token: "fixture-token",
      configDigest: "fixture-config",
    } satisfies HostProxyWorkerRecord;
    const publishSession = async (sessionId: string) => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(recordPath, JSON.stringify({ ...record, sessionId }), { mode: 0o600 });
    };
    publishNewSession = () => publishSession("hook-session");
    if (worker) await publishSession(record.sessionId);
    await Bun.write(copy, "original-copy");

    const protectsHost = evidence !== "foreign volume";
    let finalizations = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* foreign.prepare(
          evidence === "foreign container"
            ? targetPlan
            : { ...targetPlan, services: {}, stores: [{ kind: "data", name: "data", scope: "app" }] },
        );
        yield* connected.prepare(targetPlan);
        const applied = appliedPlans[0];
        const descriptor = yield* Effect.promise(() => open(copy, "r"));
        const handle = yield* openManagedHandle(
          applied === undefined
            ? { plan: targetPlan, root, app }
            : { phase: "applied", plan: applied, root, app },
          Effect.promise(async () => {
            await descriptor.close();
            finalizations += 1;
          }),
        );
        const options = { providerId: plan.provider, yes: true };
        if (hook !== undefined && hook !== "succeeds") {
          expect(yield* handle.destroy(options).pipe(Effect.flip)).toMatchObject({
            _tag: "LandofileEventStepFailedError",
            event: hookEvent,
          });
          expect(oneOffs).toBe(1);
          expect((yield* readWorkerRecord(app, roots))?.sessionId).toBe(
            protectsHost && hook !== "replaces" && hook !== "creates" ? record.sessionId : undefined,
          );
          expect(yield* Effect.promise(() => hold.exists())).toBe(false);
          expect(native.holdings().containerPresent).toBe(true);
          expect((yield* foreign.load(root))?.groups.map(({ engine }) => engine?.fingerprint).sort()).toEqual(
            [original.fingerprint, current.fingerprint].sort(),
          );
          return;
        }
        if (retry) {
          native.refuse(true);
          expect(yield* handle.destroy(options).pipe(Effect.flip)).toMatchObject(native.failure);
          expect(appliedPlans).toEqual([]);
          expect(native.holdings().containerPresent).toBe(true);
          expect(finalizations).toBe(0);
          native.refuse(false);
        }

        expect(yield* handle.destroy(options)).toMatchObject({ servicesDestroyed: [web.name] });
        if (hook === "succeeds") {
          expect(oneOffs).toBe(1);
          expect(yield* Effect.promise(() => hold.exists())).toBe(true);
          expect(
            (yield* foreign.load(root))?.groups.some(
              ({ engine }) => engine?.fingerprint === original.fingerprint,
            ) ?? false,
          ).toBe(false);
        }
        expect(native.holdings().containerPresent).toBe(false);
        expect(yield* Effect.promise(() => Bun.file(copy).exists())).toBe(protectsHost);
        expect((yield* readWorkerRecord(app, roots))?.sessionId).toBe(
          worker && protectsHost ? record.sessionId : undefined,
        );
        expect(finalizations).toBe(protectsHost ? 0 : 1);
        expect(descriptor.fd === -1).toBe(!protectsHost);

        if (worker && protectsHost) {
          yield* Effect.promise(() =>
            writeFile(recordPath, JSON.stringify({ ...record, sessionId: "replacement-session" }), {
              mode: 0o600,
            }),
          );
          expect((yield* handle.destroy(options)).outcome).toBe("destroyed");
          expect(yield* readWorkerRecord(app, roots)).toBeUndefined();
          expect(finalizations).toBe(0);
        }
      }).pipe(
        Effect.provideService(EngineRecords, {
          groups: provider.ownershipGroups,
          forget: ({ appIds }) => connected.forgetUnverifiedStorageRecords(root, appIds),
          observe: Effect.die("not used"),
        }),
        Effect.provideService(RuntimeProviderRegistry, {
          ...harness.runtimeProviderRegistry,
          pruneAppliedPlan: () =>
            Effect.sync(() => ({ status: appliedPlans.pop() === undefined ? "kept" : "removed" })),
        }),
        Effect.provide(
          hook === undefined ? harness.layer : ProviderExec.layer.pipe(Layer.provideMerge(harness.layer)),
        ),
        Effect.scoped,
      ),
    );
    expect(finalizations).toBe(1);
  },
);
