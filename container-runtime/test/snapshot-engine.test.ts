import { expect, test } from "bun:test";
import { failureOutcomeFromCause, identityRedactor } from "@lando/sdk/command-result";
import { engineIdentityFor } from "@lando/sdk/engine-placement";
import { AppId, type VolumeSnapshotRef } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";
import { dataHelperImage, makeProviderDataPlane, volumeWitnessImage } from "../src/data-plane.ts";
import { transportFailure } from "../src/engine-errors.ts";
import { snapshotEngineRemediation } from "../src/snapshot-engine.ts";
import { inspectPodmanSnapshot } from "../src/snapshot-images.ts";
import { ContainerTransportError } from "../src/transport-error.ts";
import { classifyVolumeArchiveCommand } from "../src/volume-archive.ts";
import { echoHelperPull } from "./helper-pull-support.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const endpoint = "/run/managed.sock";
const volume = { app: AppId.make("app"), store: "data" };
const capture = { volume, snapshotId: "saved" };
const tag = "localhost/lando-volume-snapshot:saved";
const identity = (host: string) => engineIdentityFor(["podman", host, "/storage"], endpoint);

const managed = (initial: string, pullHelperImage = echoHelperPull()) => {
  const engine = new FakeEngine();
  engine.assets.volumes.set(volume.store, {
    Name: volume.store,
    Labels: { "dev.lando.volume-instance": "gen-1" },
  });
  let hostname = initial;
  const info = Effect.sync(() => ({ host: { hostname }, store: { graphRoot: "/storage" } }));
  const plane = makeProviderDataPlane({
    providerId: "lando",
    endpointNamespace: endpoint,
    capabilities: { volumeSnapshot: "native" },
    redactor: identityRedactor,
    pullHelperImage,
    api: { ...engine.api, info },
  });
  const inspect = (snapshot: VolumeSnapshotRef) =>
    inspectPodmanSnapshot(
      {
        providerId: "lando",
        endpoint,
        api: { info, ping: Effect.void, request: (input) => engine.request(input).pipe(Effect.orDie) },
      },
      snapshot,
    );
  return {
    plane,
    engine,
    inspect,
    change: (name: string) => {
      hostname = name;
    },
  };
};

test("managed capture binds the live engine; absence on that engine remains retryable", async () => {
  const a = managed("a");
  const snapshot = await Effect.runPromise(Effect.scoped(a.plane.snapshotVolume(capture)));
  expect(snapshot).toMatchObject({ engine: identity("a") });
  const alias = { ...snapshot, engine: { ...identity("a"), endpoint: "/another.sock" } };
  expect(await Effect.runPromise(a.inspect(alias))).toEqual({ engine: identity("a"), status: "present" });
  await Effect.runPromise(Effect.scoped(a.plane.removeVolumeSnapshot(alias)));
  await Effect.runPromise(Effect.scoped(a.plane.removeVolumeSnapshot(snapshot)));
  expect(await Effect.runPromise(a.inspect(snapshot))).toEqual({ engine: identity("a"), status: "absent" });
  expect(a.engine.requests.filter(({ operation }) => operation === "image.delete")).toHaveLength(1);
});

test.each(["empty", "identical"])(
  "stable %s engine B at A's socket cannot act on A's snapshot",
  async (state) => {
    const a = managed("a");
    const b = managed("b");
    const snapshot = await Effect.runPromise(Effect.scoped(a.plane.snapshotVolume(capture)));
    const saved = a.engine.assets.images.get(tag);
    if (!saved) throw new Error("Missing captured image");
    if (state === "identical") b.engine.assets.images.set(tag, saved);
    for (const operation of [
      b.inspect(snapshot).pipe(Effect.asVoid),
      b.plane.restoreVolume({ snapshot, target: volume, expectedTargetGeneration: "gen-1" }),
      b.plane.removeVolumeSnapshot(snapshot),
      b.plane.removeVolumeSnapshot(snapshot, { startRuntime: false, expectedEngine: identity("b") }),
      a.plane.removeVolumeSnapshot(snapshot, { expectedEngine: identity("b") }),
    ]) {
      const result = await Effect.runPromise(Effect.scoped(operation).pipe(Effect.result));
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    }
    expect(b.engine.requests.every(({ method }) => method === "GET")).toBe(true);
    expect(a.engine.assets.images.get(tag)).toBe(saved);
  },
);

test("an unbound reference cannot establish absence, even with approval", async () => {
  const { inspect, plane } = managed("a");
  const legacy = {
    provider: "lando",
    id: "saved",
    digest: "a".repeat(64),
    sizeBytes: 7,
    format: "native",
  } as const;
  for (const operation of [
    inspect(legacy).pipe(Effect.asVoid),
    plane.removeVolumeSnapshot(legacy),
    plane.removeVolumeSnapshot(legacy, { expectedEngine: identity("a") }),
  ]) {
    const result = await Effect.runPromise(Effect.scoped(operation).pipe(Effect.result));
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  }
});

test.each(["unknown", "changed"])("managed listing rejects %s engine identity", async (scenario) => {
  const { engine, plane, change } = managed(scenario === "unknown" ? "" : "a");
  engine.observers.set("image.list", () => change("b"));
  const result = await Effect.runPromise(plane.listVolumeSnapshots().pipe(Effect.result));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "VolumeOperationError", operation: "listVolumeSnapshots" },
  });
});

test.each(["probe", "stage", "publish"])(
  "restore stops if the recording engine changes before %s",
  async (when) => {
    const pulled: string[] = [];
    const { engine, plane, change } = managed("a", echoHelperPull(pulled));
    const snapshot = await Effect.runPromise(Effect.scoped(plane.snapshotVolume(capture)));
    pulled.length = 0;
    if (when !== "publish") engine.observers.set("volume.inspect", () => change("b"));
    let published = false;
    const result = await Effect.runPromise(
      Effect.scoped(
        plane.restoreVolume(
          { snapshot, target: volume, expectedTargetGeneration: "gen-1", overwrite: when !== "probe" },
          {
            beforeCommit: Effect.sync(() => change("b")),
            onCommit: () => {
              published = true;
            },
          },
        ),
      ).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    expect(published).toBe(false);
    expect(pulled).toEqual(when === "publish" ? [dataHelperImage.ref] : []);
    expect(engine.containers.history.some(({ imageId }) => imageId === snapshot.digest)).toBe(
      when === "publish",
    );
  },
);

test.each([
  ["first inspection", 0],
  ["second inspection", 1],
  ["witness acquisition", 0],
  ["unchanged", 2],
] as const)(
  "restore reads adopted volume witnesses only on the recording engine: %s",
  async (when, expectedWitnesses) => {
    const pull = echoHelperPull();
    const { engine, plane, change } = managed("a", (ref) =>
      pull(ref).pipe(
        Effect.tap(() => {
          if (ref === volumeWitnessImage.ref && when === "witness acquisition") change("b");
          return Effect.void;
        }),
      ),
    );
    const snapshot = await Effect.runPromise(Effect.scoped(plane.snapshotVolume(capture)));
    const generation = "00000000-0000-4000-8000-000000000001";
    engine.assets.volumes.set(volume.store, { Name: volume.store, Driver: "local" });
    engine.containers.behavior = {
      stdout: new TextEncoder().encode(JSON.stringify({ version: 1, ownerRoot: "/app", generation })),
    };
    engine.observers.set("volume.inspect", () => {
      const staged = engine.containers.history.some(({ imageId }) => imageId === snapshot.digest);
      if (when === "first inspection" || (when === "second inspection" && staged)) change("b");
    });

    const result = await Effect.runPromise(
      Effect.scoped(
        plane.restoreVolume({ snapshot, target: volume, expectedTargetGeneration: generation }),
      ).pipe(Effect.result),
    );

    const witnesses = engine.containers.history.filter(
      ({ config }) => config.Image === volumeWitnessImage.ref,
    );
    expect(witnesses).toHaveLength(expectedWitnesses);
    expect(result).toMatchObject(
      when === "unchanged"
        ? { _tag: "Success" }
        : { _tag: "Failure", failure: { _tag: "VolumeOperationError", operation: "restoreVolume" } },
    );
  },
);

test.each(["changed", "unknown", "unreachable"])(
  "restore leaves only disposal pending when the engine is %s after publication",
  async (state) => {
    const { engine, plane, change } = managed("a");
    const snapshot = await Effect.runPromise(Effect.scoped(plane.snapshotVolume(capture)));
    const reset = new ContainerTransportError({ kind: "read", operation: "create", message: "ECONNRESET" });
    let commits = 0;
    const onCommit = () => {
      commits++;
      if (state !== "unreachable") return change(state === "changed" ? "b" : "");
      const context = { providerId: "lando", env: {}, remediation: reset.remediation };
      engine.fail("container.create", transportFailure(context, "run.create", reset));
      engine.observers.set("container.create", () =>
        engine.fail("container.delete", { status: 500, body: "" }),
      );
    };
    const restore = { snapshot, target: volume, expectedTargetGeneration: "gen-1" };
    const exit = await Effect.runPromiseExit(Effect.scoped(plane.restoreVolume(restore, { onCommit })));

    expect(commits).toBe(1);
    const calls = engine.containers.history.map(({ config }) =>
      classifyVolumeArchiveCommand(config.Cmd ?? []),
    );
    expect(calls.map(({ kind }) => kind)).toEqual(["snapshot-capture", "snapshot-extract", "publish"]);
    const publication = calls.at(-1);
    if (publication?.kind !== "publish") throw new Error("Missing snapshot publication");
    if (!Exit.isFailure(exit)) throw new Error("Expected disposal to fail");
    const { kind, error, additionalErrors } = failureOutcomeFromCause(exit.cause);
    expect(kind).toBe("typed");
    expect(error).toMatchObject({
      _tag: "VolumeOperationError",
      operation: "restoreVolume",
      store: volume.store,
      details: { phase: "dispose", replaced: `.lando-replaced-${publication.id}` },
      cause:
        state === "unreachable"
          ? { _tag: "ProviderUnavailableError", operation: "run.create", cause: reset }
          : { _tag: "VolumeOperationError" },
      remediation: expect.stringContaining("`lando start`"),
    });
    if (state === "unreachable") {
      expect(error).not.toMatchObject({ remediation: expect.stringContaining(snapshotEngineRemediation) });
      expect(additionalErrors).toMatchObject([
        { role: "cleanup", error: { _tag: "ProviderUnavailableError", operation: "run.create.remove" } },
      ]);
    } else expect(error).toMatchObject({ remediation: expect.stringContaining(snapshotEngineRemediation) });
  },
);

test.each(["unknown", "container.wait", "image.commit", "image.inspect"] as const)(
  "managed capture refuses an unprovable recording engine at %s",
  async (when) => {
    const { engine, plane, change } = managed("a");
    if (when === "unknown") change("");
    else engine.observers.set(when, () => change("b"));
    const result = await Effect.runPromise(Effect.scoped(plane.snapshotVolume(capture)).pipe(Effect.result));
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    expect(engine.requests.some(({ operation }) => operation === "image.commit")).toBe(
      when === "image.commit" || when === "image.inspect",
    );
    expect(engine.requests.some(({ operation }) => operation === "image.delete")).toBe(false);
  },
);
