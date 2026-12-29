import { StateStore } from "@lando/sdk/services";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Stream } from "effect";
import { recordInterruptedPublication } from "../../src/testing/state-store.ts";
import type { withApp } from "./checkpoint-fixture.ts";
import { alpha, peer, storeA } from "./checkpoint-plan-fixture.ts";

type App = Parameters<Parameters<typeof withApp>[0]>[0];

export const archive = (payload: string) => new Bun.Archive({ payload }).bytes();

export const writePayload = async (app: App, store: string, value: string) => {
  const target = { app: app.applied.id, store, scope: "app" } as const;
  await Effect.runPromise(
    Effect.scoped(
      app.provider.importVolume({
        target,
        archive: Stream.make(await archive(value)),
        beforeCommit: Effect.void,
      }),
    ),
  );
  return async () => {
    const chunks = await Effect.runPromise(
      Effect.scoped(Stream.runCollect(app.provider.exportVolume(target))),
    );
    return (await new Bun.Archive(Buffer.concat(chunks)).files()).get("payload")?.text();
  };
};

export const cutShort = async (app: App, store: string, generation?: string) => {
  const target = { app: app.applied.id, store, scope: "app" } as const;
  const { coordinationKey, nativeName, identity } = await Effect.runPromise(
    app.provider.locateVolume(target),
  );
  if (identity === undefined) throw new Error("Missing fixture volume.");
  const state = await Effect.runPromise(app.provide(StateStore));
  await Effect.runPromise(
    recordInterruptedPublication(state, {
      key: coordinationKey,
      nativeName,
      providerId: app.applied.provider,
      generation: generation ?? identity.generation,
      ownerRoot: identity.ownerRoot,
    }),
  );
  return () => Effect.runPromise(readVolumePublication(state, coordinationKey));
};

export const recoverableSwap = async (app: App) => {
  await app.stop(alpha);
  await app.stop(peer);
  const current = await writePayload(app, storeA, "torn");
  const record = await cutShort(app, storeA);
  app.faults.staging = { store: storeA, archive: await archive("settled") };
  return { current, record };
};
