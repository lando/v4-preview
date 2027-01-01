import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, PortablePath, ServiceName, planAppIdentity } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { databaseMigrationUnsettled, recordDatabaseMigration } from "@lando/state-store/database-migration";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { dataHelperImage, volumeWitnessImage } from "../src/helper-images.ts";
import {
  type FinishInterruptedPublicationInput,
  finishInterruptedPublication,
  interruptedPublicationRefusalText,
} from "../src/interrupted-publication.ts";
import { serviceContainerName } from "../src/plan.ts";
import { FakeEngine, fakeEngineIdentity } from "./support/fake-engine.ts";
import { storageMarker } from "./support/fake-engine-assets.ts";
import { nativeEngineProvider, switchableEngine } from "./support/seeded-engine.ts";
import { generation, helperLabels } from "./support/stale-helper-engine.ts";

const target = { app: AppId.make("app"), store: "data" };
const service = ServiceName.make("db");
const root = AbsolutePath.make("/app");
const plan = makeExecutableAppPlanFixture({
  id: target.app,
  root,
  identity: planAppIdentity({ root }),
  stores: [{ name: target.store, scope: "service", kind: "data" }],
  services: {
    [service]: makeServicePlanFixture({
      name: service,
      mounts: [{ type: "volume", store: target.store, target: PortablePath.make("/data"), readOnly: false }],
    }),
  },
});

const client = () => {
  const engine = new FakeEngine({ stdout: new TextEncoder().encode("lando-volume-reconcile:finished-swap") });
  const original = switchableEngine(engine);
  const provider = {
    ...nativeEngineProvider(() => engine, original.info),
    engineIdentity: fakeEngineIdentity,
  };
  return { ...original, provider };
};

const recovery = async (instance = generation, binding: "bound" | "unbound" = "bound") => {
  const original = client();
  const { engine, provider } = original;
  const stateStore = makeTestStateStore().service;
  engine.assets.volumes.set(target.store, {
    Name: target.store,
    Labels: { "dev.lando.volume-owner": plan.root, "dev.lando.volume-instance": instance },
  });
  const { coordinationKey: key } = await Effect.runPromise(provider.locateVolume(target));
  await Effect.runPromise(
    recordInterruptedPublication(stateStore, {
      key,
      nativeName: target.store,
      generation,
      operation: "restore-native",
      ...(binding === "bound" && { engine: fakeEngineIdentity }),
    }),
  );
  const record = () => Effect.runPromise(readVolumePublication(stateStore, key));
  const before = await record();
  if (!before) throw new Error("Missing publication record");
  const finish = (overrides: Partial<FinishInterruptedPublicationInput["provider"]> = {}) =>
    Effect.runPromise(
      withPhysicalVolumeLock(
        stateStore,
        { key, name: target.store, mode: "exclusive" },
        TestClock.setTime(Date.UTC(2030, 0, 1)).pipe(
          Effect.andThen(
            finishInterruptedPublication({
              stateStore,
              provider: { ...provider, ...overrides },
              ref: target,
              plan,
              coordinationKey: key,
            }),
          ),
          Effect.provide(TestClock.layer()),
        ),
      ),
    );
  return { ...original, stateStore, key, before, record, finish };
};

test.each([
  "absence",
  "generation change",
  "missing witness image",
  "holder discovery",
  "helper creation",
  "helper removal",
  "redirected helper",
  "missing live proof",
  "missing marker",
  "invalid marker",
  "unbound journal",
] as const)("recovery keeps the native journal across an engine switch: %s", async (when) => {
  const { engine, key, finish, record, before, change, foreign, changed } = await recovery(
    when === "generation change" ? "another" : generation,
    when === "unbound journal" ? "unbound" : "bound",
  );
  const redirected = when === "redirected helper" ? client() : undefined;
  redirected?.change();
  if (when === "absence") engine.assets.volumes.delete(target.store);
  if (when === "missing marker") engine.assets.storageIdentity = undefined;
  if (when === "invalid marker") engine.assets.storageIdentity = storageMarker("invalid");
  if (when === "absence" || when === "generation change") engine.observers.set("volume.inspect", change);
  if (when === "missing witness image") {
    const { ref, digest } = volumeWitnessImage;
    engine.assets.volumes.set(target.store, { Name: target.store, Driver: "local" });
    engine.assets.images.delete(ref);
    engine.assets.registry.set(ref, { Id: digest, Size: 1, RepoDigests: [ref] });
    engine.observers.set("image.inspect", change);
  }
  if (when === "holder discovery") engine.observers.set("container.list", change);
  if (when === "helper creation") engine.observers.set("container.create", change);
  if (when === "helper removal") engine.observers.set("container.delete", change);
  const result = await finish({
    ...(when === "missing live proof"
      ? {
          locateVolume: () =>
            Effect.succeed({ coordinationKey: key, nativeName: target.store, presence: "absent" as const }),
        }
      : {}),
    ...(redirected && { run: redirected.provider.run }),
  });
  if (when === "missing marker" || when === "invalid marker" || when === "unbound journal") {
    expect(engine.requests.every(({ method }) => method === "GET")).toBe(true);
  } else if (!redirected && when !== "missing live proof") expect(changed()).toBe(true);
  expect(result).toMatchObject({ kind: "refused", reason: "engine-unverified" });
  expect(await record()).toEqual(before);
  expect([...foreign, ...(redirected?.foreign ?? [])]).toEqual([]);
});

test.each([
  "before client selection",
  "before observation",
  "after absence",
  "after reconciliation",
  "during cleanup",
] as const)("recovery retains the runtime outage and the journal %s", async (when) => {
  const { engine, finish, record, before } = await recovery();
  const silent = when === "after reconciliation";
  const down = new ProviderUnavailableError({
    providerId: "lando",
    operation: silent ? "engine-liveness" : "podman-api",
    message: "Connection reset",
    details: { code: "ECONNRESET" },
    remediation: silent
      ? "Run `lando setup` to restart the Lando runtime, then try again. If setup can't stop the stuck runtime, restart your computer first."
      : "Run `lando doctor` to check the runtime socket.",
  });
  const outage = () => engine.fail("storage.identity", down);
  if (when === "before observation") outage();
  if (when === "after absence") {
    engine.assets.volumes.delete(target.store);
    engine.observers.set("volume.inspect", outage);
  }
  if (when === "after reconciliation") engine.observers.set("container.delete", outage);
  if (when === "during cleanup") {
    engine.seedContainer("old", {
      Image: "fixture",
      Labels: helperLabels("lando"),
      HostConfig: { Binds: ["data:/data"] },
    });
    const stale = engine.containers.get("old");
    if (!stale) throw new Error("Missing stale helper");
    stale.status = "exited";
    engine.observers.set("container.inspect", () => {
      engine.observers.delete("container.inspect");
      outage();
    });
  }

  const result = await finish(
    when === "before client selection" ? { locateVolume: () => Effect.fail(down) } : {},
  );

  expect(await record()).toEqual(before);
  if (result.kind !== "refused") throw new Error("An unconfirmed result settled the journal");
  if (when === "during cleanup") expect(engine.containers.get("old")).toBeDefined();
  expect(result).toMatchObject({ reason: "engine-unavailable", cause: down });
  const { remediation } = interruptedPublicationRefusalText(result);
  expect(remediation).toContain(silent ? "lando setup" : down.remediation);
  expect(remediation).toMatch(/do not repeat.*lando start/iu);
  expect(remediation).not.toMatch(/graphRoot|retry|try again/iu);
});

test.each(["before acquisition", "after local miss", "same engine"] as const)(
  "recovery only pulls a missing helper on its original engine: %s",
  async (when) => {
    const { finish, record, before } = await recovery();
    const { engine, change, provider } = client();
    engine.assets.images.delete(dataHelperImage.ref);
    engine.assets.registry.set(dataHelperImage.ref, {
      Id: dataHelperImage.digest,
      Size: 1,
      RepoDigests: [dataHelperImage.ref],
    });
    if (when === "before acquisition") change();
    if (when === "after local miss") engine.observers.set("image.inspect", change);

    const result = await finish({ pullArtifact: provider.pullArtifact });

    expect(engine.assets.images.has(dataHelperImage.ref)).toBe(when === "same engine");
    if (when === "same engine") {
      expect(result).toMatchObject({ kind: "reconciled", outcome: "finished-swap" });
      expect(await record()).toBeNull();
      return;
    }
    expect(result).toMatchObject({ kind: "refused", reason: "engine-unverified" });
    expect(await record()).toEqual(before);
  },
);

test.each(["registry", "digest"] as const)(
  "a %s failure on the verified engine stays a helper refusal",
  async (when) => {
    const { engine, finish, record, before } = await recovery();
    if (when === "registry") {
      engine.assets.images.delete(dataHelperImage.ref);
      engine.fail("image.pull", { status: 200, body: '{"error":"registry denied"}' });
    } else {
      engine.assets.images.set(dataHelperImage.ref, { Id: "sha256:wrong", Size: 1, RepoDigests: [] });
    }

    const result = await finish();

    expect(result).toMatchObject({
      kind: "refused",
      reason: "helper-unavailable",
      cause: { operation: when === "registry" ? "pullArtifact" : "prepareSnapshotHelper" },
    });
    expect(engine.containers.history).toHaveLength(0);
    expect(await record()).toEqual(before);
  },
);

test.each(["before", "after"] as const)(
  "a foreign service inspection %s its response cannot release a running holder",
  async (when) => {
    const { engine, finish, record, before } = await recovery();
    const other = client();
    const name = serviceContainerName(plan, service);
    for (const current of [engine, other.engine]) {
      current.seedContainer(name, { Image: "fixture", HostConfig: { Binds: ["data:/data"] } });
      const holder = current.containers.get(name);
      if (!holder) throw new Error("Missing holder");
      holder.status = current === engine ? "running" : "exited";
    }
    if (when === "before") other.change();
    else other.engine.observers.set("container.inspect", other.change);

    const result = await finish({ inspect: other.provider.inspect });

    expect(result).toMatchObject({ kind: "refused", reason: "engine-unverified" });
    expect(await record()).toEqual(before);
    expect(engine.containers.history).toHaveLength(1);
  },
);

test.each(["helper acquisition", "holder discovery", "helper sweep"] as const)(
  "recovery does not recreate a bound volume lost during %s",
  async (when) => {
    const { engine, provider, stateStore, key, finish, record, before } = await recovery();
    const { identity } = await Effect.runPromise(provider.locateVolume(target));
    if (!identity) throw new Error("Missing volume identity");
    const lock = { key, name: target.store, mode: "exclusive" as const };
    await Effect.runPromise(
      withPhysicalVolumeLock(
        stateStore,
        lock,
        Effect.gen(function* () {
          yield* (yield* volumeInitialization(stateStore, identity)).recordCreation;
          yield* recordDatabaseMigration(stateStore, identity);
        }),
      ),
    );
    if (when === "helper acquisition") {
      engine.assets.images.delete(dataHelperImage.ref);
      engine.assets.registry.set(dataHelperImage.ref, {
        Id: dataHelperImage.digest,
        Size: 1,
        RepoDigests: [dataHelperImage.ref],
      });
      engine.observers.set("image.inspect", () => {
        engine.observers.delete("image.inspect");
        engine.assets.volumes.delete(target.store);
      });
    } else if (when === "holder discovery") {
      engine.observers.set("container.list", () => {
        engine.observers.delete("container.list");
        engine.assets.volumes.delete(target.store);
      });
    } else {
      engine.observers.set("container.list", ({ path }) => {
        if (!decodeURIComponent(path).includes('"label"')) return;
        engine.observers.delete("container.list");
        engine.assets.volumes.delete(target.store);
      });
    }

    const first = await finish();

    expect(engine.assets.volumes.has(target.store)).toBe(false);
    expect(engine.requests.some(({ operation }) => operation === "volume.create")).toBe(false);
    expect(engine.containers.history).toHaveLength(0);
    expect(first).toMatchObject({ kind: "refused", reason: "observation-failed", step: "volume" });
    expect(await record()).toEqual(before);
    expect(await Effect.runPromise(databaseMigrationUnsettled(stateStore, target.store))).toBe(true);
    expect((await Effect.runPromise(readVolumeInitialization(stateStore, key)))?.identity).toEqual(identity);

    const retry = await finish();
    expect(retry).toEqual({ kind: "retired", because: "volume-absent" });
    expect(await record()).toBeNull();
    expect(await Effect.runPromise(databaseMigrationUnsettled(stateStore, target.store))).toBe(false);
    expect(await Effect.runPromise(readVolumeInitialization(stateStore, key))).toBeNull();
  },
);

test.each(["acquisition", "sweep"] as const)(
  "recovery does not recreate an adopted unlabeled volume lost during witness %s",
  async (when) => {
    const { engine, provider, stateStore, key, finish, record, before } = await recovery();
    const { identity } = await Effect.runPromise(provider.locateVolume(target));
    if (!identity) throw new Error("Missing volume identity");
    const lock = { key, name: target.store, mode: "exclusive" as const };
    await Effect.runPromise(
      withPhysicalVolumeLock(
        stateStore,
        lock,
        Effect.gen(function* () {
          yield* (yield* volumeInitialization(stateStore, identity)).recordCreation;
          yield* recordDatabaseMigration(stateStore, identity);
        }),
      ),
    );
    // Replace the labeled volume with an adopted unlabeled local volume so locateVolume runs the witness.
    engine.assets.volumes.set(target.store, { Name: target.store, Driver: "local" });
    if (when === "acquisition") {
      engine.assets.images.delete(volumeWitnessImage.ref);
      engine.assets.registry.set(volumeWitnessImage.ref, {
        Id: volumeWitnessImage.digest,
        Size: 1,
        RepoDigests: [volumeWitnessImage.ref],
      });
      engine.observers.set("image.inspect", () => {
        engine.observers.delete("image.inspect");
        engine.assets.volumes.delete(target.store);
      });
    } else {
      engine.observers.set("container.list", ({ path }) => {
        if (!decodeURIComponent(path).includes('"label"')) return;
        engine.observers.delete("container.list");
        engine.assets.volumes.delete(target.store);
      });
    }

    const first = await finish();

    expect(engine.assets.volumes.has(target.store)).toBe(false);
    expect(engine.requests.some(({ operation }) => operation === "volume.create")).toBe(false);
    expect(engine.containers.history).toHaveLength(0);
    expect(first).toMatchObject({ kind: "refused", reason: "observation-failed", step: "volume" });
    expect(await record()).toEqual(before);
    expect(await Effect.runPromise(databaseMigrationUnsettled(stateStore, target.store))).toBe(true);
    expect((await Effect.runPromise(readVolumeInitialization(stateStore, key)))?.identity).toEqual(identity);

    const retry = await finish();
    expect(retry).toEqual({ kind: "retired", because: "volume-absent" });
    expect(await record()).toBeNull();
    expect(await Effect.runPromise(databaseMigrationUnsettled(stateStore, target.store))).toBe(false);
    expect(await Effect.runPromise(readVolumeInitialization(stateStore, key))).toBeNull();
  },
);
