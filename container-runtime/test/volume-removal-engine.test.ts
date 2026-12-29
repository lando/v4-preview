import { expect, test } from "bun:test";
import { identityRedactor } from "@lando/sdk/command-result";
import { ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { VolumeReceipts } from "@lando/sdk/services";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { deleteVolumeSnapshot } from "../src/teardown-volumes.ts";
import { VOLUME_OWNER_LABEL } from "../src/volume-ownership.ts";
import { volumeRemovalEngine } from "../src/volume-removal-engine.ts";
import { fakeEngineIdentity } from "./support/fake-engine.ts";
import { switchableEngine } from "./support/seeded-engine.ts";
import { generation, helperLabels } from "./support/stale-helper-engine.ts";

test.each(["exact removal", "teardown"] as const)(
  "%s preserves a transient engine outage swallowed by stale-holder cleanup",
  async (path) => {
    const state = makeTestStateStore();
    const { engine, info } = switchableEngine();
    const providerId = "lando";
    const appId = AppId.make("app");
    const ownerRoot = AbsolutePath.make("/apps/app");
    const name = "data";
    const endpointNamespace = "/test.sock";
    const key = JSON.stringify([`endpoint:${endpointNamespace}`, name]);
    const volume = { coordinationKey: key, nativeName: name, generation, ownerRoot };
    await Effect.runPromise(
      recordInterruptedPublication(state.service, {
        ...volume,
        key,
        operation: "restore-native",
        engine: fakeEngineIdentity,
      }),
    );
    const before = await Effect.runPromise(readVolumePublication(state.service, key));
    engine.assets.volumes.set(name, {
      Name: name,
      Labels: { [VOLUME_INSTANCE_LABEL]: generation, [VOLUME_OWNER_LABEL]: ownerRoot },
    });
    engine.seedContainer("old", {
      Image: "fixture",
      Labels: helperLabels(providerId),
      HostConfig: { Binds: [`${name}:/data`] },
    });
    const helper = engine.containers.get("old");
    if (!helper) throw new TypeError("Missing stale helper");
    helper.status = "exited";
    const outage = new ProviderUnavailableError({
      providerId,
      operation: "info",
      message: "Connection reset",
      details: { code: "ECONNRESET" },
      remediation: "Run `lando doctor` to check the runtime socket.",
    });
    engine.observers.set("container.inspect", () => engine.fail("engine.info", outage));
    const api = { info, request: engine.request };
    const plane = makeProviderDataPlane({
      providerId,
      api,
      endpointNamespace,
      redactor: identityRedactor,
      capabilities: { volumeSnapshot: "native" },
    });
    const remove =
      path === "exact removal"
        ? withPhysicalVolumeLock(
            state.service,
            { key, name, mode: "exclusive" },
            Effect.gen(function* () {
              const guard = yield* volumeRemovalEngine(providerId, volume);
              yield* plane.removeVolume({ app: appId, store: name }, generation).pipe(guard.observe);
            }),
          )
        : deleteVolumeSnapshot(
            {
              api,
              endpointNamespace,
              request: engine.request,
              ctx: { providerId, env: {}, remediation: "Retry cleanup." },
            },
            [
              {
                key,
                name,
                generation,
                appId,
                ownerRoot,
                shared: false,
                volumeClass: "data",
                matches: (labels) => labels[VOLUME_OWNER_LABEL] === ownerRoot,
              },
            ],
          ).pipe(
            Effect.provideService(
              VolumeReceipts,
              VolumeReceipts.of({ settleGone: () => Effect.void, settleAbsent: () => Effect.void }),
            ),
            Effect.asVoid,
          );
    const failure = await Effect.runPromise(
      TestClock.setTime(Date.UTC(2030, 0, 1)).pipe(
        Effect.andThen(remove),
        Effect.provide(TestClock.layer()),
        Effect.provide(state.layer),
        Effect.flip,
      ),
    );
    expect(failure).toBeInstanceOf(VolumeOperationError);
    expect(failure).toMatchObject({ operation: "removeVolume", cause: outage });
    expect(failure.cause).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.remediation).toContain(outage.remediation);
    expect(engine.containers.get("old")).toBeDefined();
    expect(engine.assets.volumes.has(name)).toBe(true);
    expect(await Effect.runPromise(readVolumePublication(state.service, key))).toEqual(before);
  },
);
