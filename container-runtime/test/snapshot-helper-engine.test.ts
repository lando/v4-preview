import { expect, test } from "bun:test";
import { failureOutcomeFromCause, identityRedactor } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import { AppId } from "@lando/sdk/schema";
import { Cause, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { dataHelperImage, makeProviderDataPlane } from "../src/data-plane.ts";
import { snapshotEngineRemediation } from "../src/snapshot-engine.ts";
import { classifyVolumeArchiveCommand } from "../src/volume-archive.ts";
import { echoHelperPull } from "./helper-pull-support.ts";
import { fakeEngineIdentity } from "./support/fake-engine.ts";
import { nativeEngineProvider, switchableEngine } from "./support/seeded-engine.ts";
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

const snapshotClient = () => {
  const client = switchableEngine();
  const { engine } = client;
  engine.assets.volumes.set(target.store, {
    Name: target.store,
    Labels: { "dev.lando.volume-instance": generation },
  });
  engine.assets.images.set(tag, { Id: snapshot.digest, Size: snapshot.sizeBytes, RepoTags: [tag] });
  return client;
};

const coldPlane = (switchOnPull = false) => {
  const client = snapshotClient();
  const { engine, info, change } = client;
  const pull = echoHelperPull();
  const plane = makeProviderDataPlane({
    providerId: "lando",
    endpointNamespace: "/test.sock",
    capabilities: { volumeSnapshot: "native" },
    redactor: identityRedactor,
    pullHelperImage: (ref) =>
      pull(ref).pipe(Effect.tap(() => (switchOnPull ? Effect.sync(change) : Effect.void))),
    api: { ...engine.api, info },
  });
  return { ...client, plane };
};

const restore = { snapshot, target, expectedTargetGeneration: generation };
const capture = { volume: target, snapshotId: "new" };

test.each([
  ["snapshotVolume", true],
  ["snapshotVolume", false],
  ["restoreVolume", true],
  ["restoreVolume", false],
] as const)("%s only pulls a missing helper on its original engine (switch: %s)", async (operation, swap) => {
  const { engine, info, change, changed, foreign } = snapshotClient();
  const provider = nativeEngineProvider(() => engine, info);
  const { ref, digest } = dataHelperImage;
  engine.assets.images.delete(ref);
  engine.assets.registry.set(ref, { Id: digest, Size: 1, RepoDigests: [ref] });
  engine.observers.set("image.inspect", ({ path }) => {
    if (swap && decodeURIComponent(path).includes(ref)) change();
  });

  const action =
    operation === "snapshotVolume"
      ? provider.snapshotVolume(capture).pipe(Effect.asVoid)
      : provider.restoreVolume(restore);
  const result = await Effect.runPromise(Effect.scoped(action).pipe(Effect.result));

  expect(changed()).toBe(swap);
  expect(foreign).toEqual([]);
  expect(engine.assets.images.has(ref)).toBe(!swap);
  expect(result).toMatchObject(
    swap ? { _tag: "Failure", failure: { _tag: "VolumeOperationError", operation } } : { _tag: "Success" },
  );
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
  ["replacement", "publish", false],
  ["replacement", "publish", true],
  ["replacement", "dispose", false],
  ["transient marker lookup failure", "publish", false],
  ["transient marker lookup failure", "publish", true],
  ["transient marker lookup failure", "dispose", false],
  ["broken marker lookup", "publish", false],
  ["bad inspection", "dispose", false],
] as const)(
  "a %s after zero %s exit preserves the recovery diagnosis (interrupted: %s)",
  async (scenario, phase, interrupted) => {
    const { plane, engine, change, changed, foreign } = coldPlane();
    const controller = new AbortController();
    const ProbeError = scenario === "broken marker lookup" ? ProviderInternalError : ProviderUnavailableError;
    const probe = new ProbeError({
      providerId: "lando",
      operation: "podman-api",
      message: "Could not read the runtime response",
      remediation: "Run `lando doctor`, then retry the command. Run `lando setup` if the runtime is down.",
    });
    const { history } = engine.containers;
    engine.observers.set("container.wait", () => {
      if (classifyVolumeArchiveCommand(history.at(-1)?.config.Cmd ?? []).kind !== phase) return;
      if (scenario === "replacement") change();
      else if (scenario === "bad inspection") engine.fail("container.inspect", { status: 200, body: "{}" });
      else engine.fail("storage.identity", probe);
      if (interrupted) controller.abort();
    });
    let commits = 0;

    const exit = await Effect.runPromiseExit(
      Effect.scoped(plane.restoreVolume(restore, { onCommit: () => commits++ })),
      { signal: controller.signal },
    );

    expect(changed()).toBe(scenario === "replacement");
    expect(foreign).toEqual([]);
    expect(commits).toBe(phase === "dispose" ? 1 : 0);
    const calls = history.map(({ config }) => classifyVolumeArchiveCommand(config.Cmd ?? []));
    expect(calls.some(({ kind }) => kind === "dispose")).toBe(phase === "dispose");
    const publication = calls.find(({ kind }) => kind === "publish");
    if (publication?.kind !== "publish" || !Exit.isFailure(exit)) throw new Error("Expected failed restore");
    expect(Cause.hasInterrupts(exit.cause)).toBe(interrupted);
    const { kind, error, additionalErrors } = failureOutcomeFromCause(exit.cause);
    expect(kind).toBe("typed");
    if (!(error instanceof VolumeOperationError)) throw error;
    expect(error).toMatchObject({
      operation: "restoreVolume",
      store: target.store,
      details: { phase, replaced: `.lando-replaced-${publication.id}` },
    });
    if (phase === "publish") expect(error.details).toMatchObject({ exitCode: 0 });
    expect(error.remediation).toMatch(/do not repeat.*`lando start`/iu);
    if (scenario === "replacement") {
      expect(error.cause).toBeInstanceOf(VolumeOperationError);
      expect(error.remediation).toContain(snapshotEngineRemediation);
    } else if (scenario === "bad inspection") {
      expect(error.cause).toMatchObject({ _tag: "ProviderInternalError", operation: "run.inspect" });
      expect(error.remediation).not.toMatch(/graphRoot|original engine|rerun/iu);
    } else {
      expect(error.cause).toBeInstanceOf(ProbeError);
      expect(error.cause).toMatchObject(probe);
      expect(error.remediation).toMatch(/`lando doctor`.*`lando setup`.*original engine.*`lando start`/iu);
      expect(error.remediation).not.toMatch(/graphRoot|retry|try again/iu);
    }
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
