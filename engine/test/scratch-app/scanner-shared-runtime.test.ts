import { expect, test } from "bun:test";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { containerOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { podmanVolumeCreationLabels } from "@lando/container-runtime/podman/bring-up";
import { VolumeOperationError } from "@lando/sdk/errors";
import { parseLandofile } from "@lando/sdk/landofile";
import {
  AbsolutePath,
  LANDO_DATA_ROOT_LABEL,
  LandofileShape,
  ProviderId,
  type ServicePlan,
  planAppIdentity,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Deferred, Effect, Schema } from "effect";
import { mergeComposeExtension } from "../../src/planner/extensions.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { fixture, runScanner, scratchId, service, volume } from "./scanner-fixture.ts";

const nativePlan = (provider: string) =>
  makeAppPlanFixture({
    id: volume.ref.app,
    root: volume.identity.ownerRoot,
    provider: ProviderId.make(provider),
    identity: {
      ...planAppIdentity({ root: volume.identity.ownerRoot }),
      dataRoot: AbsolutePath.make(volume.labels[LANDO_DATA_ROOT_LABEL]),
    },
    extensions: { [SCRATCH_EXTENSION_KEY]: { id: scratchId } },
  });

test.each([
  { shared: true, expected: ["docker"] },
  { shared: false, expected: ["docker", "podman"] },
])("deletes physical scratch volumes once when shared=$shared", async ({ shared, expected }) => {
  // Given: adapter IDs are not physical runtime identities; generations can match across daemons.
  const dockerVolume = {
    ...volume,
    labels: { ...volume.labels, "dev.lando.provider": "docker" },
    identity: {
      ...volume.identity,
      coordinationKey: JSON.stringify(["endpoint:unix:///runtime-a/podman.sock", volume.identity.nativeName]),
    },
  };
  const podmanVolume = shared
    ? dockerVolume
    : {
        ...dockerVolume,
        labels: { ...dockerVolume.labels, "dev.lando.provider": "podman" },
        identity: {
          ...dockerVolume.identity,
          coordinationKey: JSON.stringify([
            "endpoint:unix:///runtime-b/podman.sock",
            volume.identity.nativeName,
          ]),
        },
      };
  const remaining = new Set([dockerVolume.identity.coordinationKey, podmanVolume.identity.coordinationKey]);
  const removals: string[] = [];
  const providers = [
    { id: "docker", observed: dockerVolume },
    { id: "podman", observed: podmanVolume },
  ].map(
    ({ id, observed }) =>
      fixture({
        id,
        list: () => Effect.succeed([]),
        listVolumes: () => Effect.succeed([observed]),
        removeVolume: (ref, generation) =>
          Effect.suspend(
            (): Effect.Effect<{ readonly outcome: "removed" } | { readonly outcome: "absent" }> => {
              expect(ref).toEqual(observed.ref);
              expect(generation).toBe(observed.identity.generation);
              removals.push(id);
              return remaining.delete(observed.identity.coordinationKey)
                ? Effect.succeed({ outcome: "removed" as const })
                : Effect.succeed({ outcome: "absent" as const });
            },
          ),
      }).provider,
  );

  // When
  const result = await runScanner(providers, (scanner) =>
    scanner.pruneScratch(scratchId).pipe(Effect.result),
  );

  // Then: one deletion through the owning adapter per physical identity, without hiding errors.
  expect(result._tag).toBe("Success");
  expect(removals).toEqual([...expected]);
});

test.each(["docker", "podman"] as const)(
  "uses the native volume selector to choose the owning adapter without exclusions (%s)",
  async (owner) => {
    const produce = owner === "docker" ? volumeCreationLabels : podmanVolumeCreationLabels;
    const labels = produce(nativePlan(owner), { name: volume.ref.store, scope: "app", kind: "data" });
    const generation = labels[VOLUME_INSTANCE_LABEL];
    if (generation === undefined) throw new Error("Native volume labels have no generation.");
    const observed = { ...volume, labels, identity: { ...volume.identity, generation } };
    const owners = [owner === "docker" ? "podman" : "docker", owner].map((id) =>
      fixture({ id, list: () => Effect.succeed([]), listVolumes: () => Effect.succeed([observed]) }),
    );

    await runScanner(
      owners.map(({ provider }) => provider),
      (scanner) => scanner.pruneScratch(scratchId),
    );

    expect(owners.map(({ removedVolumes }) => removedVolumes)).toEqual([
      [],
      [{ ref: observed.ref, generation }],
    ]);
  },
);

test.each([false, true])(
  "service containers with native labels are retained only under ambiguous provider placement (excluded=%s)",
  async (excluded) => {
    const plan = nativePlan("podman");
    const observed = {
      ...service,
      appRoot: plan.root,
      // This ID names the listing adapter, not the provider that created the container.
      providerId: ProviderId.make("docker"),
      labels: containerOwnershipLabels(plan, service.service),
    };
    const f = fixture({ id: "docker", list: () => Effect.succeed([observed]) });

    await runScanner([f.provider], (scanner) =>
      Effect.flatMap(
        scanner.prepareScratch(scratchId, true, {
          recordOnlyProviders: new Set(excluded ? [plan.provider] : []),
        }),
        ({ stop }) => stop,
      ),
    );

    expect(f.removedServices).toEqual(excluded ? [] : [observed]);
  },
);

test.each(["foreign-label", "unlabeled", "foreign-observer", "owned"] as const)(
  "rechecks scratch container provider evidence before removing it (%s)",
  async (evidence) => {
    const docker = ProviderId.make("docker");
    const podman = ProviderId.make("podman");
    const local = {
      ...service,
      providerId: docker,
      labels: { ...service.labels, "dev.lando.provider": docker },
    };
    let fresh: ServiceRuntimeInfo = local;
    const f = fixture({
      id: docker,
      list: () => Effect.sync(() => [fresh]),
    });

    const removed = await runScanner([f.provider], (scanner) =>
      Effect.gen(function* () {
        const prepared = yield* scanner.prepareScratch(scratchId, true);
        fresh = {
          ...local,
          providerId: evidence === "foreign-observer" ? podman : docker,
          labels:
            evidence === "unlabeled"
              ? service.labels
              : { ...service.labels, "dev.lando.provider": evidence === "foreign-label" ? podman : docker },
        };
        return yield* prepared.stop;
      }),
    );

    const eligible = evidence === "owned" || evidence === "unlabeled";
    expect(removed).toBe(eligible);
    expect(f.removedServices).toEqual(eligible ? [fresh] : []);
  },
);

test.each([false, true])(
  "an authored legacy provider label does not authorize an alias when its owner is excluded (%s)",
  async (excluded) => {
    const plan = nativePlan("podman");
    const docker = ProviderId.make("docker");
    const yaml = await Effect.runPromise(
      parseLandofile({
        file: `${plan.root}/.lando.yml`,
        cwd: plan.root,
        content:
          "name: demo\nservices:\n  app:\n    image: alpine\n    labels:\n      dev.lando.provider: docker\n",
      }),
    );
    const config = Schema.decodeUnknownSync(LandofileShape)(yaml).services?.[service.service];
    if (config === undefined) throw new Error("Missing authored service.");
    const draft: Pick<ServicePlan, "extensions"> = { extensions: {} };
    const { extensions } = mergeComposeExtension(draft, config);
    const { labels } = Schema.decodeUnknownSync(
      Schema.Struct({ labels: Schema.Record(Schema.String, Schema.String) }),
    )(extensions.compose);
    // Old creates forwarded this authored map before adding the standard scratch labels.
    const observed = {
      ...service,
      appRoot: plan.root,
      providerId: docker,
      labels: {
        ...labels,
        ...containerOwnershipLabels(plan, service.service),
      },
    };
    expect(observed.labels).toMatchObject({ "dev.lando.provider": docker });
    const f = fixture({ id: docker, list: () => Effect.succeed([observed]) });

    const result = await runScanner([f.provider], (scanner) =>
      Effect.gen(function* () {
        const prepared = yield* scanner.prepareScratch(scratchId, true, {
          recordOnlyProviders: new Set(excluded ? [plan.provider] : []),
        });
        yield* prepared.stop;
        return yield* prepared.destroy;
      }),
    );

    expect(f.removedServices).toEqual(excluded ? [] : [observed]);
    expect(result.skipped).toEqual(
      excluded ? [expect.objectContaining({ kind: "container", resource: observed.containerId })] : [],
    );
  },
);

test("keeps different observed generations eligible for provider validation", async () => {
  // Given
  const generations: string[] = [];
  const providers = ["docker", "podman"].map(
    (id) =>
      fixture({
        id,
        list: () => Effect.succeed([]),
        listVolumes: () =>
          Effect.succeed([
            {
              ...volume,
              identity: { ...volume.identity, generation: `${id}-generation` },
            },
          ]),
        removeVolume: (_ref, generation) =>
          Effect.sync(() => {
            generations.push(generation);
            return { outcome: "removed" as const };
          }),
      }).provider,
  );
  // When
  await runScanner(providers, (scanner) => scanner.pruneScratch(scratchId));
  // Then
  expect(generations).toEqual(["docker-generation", "podman-generation"]);
});

test.each([{ fails: false }, { fails: true }])(
  "finishes the container phase before volumes when container failure=$fails",
  async ({ fails }) => {
    // Given
    const remaining = new Set(["docker", "podman"]);
    const events: string[] = [];
    const failure = new VolumeOperationError({
      providerId: "podman",
      operation: "test",
      message: "refused",
      remediation: "Inspect provider volume state and retry the `test` volume operation.",
    });
    const providers = ["docker", "podman"].map(
      (id) =>
        fixture({
          id,
          list: () => Effect.succeed([{ ...service, providerId: ProviderId.make(id), containerId: id }]),
          listVolumes: () => Effect.succeed([volume]),
          bringDownObserved: (observed) =>
            Effect.suspend(() => {
              expect(observed.containerId).toBe(id);
              if (fails && id === "podman") return Effect.fail(failure);
              remaining.delete(id);
              events.push(`container:${id}`);
              return Effect.succeed({ service: observed.service, action: "removed" as const });
            }),
          removeVolume: () =>
            Effect.suspend(() => {
              events.push(`volume:${id}`);
              if (remaining.size > 0) return Effect.fail(failure);
              return Effect.succeed({ outcome: "removed" as const });
            }),
        }).provider,
    );
    // When
    const result = await runScanner(providers, (scanner) =>
      scanner.pruneScratch(scratchId).pipe(Effect.result),
    );
    // Then
    if (fails) {
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ScratchAppError", cause: failure } });
      expect(events.filter((event) => event.startsWith("volume:"))).toEqual([]);
    } else {
      expect(result._tag).toBe("Success");
      expect(events.slice(0, 2).sort()).toEqual(["container:docker", "container:podman"]);
      expect(events.slice(2)).toEqual(["volume:docker"]);
    }
  },
);

test("inventories independent providers concurrently with cancellation on timeout", async () => {
  // Given
  const secondStarted = Effect.runSync(Deferred.make<void>());
  let firstSettled = false;
  const first = fixture({
    id: "first",
    list: () =>
      Deferred.await(secondStarted).pipe(
        Effect.as([service]),
        Effect.ensuring(
          Effect.sync(() => {
            firstSettled = true;
          }),
        ),
      ),
  });
  const second = fixture({
    id: "second",
    list: () => Deferred.succeed(secondStarted, undefined).pipe(Effect.as([service])),
  });
  // When
  const result = await runScanner([first.provider, second.provider], (scanner) =>
    scanner.listScratchIds.pipe(Effect.timeout("1 second"), Effect.result),
  );
  // Then
  expect(firstSettled).toBe(true);
  expect(result).toMatchObject({ _tag: "Success", success: [scratchId] });
});
