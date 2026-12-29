import { expect, test } from "bun:test";
import { failureOutcomeFromCause, identityRedactor } from "@lando/sdk/command-result";
import { AppId } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { makeProviderDataPlane } from "../src/data-plane.ts";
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
    capabilities: { volumeSnapshot: "native" },
    redactor: identityRedactor,
    pullHelperImage: (ref) =>
      pull(ref).pipe(Effect.tap(() => (switchOnPull ? Effect.sync(change) : Effect.void))),
    api: {
      ...engine.api,
      info: Effect.sync(() => ({
        host: { hostname: changed ? "foreign" : "fake-engine" },
        store: { graphRoot: "/storage" },
      })),
    },
  });
  return { engine, plane, change, foreign, changed: () => changed };
};

const restore = { snapshot, target, expectedTargetGeneration: generation };
const capture = { volume: target, snapshotId: "new" };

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

test("a replacement engine cannot report successful publication", async () => {
  const { plane, engine, change, changed } = coldPlane();
  engine.observers.set("container.wait", () => {
    if (classifyVolumeArchiveCommand(engine.containers.history.at(-1)?.config.Cmd ?? []).kind === "publish")
      change();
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
  );

  expect(changed()).toBe(true);
  expect(committed).toBe(false);
  expect(Exit.isFailure(exit)).toBe(true);
});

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
    expect(Exit.isFailure(exit)).toBe(true);
  },
);
