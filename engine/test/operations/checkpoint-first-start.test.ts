import { expect, test } from "bun:test";
import type { StartAppOptions } from "@lando/sdk/app";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppPlan, type AppPlanBase, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { beta, checkpointPlan } from "./checkpoint-plan-fixture.ts";
import { databaseVolume, imageIdOf, unstamped, versionedPlan } from "./data-version-support.ts";
import { harnessCapabilities, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const ref = "mariadb:11.4";
const checkpointImage = imageIdOf("a");
const replacementImage = imageIdOf("b");
const sidecar = ServiceName.make("sidecar");
const replaceDatabase = (app: AppPlan, edit: (service: ServicePlan) => ServicePlan): AppPlan => ({
  ...app,
  services: Object.fromEntries(
    Object.entries(app.services).map(([name, service]) => [
      name,
      name === web.name ? edit(service) : service,
    ]),
  ),
});

const fixture = async (
  initialRegistryImage: string,
  options: {
    readonly retagBeforeCreate?: boolean;
    readonly noSeries?: boolean;
    readonly sidecar?: "unrelated" | "writer";
  } = {},
) => {
  const server = checkpointPlan(plan.root, "mariadb").services[beta];
  if (server === undefined) throw new Error("fixture requires a MariaDB service");
  const base = { ...server, name: web.name, provider: web.provider, mounts: [] };
  const database = replaceDatabase(unstamped(versionedPlan(plan, base, "11.4")), (service) => {
    const configured = {
      ...service,
      artifact: { kind: "ref", ref },
      pullPolicy: "always",
    } satisfies ServicePlan;
    if (!options.noSeries || service.dataVersion === undefined) return configured;
    const { series: _series, ...contract } = service.dataVersion;
    return { ...configured, dataVersion: contract };
  });
  const maintenance = {
    ...web,
    name: sidecar,
    endpoints: [],
    ...(options.sidecar === "writer"
      ? { mounts: database.services[web.name]?.mounts ?? [], artifact: { kind: "ref" as const, ref } }
      : {}),
  };
  const desired =
    options.sidecar === undefined
      ? database
      : { ...database, services: { ...database.services, [sidecar]: maintenance } };
  const stateStore = makeTestStateStore();
  const identity = databaseVolume(desired).identity;
  if (identity === undefined) throw new Error("fixture requires an owned database volume");
  await Effect.runPromise(
    Effect.gen(function* () {
      const receipt = yield* volumeInitialization(stateStore.service, identity);
      expect(yield* receipt.recordCreation).toBe(true);
      expect(yield* receipt.begin("seed", { service: web.name, imageId: checkpointImage })).toBe(true);
      expect(yield* receipt.finish({ operationId: "seed", outcome: "seeded" })).toBe(true);
    }),
  );
  let generation = identity.generation;
  let recorded: AppPlanBase | undefined = desired;
  const appliedPlans: AppPlanBase[] = [desired];
  let failApply = false;
  let registryImage = initialRegistryImage;
  const writerImages: string[] = [];
  const maintenanceImages: string[] = [];
  const tagImagesAtCreate: string[] = [];
  let localImage = checkpointImage;
  const artifact = (reference: string) => ({
    ref: reference,
    providerId: desired.provider,
    imageId: reference === checkpointImage ? checkpointImage : localImage,
    env: { MARIADB_VERSION: "1:11.4.2+maria~ubu2404" },
  });
  const { layer } = makeHarness({
    plannedApp: desired,
    appliedPlans,
    stateStore,
    readAppliedPlanStrict: () => Effect.sync(() => recorded),
    locateVolume: ({ store }) =>
      Effect.sync(() => ({
        coordinationKey: identity.coordinationKey,
        nativeName: store,
        identity: { ...identity, nativeName: store, generation },
      })),
    providerOverrides: {
      capabilities: { ...harnessCapabilities, artifactPull: true },
      pullArtifact: ({ ref, policy }) =>
        Effect.sync(() => {
          if (policy === "always") localImage = registryImage;
          return artifact(ref);
        }),
      findArtifact: ({ ref }) => Effect.sync(() => artifact(ref)),
    },
    onApply: (applied, applyOptions) => {
      if (failApply)
        return Effect.fail(
          new ProviderUnavailableError({
            providerId: desired.provider,
            operation: "fixture-apply",
            message: "Database failed to start.",
            remediation: "Retry activation.",
          }),
        );
      if (options.retagBeforeCreate) localImage = replacementImage;
      const service = applied.services[web.name];
      if (service?.artifact?.kind === "ref") {
        tagImagesAtCreate.push(artifact(ref).imageId);
        writerImages.push(artifact(service.artifact.ref).imageId);
      }
      const maintenance = applied.services[sidecar];
      if (maintenance?.artifact?.kind === "ref")
        maintenanceImages.push(artifact(maintenance.artifact.ref).imageId);
      recorded = applyOptions?.recordedPlan ?? applied;
      appliedPlans.splice(0, appliedPlans.length, recorded);
    },
  });
  return {
    writerImages,
    maintenanceImages,
    tagImagesAtCreate,
    forgetAppliedPlan: () => {
      recorded = undefined;
      appliedPlans.length = 0;
    },
    replaceVolume: () => {
      generation = "replacement-generation";
    },
    failNextApply: () => {
      failApply = true;
    },
    moveRegistryTag: () => {
      registryImage = replacementImage;
      failApply = false;
    },
    start: (options?: StartAppOptions) =>
      startApp(options, {
        app: { kind: "user", id: desired.id, root: desired.root },
        root: desired.root,
        plan: desired,
      }).pipe(Effect.provide(layer)),
  };
};

test("a pull of another patch cannot start the first writer of checkpoint data", async () => {
  const app = await fixture(replacementImage);
  const result = await Effect.runPromise(app.start().pipe(Effect.result));

  expect(app.writerImages).toEqual([]);
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
});

test("retaining seeded data without an applied plan still refuses another image for the first writer", async () => {
  const app = await fixture(replacementImage);
  app.forgetAppliedPlan();

  const result = await Effect.runPromise(app.start().pipe(Effect.result));

  expect(app.writerImages).toEqual([]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderUnavailableError", operation: "activate-checkpoint-seed" },
  });
});

test.each([false, true])(
  "the first writer uses the exact image despite a retag (no series: %p)",
  async (noSeries) => {
    const app = await fixture(checkpointImage, { retagBeforeCreate: true, noSeries });
    await Effect.runPromise(app.start());

    expect(app.tagImagesAtCreate).toEqual([replacementImage]);
    expect(app.writerImages).toEqual([checkpointImage]);
  },
);

test("after the first successful start, ordinary activation can pull and run a newer patch", async () => {
  const app = await fixture(checkpointImage);
  await Effect.runPromise(app.start());
  app.moveRegistryTag();

  await Effect.runPromise(app.start());

  expect(app.writerImages).toEqual([checkpointImage, replacementImage]);
});

test("a failed first apply leaves the generation guarded", async () => {
  const app = await fixture(checkpointImage);
  app.failNextApply();
  const failed = await Effect.runPromise(app.start().pipe(Effect.flip));
  expect(failed).toMatchObject({ operation: "fixture-apply" });
  app.moveRegistryTag();

  const retry = await Effect.runPromise(app.start().pipe(Effect.flip));

  expect(retry).toMatchObject({ operation: "activate-checkpoint-seed" });
  expect(app.writerImages).toEqual([]);
});

test("a receipt for a removed generation does not pin its replacement", async () => {
  const app = await fixture(checkpointImage, { retagBeforeCreate: true });
  app.replaceVolume();
  app.forgetAppliedPlan();

  await Effect.runPromise(app.start());

  expect(app.writerImages).toEqual([replacementImage]);
});

test("a selected start of another service leaves the first database writer guarded", async () => {
  const app = await fixture(replacementImage, { sidecar: "unrelated" });
  await Effect.runPromise(app.start({ services: [sidecar] }));

  const result = await Effect.runPromise(app.start({ services: [web.name] }).pipe(Effect.flip));

  expect(result).toMatchObject({ operation: "activate-checkpoint-seed" });
  expect(app.writerImages).toEqual([]);
});

test("starting a same-image maintenance writer does not clear the database's first-start guard", async () => {
  const app = await fixture(checkpointImage, { sidecar: "writer", retagBeforeCreate: true });
  await Effect.runPromise(app.start({ services: [sidecar] }));
  expect(app.maintenanceImages).toEqual([checkpointImage]);
  app.moveRegistryTag();

  const result = await Effect.runPromise(app.start({ services: [web.name] }).pipe(Effect.result));

  expect(app.writerImages).toEqual([]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { operation: "activate-checkpoint-seed" },
  });
});
