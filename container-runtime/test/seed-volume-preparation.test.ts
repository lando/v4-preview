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
import type { EngineHttpApi } from "../src/engine-api.ts";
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

test.each(["/data", "/data:project"])(
  "a seed root initializer cannot copy image payload into a new volume mounted at %s",
  async (path) => {
    const target = PortablePath.make(path);
    const targetPlan = makeExecutableAppPlanFixture({
      ...plan,
      services: {
        [web]: makeServicePlanFixture({
          name: web,
          provider,
          type: "generic",
          artifact: { kind: "ref", ref: "alpine:3.20" },
          projectUser: { name: "project", uid: 1001, gid: 1001 },
          mounts: [
            {
              type: "volume",
              origin: "service",
              store,
              target,
              readOnly: false,
              initialization: { owner: "user", user: "1001:1001", mode: 0o755 },
            },
          ],
        }),
      },
    });
    const { fake, state, options } = seedFixture(targetPlan);
    const inVolume: string[] = [];
    const request: NonNullable<EngineHttpApi["request"]> = (req) =>
      options.api.request?.(req).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            // Model the daemon's copy-up from a populated path in the initializer image.
            if (req.method !== "POST" || !req.path.startsWith("/containers/create?name=lando-volinit-"))
              return;
            const host = fake.containers.history.at(-1)?.config.HostConfig;
            const bind = host?.Binds?.find((entry) => entry.startsWith(`${store}:${target}`));
            const mount = host?.Mounts?.find(
              ({ Type, Source, Target }) => Type === "volume" && Source === store && Target === target,
            );
            if (bind !== undefined ? !bind.endsWith(":nocopy") : mount?.VolumeOptions?.NoCopy !== true)
              inVolume.push("image-default.txt");
          }),
        ),
      ) ?? Effect.die(new Error("Missing fixture request"));
    const observed: string[][] = [];
    await Effect.runPromise(
      withSeedVolumePreparation(
        {
          plan: targetPlan,
          wholeVolumes: new Set([store]),
          seed: () => Effect.sync(() => observed.push([...inVolume])).pipe(Effect.asVoid),
        },
        bringUp(targetPlan, { ...options, api: { request }, dialect: dockerLifecycleDialect }),
      ).pipe(Effect.provide(state.layer)),
    );

    expect(observed).toEqual([[]]);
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
