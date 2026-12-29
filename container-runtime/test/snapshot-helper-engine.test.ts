import { expect, test } from "bun:test";
import { failureOutcomeFromCause, identityRedactor } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, planAppIdentity } from "@lando/sdk/schema";
import { TestRuntimeProvider, makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Cause, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { dataHelperImage, makeProviderDataPlane } from "../src/data-plane.ts";
import { finishInterruptedPublication } from "../src/interrupted-publication.ts";
import { snapshotEngineRemediation } from "../src/snapshot-engine.ts";
import { classifyVolumeArchiveCommand } from "../src/volume-archive.ts";
import { echoHelperPull } from "./helper-pull-support.ts";
import { FakeEngine, fakeEngineIdentity } from "./support/fake-engine.ts";
import { generation, helperLabels } from "./support/stale-helper-engine.ts";

const target = { app: AppId.make("app"), store: "data" };
const tag = "localhost/lando-volume-snapshot:saved";
const snapshot = {
  provider: "lando",
  engine: fakeEngineIdentity,
  id: "saved",
  digest: `sha256:${"a".repeat(64)}`,
  sizeBytes: 4096,
  format: "native",
} as const;

const coldPlane = (switchOnPull = false) => {
  const engine = new FakeEngine();
  engine.assets.volumes.set(target.store, {
    Name: target.store,
    Labels: { "dev.lando.volume-instance": generation },
  });
  engine.assets.images.set(tag, { Id: snapshot.digest, Size: snapshot.sizeBytes, RepoTags: [tag] });
  let changed = false;
  const change = () => {
    changed = true;
  };
  const foreign: string[] = [];
  engine.onRequest = ({ method, path }) => {
    if (changed && method !== "GET") foreign.push(`${method} ${path.split("?")[0]}`);
  };
  const pull = echoHelperPull();
  const plane = makeProviderDataPlane({
    providerId: "lando",
    endpointNamespace: "/test.sock",
    capabilities: { volumeSnapshot: "native" },
    redactor: identityRedactor,
    pullHelperImage: (ref) =>
      pull(ref).pipe(Effect.tap(() => (switchOnPull ? Effect.sync(change) : Effect.void))),
    api: {
      ...engine.api,
      info: engine.request({ method: "GET", path: "/info" }).pipe(
        Effect.map(() => ({
          host: { hostname: changed ? "foreign" : "fake-engine" },
          store: { graphRoot: "/storage" },
        })),
      ),
    },
  });
  return { engine, plane, change, foreign, changed: () => changed };
};

const restore = { snapshot, target, expectedTargetGeneration: generation };
const capture = { volume: target, snapshotId: "new" };

test.each([
  "absence",
  "generation change",
  "holder discovery",
  "helper creation",
  "helper removal",
  "redirected helper",
  "missing live proof",
] as const)("recovery keeps the native journal across an engine switch: %s", async (when) => {
  const { engine, plane, change, foreign, changed } = coldPlane();
  const stateStore = makeTestStateStore().service;
  const root = AbsolutePath.make("/app");
  const plan = makeExecutableAppPlanFixture({
    id: target.app,
    root,
    identity: planAppIdentity({ root }),
    stores: [{ name: target.store, scope: "service", kind: "data" }],
  });
  engine.assets.volumes.set(target.store, {
    Name: target.store,
    Labels: {
      "dev.lando.volume-owner": plan.root,
      "dev.lando.volume-instance": when === "generation change" ? "another" : generation,
    },
  });
  const { coordinationKey: key } = await Effect.runPromise(plane.locateVolume(target));
  await Effect.runPromise(
    recordInterruptedPublication(stateStore, {
      key,
      nativeName: target.store,
      generation,
      operation: "restore-native",
      engine: fakeEngineIdentity,
    }),
  );
  engine.containers.behavior = { stdout: new TextEncoder().encode("lando-volume-reconcile:finished-swap") };
  const redirected = when === "redirected helper" ? coldPlane() : undefined;
  redirected?.change();
  if (when === "absence") engine.assets.volumes.delete(target.store);
  if (when === "absence" || when === "generation change") engine.observers.set("volume.inspect", change);
  if (when === "holder discovery") engine.observers.set("container.list", change);
  if (when === "helper creation") engine.observers.set("container.create", change);
  if (when === "helper removal") engine.observers.set("container.delete", change);
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    engineIdentity: fakeEngineIdentity,
    capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
    locateVolume:
      when === "missing live proof"
        ? () =>
            Effect.succeed({ coordinationKey: key, nativeName: target.store, presence: "absent" as const })
        : plane.locateVolume,
    volumeHolders: plane.volumeHolders,
    pullArtifact: () => Effect.succeed({ ...dataHelperImage, providerId: ProviderId.make("lando") }),
    run: (redirected?.plane ?? plane).run,
  };
  const result = await Effect.runPromise(
    withPhysicalVolumeLock(
      stateStore,
      { key, name: target.store, mode: "exclusive" },
      finishInterruptedPublication({ stateStore, provider, ref: target, plan, coordinationKey: key }),
    ),
  );
  if (!redirected && when !== "missing live proof") expect(changed()).toBe(true);
  expect(result).toMatchObject({ kind: "refused", reason: "engine-unverified" });
  expect(await Effect.runPromise(readVolumePublication(stateStore, key))).not.toBeNull();
  expect([...foreign, ...(redirected?.foreign ?? [])]).toEqual([]);
});

test.each(["image acquisition", "holder discovery"])(
  "capture cannot adopt a new engine during %s",
  async (when) => {
    const { engine, plane, change, foreign } = coldPlane(when === "image acquisition");
    if (when === "holder discovery") engine.observers.set("container.list", change);

    const result = await Effect.runPromise(Effect.scoped(plane.snapshotVolume(capture)).pipe(Effect.result));

    expect(foreign).toEqual([]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "VolumeOperationError", operation: "snapshotVolume" },
    });
  },
);

test.each([
  ["capture", "sweep"],
  ["probe", "sweep"],
  ["extraction", "sweep"],
  ["witness", "sweep"],
  ["capture", "create"],
  ["probe", "create"],
  ["extraction", "create"],
  ["witness", "create"],
  ["probe", "failed create"],
] as const)("a cold %s refuses foreign helper operations after a switch during %s", async (mode, when) => {
  const { engine, plane, change, foreign, changed } = coldPlane();
  if (mode === "witness") {
    engine.assets.volumes.set(target.store, { Name: target.store, Driver: "local" });
  }
  if (when === "sweep") {
    engine.observers.set("container.list", ({ path }) => {
      if (decodeURIComponent(path).includes('"label"')) change();
    });
  } else {
    if (when === "failed create") engine.fail("container.create", { status: 500, body: "" });
    engine.observers.set("container.create", change);
  }

  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      mode === "capture"
        ? plane.snapshotVolume(capture).pipe(Effect.asVoid)
        : plane.restoreVolume({ ...restore, overwrite: mode !== "probe" }),
    ),
  );

  expect(changed()).toBe(true);
  expect(foreign).toEqual([]);
  if (!Exit.isFailure(exit)) throw new Error("Expected snapshot helper refusal");
  if (when === "failed create") {
    expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
      error: { operation: "run.create" },
      additionalErrors: [{ role: "cleanup", error: { _tag: "VolumeOperationError" } }],
    });
  }
});

test("a snapshot sweep cannot reap a helper on a different engine", async () => {
  const { engine, plane, change, foreign, changed } = coldPlane();
  engine.seedContainer("leftover", { Image: "fixture", Labels: helperLabels("lando") });
  const leftover = engine.containers.get("leftover");
  if (!leftover) throw new Error("Missing stale helper");
  leftover.status = "exited";
  engine.observers.set("container.inspect", change);

  const exit = await Effect.runPromiseExit(
    // Well past the fake engine's 2026 exit timestamp.
    TestClock.setTime(Date.UTC(2030, 0, 1)).pipe(
      Effect.andThen(Effect.scoped(plane.restoreVolume({ ...restore, overwrite: false }))),
      Effect.provide(TestClock.layer()),
    ),
  );

  expect(changed()).toBe(true);
  expect(foreign).toEqual([]);
  expect(engine.containers.get("leftover")).toBe(leftover);
  expect(Exit.isFailure(exit)).toBe(true);
});

test("publication does not remove its helper on an engine switched by onCommit", async () => {
  const { plane, change, foreign, changed } = coldPlane();

  const exit = await Effect.runPromiseExit(Effect.scoped(plane.restoreVolume(restore, { onCommit: change })));

  expect(changed()).toBe(true);
  expect(foreign).toEqual([]);
  expect(Exit.isFailure(exit)).toBe(true);
});

test.each([
  ["replacement", false],
  ["replacement", true],
  ["transient /info failure", false],
  ["transient /info failure", true],
] as const)(
  "a %s after zero exit leaves publication unconfirmed (interrupted: %s)",
  async (scenario, interrupted) => {
    const { plane, engine, change, changed, foreign } = coldPlane();
    const controller = new AbortController();
    const probe = new ProviderUnavailableError({
      providerId: "lando",
      operation: "info",
      message: "Connection reset",
      remediation: "Retry the probe.",
    });
    engine.observers.set("container.wait", () => {
      const command = classifyVolumeArchiveCommand(engine.containers.history.at(-1)?.config.Cmd ?? []);
      if (command.kind !== "publish") return;
      if (scenario === "replacement") change();
      else engine.fail("engine.info", probe);
      if (interrupted) controller.abort();
    });
    let committed = false;

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        plane.restoreVolume(restore, {
          onCommit: () => {
            committed = true;
          },
        }),
      ),
      { signal: controller.signal },
    );

    expect(changed()).toBe(scenario === "replacement");
    expect(foreign).toEqual([]);
    expect(committed).toBe(false);
    const calls = engine.containers.history.map(({ config }) =>
      classifyVolumeArchiveCommand(config.Cmd ?? []),
    );
    expect(calls.some(({ kind }) => kind === "dispose")).toBe(false);
    const publication = calls.find(({ kind }) => kind === "publish");
    if (publication?.kind !== "publish" || !Exit.isFailure(exit))
      throw new Error("Expected failed publication");
    expect(Cause.hasInterrupts(exit.cause)).toBe(interrupted);
    const { kind, error, additionalErrors } = failureOutcomeFromCause(exit.cause);
    expect(kind).toBe("typed");
    expect(error).toMatchObject({
      _tag: "VolumeOperationError",
      operation: "restoreVolume",
      store: target.store,
      details: { phase: "publish", exitCode: 0, replaced: `.lando-replaced-${publication.id}` },
      cause: scenario === "replacement" ? { _tag: "VolumeOperationError" } : probe,
      remediation: expect.stringContaining("`lando start`"),
    });
    expect(error).toMatchObject({ remediation: expect.stringContaining(snapshotEngineRemediation) });
    expect(additionalErrors).toMatchObject(
      scenario === "replacement" ? [{ role: "cleanup", error: { _tag: "VolumeOperationError" } }] : [],
    );
  },
);

test.each(["snapshot-extract", "publish", "dispose", "discard"])(
  "a switch while attaching %s prevents both start and cleanup on the new engine",
  async (phase) => {
    const { engine, plane, change, foreign, changed } = coldPlane();
    engine.observers.set("container.attach", () => {
      const command = engine.containers.history.at(-1)?.config.Cmd;
      if (classifyVolumeArchiveCommand(command ?? []).kind === phase) change();
    });
    let committed = false;

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        plane.restoreVolume(restore, {
          beforeCommit: phase === "discard" ? Effect.fail("cancel publication") : Effect.void,
          onCommit: () => {
            committed = true;
          },
        }),
      ),
    );

    expect(changed()).toBe(true);
    expect(foreign).toEqual([]);
    expect(committed).toBe(phase === "dispose");
    if (!Exit.isFailure(exit)) throw new Error("Expected helper refusal");
    if (phase === "publish")
      expect(failureOutcomeFromCause(exit.cause).error).not.toMatchObject({ details: { phase: "publish" } });
  },
);
