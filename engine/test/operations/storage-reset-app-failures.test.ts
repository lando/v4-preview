import { expect, test } from "bun:test";
import {
  failureOutcomeFromCause,
  mergeFailure,
  storageResetStartRemediation,
  taggedErrorJson,
} from "@lando/sdk/command-result";
import { CaError, ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppPlan, CertificateName, PortablePath } from "@lando/sdk/schema";
import { CertificateAuthority, PathsService } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer } from "effect";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { startApp } from "../../src/operations/start.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { CertificateAuthorityResolver } from "../../src/plugins/certificate-authority-resolver.ts";
import * as BuildOrchestrator from "../../src/services/build-orchestrator.ts";
import { byTag } from "./start-progress-topology-support.ts";
import {
  database,
  db,
  dbStore,
  desired,
  fixture,
  resetDb,
  resetProvider,
} from "./storage-reset-app-support.ts";

const unavailable = (operation: string) =>
  new ProviderUnavailableError({
    providerId: desired.provider,
    operation,
    message: `Runtime refused ${operation}.`,
    remediation: "Run `lando setup` to repair the runtime.",
  });

test.each(["pullArtifact", "buildArtifact"] as const)(
  "%s failure leaves every container and volume generation unchanged",
  async (operation) => {
    const failure = unavailable(operation);
    const provider = resetProvider();
    const source =
      operation === "buildArtifact"
        ? {
            ...database,
            artifact: { kind: "build" as const, context: desired.root, specInline: "FROM scratch" },
          }
        : database;
    const wanted: AppPlan = makeAppPlanFixture({
      ...desired,
      services: { ...desired.services, [db]: source },
      primaryService: desired.primaryService,
    });
    const app = fixture({
      wanted,
      prior: desired,
      provider,
      harness: {
        providerOverrides: {
          capabilities: { ...provider.capabilities, artifactBuild: true, artifactPull: true },
          [operation]: () => Effect.fail(failure),
        },
      },
    });
    const layer = BuildOrchestrator.layer.pipe(Layer.provideMerge(app.layer));
    await app.seed();
    const before = await app.resources();

    const exit = await Effect.runPromiseExit(
      resetAppStorage(resetDb, app.target).pipe(Effect.provide(layer)),
    );

    if (Exit.isSuccess(exit)) throw new Error(`expected ${operation} to fail`);
    expect(Cause.pretty(exit.cause)).toContain(failure.message);
    expect(await app.resources()).toEqual(before);
    expect(byTag(app.events, "pre-service-stop")).toEqual([]);
  },
);

test("certificate authority failure leaves every container and volume generation unchanged", async () => {
  const caError = new CaError({
    caId: "test-ca",
    message: "Certificate authority unavailable.",
    remediation: "Run `lando setup`.",
  });
  const ca = CertificateAuthority.of({
    id: caError.caId,
    setup: () => Effect.succeed({ trustStores: [] }),
    root: Effect.fail(caError),
    trustStores: Effect.succeed([]),
    issueCert: () => Effect.fail(caError),
  });
  const app = fixture();
  await app.seed();
  const before = await app.resources();

  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const { certsDir } = yield* PathsService;
      const leaf = serviceCertificatePaths(certsDir, routeOwnerFromPlan(desired).ownerKey, db);
      const wanted: AppPlan = makeAppPlanFixture({
        ...desired,
        services: {
          ...desired.services,
          [db]: makeServicePlanFixture({
            ...database,
            certs: { cn: CertificateName.make("db.test-start.internal"), sans: [], caId: ca.id },
            mounts: [
              ...database.mounts,
              ...[leaf.certPath, leaf.keyPath].map((source) => ({
                type: "bind" as const,
                source,
                target: PortablePath.make(source),
                readOnly: true,
                createHostPath: false,
                realization: "passthrough" as const,
              })),
            ],
          }),
        },
        primaryService: desired.primaryService,
      });
      return yield* Effect.flip(resetAppStorage(resetDb, { ...app.target, plan: wanted }));
    }).pipe(
      Effect.provideService(CertificateAuthorityResolver, { resolve: Effect.succeed(ca) }),
      Effect.provide(app.layer),
    ),
  );

  expect(error).toMatchObject({ _tag: "CaError", caId: ca.id, cause: caError });
  expect(await app.resources()).toEqual(before);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});

test("failed apply reports deleted storage, preserves cleanup errors, and converges on ordinary start", async () => {
  const provider = resetProvider();
  const failure = unavailable("apply");
  const cleanup = unavailable("cleanup");
  let applyFails = true;
  const app = fixture({
    provider,
    harness: {
      apply: (applied, options) =>
        applyFails
          ? Effect.failCause(mergeFailure(Cause.fail(failure), Cause.fail(cleanup), "cleanup"))
          : provider.apply(applied, options),
    },
  });
  await app.seed();
  const oldGeneration = await app.generation(dbStore);

  const exit = await Effect.runPromiseExit(
    resetAppStorage(resetDb, app.target).pipe(Effect.provide(app.layer)),
  );

  if (Exit.isSuccess(exit)) throw new Error("expected apply to fail");
  const outcome = failureOutcomeFromCause(exit.cause);
  expect(taggedErrorJson(outcome.error)).toMatchObject({ _tag: failure._tag, operation: "apply" });
  expect(taggedErrorJson(outcome.error).remediation).toContain(storageResetStartRemediation);
  expect(taggedErrorJson(outcome.error).remediation).toContain(failure.remediation);
  expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
  expect(outcome.failureContext).toEqual({
    storageDeleted: [dbStore],
    storageCreated: [],
    storageDeleteUnconfirmed: [],
  });
  expect(await app.generation(dbStore)).toBeUndefined();

  applyFails = false;
  await Effect.runPromise(startApp({}, app.target).pipe(Effect.provide(app.layer)));
  const freshGeneration = await app.generation(dbStore);
  expect(freshGeneration).toBeString();
  expect(freshGeneration).not.toBe(oldGeneration);
  expect(await app.inspect(db)).toMatchObject({ status: "running" });
});

test("a reset retried after failed apply finds the deleted volume absent and creates it", async () => {
  const provider = resetProvider();
  let failNext = true;
  const app = fixture({
    provider,
    harness: {
      apply: (plan, options) =>
        Effect.suspend(() => {
          if (!failNext) return provider.apply(plan, options);
          failNext = false;
          return Effect.fail(unavailable("apply"));
        }),
    },
  });
  await app.seed();
  const failure = await app.refuse();
  expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", operation: "apply" });
  expect(await app.generation(dbStore)).toBeUndefined();

  const retried = await app.reset();

  expect(retried.storage.reset).toEqual([
    expect.objectContaining({ store: dbStore, previous: "absent", fresh: "created" }),
  ]);
  expect(await app.inspect(db)).toMatchObject({ status: "running" });
});
