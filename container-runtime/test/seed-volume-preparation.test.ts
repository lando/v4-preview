import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  PortablePath,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { dockerLifecycleDialect } from "../src/dialect.ts";
import { withSeedVolumePreparation } from "../src/seed-volume-preparation.ts";
import { seedFixture, seedReceipt } from "./support/seed-volume-preparation.ts";
import { bringUp, serviceContainerName } from "./support/service-creation.ts";

const root = AbsolutePath.make("/seed-target");
const provider = ProviderId.make("podman");
const store = "seed-target-data";
const web = ServiceName.make("web");
const plan = makeExecutableAppPlanFixture({
  id: AppId.make("seed-target"),
  root,
  provider,
  identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
  stores: [{ name: store, scope: "app", kind: "data" }],
  services: {
    [web]: makeServicePlanFixture({
      name: web,
      provider,
      type: "generic",
      artifact: { kind: "ref", ref: "alpine:3.20" },
      mounts: [
        { type: "volume", origin: "service", store, target: PortablePath.make("/data"), readOnly: false },
      ],
    }),
  },
});

test("a preparation apply reaches the seed only after volume initialization and leaves no writer", async () => {
  const { fake, state, options } = seedFixture(plan);
  const witness: string[] = [];
  await Effect.runPromise(
    withSeedVolumePreparation(
      {
        plan,
        wholeVolumes: new Set([store]),
        seed: (facts) =>
          Effect.gen(function* () {
            for (const fact of facts) {
              const { read } = yield* seedReceipt(state.service, fact).pipe(Effect.orDie);
              const receipt = yield* read.pipe(Effect.orDie);
              witness.push(`${fact.nativeName}:${receipt?.state._tag}:${receipt?.root}`);
            }
          }),
      },
      bringUp(plan, options),
    ).pipe(Effect.provide(state.layer)),
  );
  expect(witness).toEqual([`${store}:fresh:initialized`]);
  expect(fake.containers.get(serviceContainerName(plan, web))).toBeUndefined();
});

test.each([
  ["/data", "/private:state"],
  ["/data:project", "/private"],
] as const)(
  "a seed root initializer keeps %s empty but copies image payload into %s in the same batch",
  async (path, privatePath) => {
    const volumes = [
      { store, target: PortablePath.make(path) },
      { store: "agent-state", target: PortablePath.make(privatePath) },
    ];
    const targetPlan = makeExecutableAppPlanFixture({
      ...plan,
      stores: volumes.map(({ store: name }) => ({ name, scope: "app", kind: "data" })),
      services: {
        [web]: makeServicePlanFixture({
          name: web,
          provider,
          type: "generic",
          artifact: { kind: "ref", ref: "alpine:3.20" },
          projectUser: { name: "project", uid: 1001, gid: 1001 },
          mounts: volumes.map((volume) => ({
            ...volume,
            type: "volume",
            origin: "service",
            readOnly: false,
            initialization: { owner: "user", user: "1001:1001", mode: 0o755 },
          })),
        }),
      },
    });
    const { fake, state, options } = seedFixture(targetPlan);
    const copied: string[] = [];
    const seed = () =>
      Effect.sync(() => {
        // Model the daemon's copy-up from populated paths in the initializer image.
        const host = fake.containers.history[0]?.config.HostConfig;
        for (const { store, target } of volumes) {
          const bind = host?.Binds?.find((entry) => entry.startsWith(`${store}:${target}`));
          const mount = host?.Mounts?.find(
            ({ Type, Source, Target }) => Type === "volume" && Source === store && Target === target,
          );
          expect(bind ?? mount).toBeDefined();
          if (bind !== undefined ? !bind.endsWith(":nocopy") : mount?.VolumeOptions?.NoCopy !== true)
            copied.push(`${store}/image-default.txt`);
        }
      });
    await Effect.runPromise(
      withSeedVolumePreparation(
        { plan: targetPlan, wholeVolumes: new Set([store]), seed },
        bringUp(targetPlan, { ...options, dialect: dockerLifecycleDialect }),
      ).pipe(Effect.provide(state.layer)),
    );

    expect(copied).toEqual(["agent-state/image-default.txt"]);
    expect(fake.containers.history.map(({ name }) => name)).toEqual([
      expect.stringMatching(/^lando-volinit-/u),
    ]);
  },
);

test("a rejected seed does not create a writer for any target service", async () => {
  const { fake, options, state } = seedFixture(plan);
  const refused = new ProviderUnavailableError({
    providerId: provider,
    operation: "seed-fixture",
    message: "Fixture seed declined.",
    remediation: "Use a fresh fixture.",
  });
  const error = await Effect.runPromise(
    Effect.flip(
      withSeedVolumePreparation(
        {
          plan,
          wholeVolumes: new Set([store]),
          seed: () => Effect.fail(refused),
        },
        bringUp(plan, options),
      ).pipe(Effect.provide(state.layer)),
    ),
  );
  expect(error).toBe(refused);
  expect(fake.containers.get(serviceContainerName(plan, web))).toBeUndefined();
});
