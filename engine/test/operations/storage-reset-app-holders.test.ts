import { expect, test } from "bun:test";
import { commonContainerLabels } from "@lando/container-runtime/plan";
import { bringUpRecreateReasons } from "@lando/container-runtime/podman/bring-up-recreate";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppPlan, PortablePath } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { byTag, web } from "./start-progress-topology-support.ts";
import {
  container,
  db,
  dbStore,
  desired,
  fixture,
  prerequisite,
  queue,
  resetDb,
  resetProvider,
  volume,
  volumeMount,
} from "./storage-reset-app-support.ts";

const approval = (preview: Awaited<ReturnType<ReturnType<typeof fixture>["preview"]>>) => ({
  stores: preview.reset.map(({ store }) => store.name),
  holders: preview.holders,
});

test.each(["observed", "possible"] as const)(
  "an %s old mount on a prerequisite blocks reset until that holder is disclosed and approved",
  async (evidence) => {
    const shared: AppPlan = makeAppPlanFixture({
      ...desired,
      services: {
        ...desired.services,
        [queue]: makeServicePlanFixture({
          ...prerequisite,
          mounts: [...prerequisite.mounts, volumeMount(dbStore, "/old-db")],
        }),
      },
      primaryService: desired.primaryService,
    });
    const provider = resetProvider();
    const app = fixture({
      prior: shared,
      provider,
      harness:
        evidence === "observed"
          ? {}
          : {
              providerOverrides: {
                volumeHolders: (ref, options) =>
                  Effect.gen(function* () {
                    const prerequisite = yield* provider.inspect(container(queue));
                    return (yield* provider.volumeHolders(ref, options)).filter(
                      ({ id }) => id !== prerequisite.containerId,
                    );
                  }),
              },
            },
    });
    await app.seed();
    const before = await app.resources();
    const oldHolder = await app.inspect(queue);
    const preview = await app.preview();
    expect(preview.holders).toEqual([db]);
    expect(preview.startScope.services).toContain(queue);

    const error = await app.refuse({ ...resetDb, approved: approval(preview) });

    expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "unexpected-holder" });
    expect(await app.resources()).toEqual(before);
    expect(byTag(app.events, "pre-service-stop")).toEqual([]);

    const reconciledMount = fixture({ provider: app.provider, wanted: shared, prior: shared });
    const request = { services: [db], scope: { kind: "targets", targets: ["/var/lib/mysql"] } } as const;
    const updated = await reconciledMount.preview(request);
    expect(updated.holders).toEqual([db, queue]);
    expect(updated.recreated).toEqual([queue]);
    expect(await reconciledMount.refuse({ ...request, approved: approval(preview) })).toMatchObject({
      _tag: "ServiceStorageResetError",
      reason: "selection-changed",
    });
    expect(await reconciledMount.resources()).toEqual(before);
    await reconciledMount.reset({ ...request, approved: approval(updated) });
    expect((await reconciledMount.inspect(queue)).containerId).not.toBe(oldHolder.containerId);
  },
);

test("an unapproved container with unverified mounts appears during builds and blocks deletion", async () => {
  const provider = resetProvider();
  let built = false;
  const app = fixture({
    provider,
    harness: {
      onBuild: () => {
        built = true;
      },
      providerOverrides: {
        list: (filter) =>
          provider.list(filter).pipe(
            Effect.map((rows) =>
              rows.map((row) => {
                if (!built || row.service !== web.name) return row;
                const { mounts: _, ...unverified } = row;
                return { ...unverified, containerId: "unverified-web", nativeName: "unverified-web" };
              }),
            ),
          ),
      },
    },
  });
  await app.seed();
  const before = await app.resources();

  const error = await app.refuse();

  expect(error).toMatchObject({
    _tag: "ServiceStorageResetError",
    reason: "unexpected-holder",
    holders: ["unverified-web"],
  });
  expect(await app.resources()).toEqual(before);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});

test("ordinary apply can replace a drifted prerequisite without approving or explicitly removing it", async () => {
  const provider = resetProvider();
  const changed: AppPlan = makeAppPlanFixture({
    ...desired,
    services: {
      ...desired.services,
      [queue]: makeServicePlanFixture({ ...prerequisite, command: ["queue", "--new-mode"] }),
    },
    primaryService: desired.primaryService,
  });
  const applyPolicies: boolean[] = [];
  const app = fixture({
    provider,
    wanted: changed,
    prior: desired,
    harness: {
      apply: (applied, options) =>
        Effect.gen(function* () {
          applyPolicies.push(options.reconcile);
          const queuePlan = applied.services[queue];
          if (queuePlan !== undefined) {
            const live = yield* provider.inspect(container(queue));
            // The in-memory provider does not implement config-drift replacement.
            const reasons = Result.getOrThrow(
              bringUpRecreateReasons(applied, queuePlan, {
                labels: Result.getOrThrow(commonContainerLabels(desired, prerequisite)),
              }),
            );
            if (reasons.includes("config")) yield* provider.bringDownObserved(live, "remove");
          }
          return yield* provider.apply(applied, options);
        }),
    },
  });
  await app.seed();
  const priorQueue = await app.inspect(queue);
  const priorWeb = await app.inspect(web.name);
  const preview = await app.preview();
  expect(preview.holders).toEqual([db]);
  expect(preview.recreated).toEqual([]);
  expect({ ...preview.startScope, services: [...preview.startScope.services].sort() }).toEqual({
    services: [db, queue],
    mayReplaceDriftedContainers: true,
    mayDiscardAnonymousVolumes: true,
  });

  await app.reset({ ...resetDb, approved: approval(preview) });

  expect((await app.inspect(queue)).containerId).not.toBe(priorQueue.containerId);
  expect((await app.inspect(web.name)).containerId).toBe(priorWeb.containerId);
  expect(byTag(app.events, "pre-service-stop").map(({ serviceName }) => serviceName)).toEqual([db]);
  expect(applyPolicies).toEqual([false]);
});

test.each(["foreign container", "unavailable inventory"] as const)(
  "refuses without stopping any container or changing any generation: %s",
  async (scenario) => {
    const inventoryFailure = new ProviderUnavailableError({
      providerId: desired.provider,
      operation: "volumeHolders",
      message: "Cannot list the volume holders.",
      remediation: "Check runtime access.",
    });
    const app = fixture(
      scenario === "foreign container"
        ? {}
        : { harness: { providerOverrides: { volumeHolders: () => Effect.fail(inventoryFailure) } } },
    );
    await app.seed();
    const holder = { id: "foreign-id", name: "foreign-db-reader" };
    if (scenario === "foreign container")
      await Effect.runPromise(
        app.provider.mountForeignVolume(volume(dbStore), holder, PortablePath.make("/data")),
      );
    const before = await app.resources();

    const error = await app.refuse();

    if (scenario === "foreign container")
      expect(error).toMatchObject({
        _tag: "ServiceStorageResetError",
        reason: "unexpected-holder",
        holders: [holder.name],
      });
    else expect(error).toBe(inventoryFailure);
    expect(await app.resources()).toEqual(before);
    expect(byTag(app.events, "pre-service-stop")).toEqual([]);
  },
);
