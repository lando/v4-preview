import { expect, test } from "bun:test";
import { redactProviderCause } from "@lando/redaction/provider-error";
import {
  encodeCommandResult,
  failureOutcomeFromCause,
  identityRedactor,
  mergeFailure,
} from "@lando/sdk/command-result";
import { ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, CommandResultEnvelope, DestroyAppResult, ProviderId } from "@lando/sdk/schema";
import { VolumeReceipts } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Cause, Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import { volumeWitnessImage } from "../src/helper-images.ts";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { bringDown } from "../src/podman/bring-down.ts";
import { standaloneSecretsRedactor } from "../src/redact.ts";
import { deleteVolumeSnapshot } from "../src/teardown-volumes.ts";
import { volumeCreationLabels } from "../src/volume-creation.ts";
import { VOLUME_OWNER_LABEL } from "../src/volume-ownership.ts";
import { volumeRemovalEngine } from "../src/volume-removal-engine.ts";
import { fakeEngineIdentity } from "./support/fake-engine.ts";
import { nativeEngineProvider, seededEngine, switchableEngine } from "./support/seeded-engine.ts";
import { generation, helperLabels } from "./support/stale-helper-engine.ts";

const nonRetiringReceipts = VolumeReceipts.of({
  settleGone: () => Effect.void,
  settleAbsent: () => Effect.void,
});

const engineOutage = (providerId: string) =>
  new ProviderUnavailableError({
    providerId,
    operation: "info",
    message: "Connection reset",
    details: { code: "ECONNRESET" },
    remediation: "Run `lando doctor` to check the runtime socket.",
  });

test.each(["engine outage", "unretired publication"] as const)(
  "bring-down reports the removed service's shutdown on volume refusal: %s",
  async (scenario) => {
    const state = makeTestStateStore();
    const provider = ProviderId.make("lando");
    const service = makeServicePlanFixture({ provider });
    const store = { name: "data", kind: "data", scope: "app" } as const;
    const plan = makeAppPlanFixture({
      provider,
      services: { [service.name]: service },
      stores: [store],
      networking: { perAppBridge: null },
    });
    const { api, engine } = seededEngine(plan, [{ service, status: "exited", exitCode: 143 }]);
    const containerId = engine.containers.history[0]?.id;
    const endpointNamespace = "/test.sock";
    const key = JSON.stringify([`endpoint:${endpointNamespace}`, store.name]);
    engine.assets.volumes.set(store.name, { Name: store.name, Labels: volumeCreationLabels(plan, store) });
    await Effect.runPromise(
      recordInterruptedPublication(state.service, {
        key,
        nativeName: store.name,
        operation: "restore-native",
        engine: fakeEngineIdentity,
      }),
    );
    const outage = engineOutage(provider);
    const cleanup = new ProviderUnavailableError({
      providerId: provider,
      operation: "close",
      message: "Connection close failed",
      remediation: "Check open connections.",
    });
    const client = {
      ...api,
      info:
        scenario === "engine outage"
          ? Effect.failCause(mergeFailure(Cause.fail(outage), Cause.fail(cleanup), "cleanup"))
          : engine.api.info,
    };

    const exit = await Effect.runPromiseExit(
      bringDown(plan, {
        api: client,
        ctx: { providerId: provider, env: {}, remediation: "Retry cleanup." },
        endpointNamespace,
        volumes: true,
      }).pipe(Effect.provide(state.layer), Effect.provideService(VolumeReceipts, nonRetiringReceipts)),
    );

    expect(engine.containers.entries.size).toBe(0);
    expect(engine.assets.volumes.has(store.name)).toBe(scenario === "engine outage");
    expect(await Effect.runPromise(readVolumePublication(state.service, key))).toBeDefined();
    if (Exit.isSuccess(exit)) throw new Error("Expected volume cleanup to be refused");
    const redactor = standaloneSecretsRedactor({});
    const outcome = failureOutcomeFromCause(redactProviderCause(exit.cause, redactor));
    expect(outcome.error).toBeInstanceOf(VolumeOperationError);
    const encoded = Effect.runSync(
      encodeCommandResult({ command: "destroy", resultSchema: DestroyAppResult, outcome, redactor }),
    );
    const { error } = Schema.decodeUnknownSync(Schema.fromJsonString(CommandResultEnvelope))(encoded);
    expect(error).toMatchObject({
      _tag: "VolumeOperationError",
      providerId: provider,
      operation: "removeVolume",
      store: store.name,
      details: {
        shutdownObservations: [
          {
            appId: plan.id,
            providerId: provider,
            service: service.name,
            containerId,
            status: "exited",
            exitCode: 143,
          },
        ],
      },
    });
    if (scenario === "engine outage") {
      expect(error).toMatchObject({
        remediation: expect.stringContaining(outage.remediation),
        cause: { _tag: outage._tag, operation: outage.operation, details: outage.details },
        additionalErrors: [
          { role: "cleanup", _tag: "VolumeOperationError", cause: { operation: cleanup.operation } },
        ],
      });
    }
  },
);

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
    const outage = engineOutage(providerId);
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
          ).pipe(Effect.provideService(VolumeReceipts, nonRetiringReceipts), Effect.asVoid);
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

test.each(["locate", "list", "remove"] as const)(
  "volumeRemovalEngine.observe does not recreate an adopted unlabeled volume lost during witness (%s)",
  async (path) => {
    const state = makeTestStateStore();
    const { engine, info } = switchableEngine();
    const providerId = "lando";
    const appId = AppId.make("app");
    const ownerRoot = AbsolutePath.make("/apps/app");
    const name = "data";
    const plane = nativeEngineProvider(() => engine, info);
    const { coordinationKey: key } = await Effect.runPromise(
      plane.locateVolume({ app: appId, store: name }, { metadataOnly: true }),
    );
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
    engine.assets.volumes.set(name, { Name: name, Driver: "local" });
    engine.assets.images.delete(volumeWitnessImage.ref);
    engine.assets.registry.set(volumeWitnessImage.ref, {
      Id: volumeWitnessImage.digest,
      Size: 1,
      RepoDigests: [volumeWitnessImage.ref],
    });
    let vanished = false;
    engine.observers.set("image.inspect", () => {
      engine.observers.delete("image.inspect");
      vanished = engine.assets.volumes.delete(name);
    });
    const failure = await Effect.runPromise(
      withPhysicalVolumeLock(
        state.service,
        { key, name, mode: "exclusive" },
        Effect.gen(function* () {
          const guard = yield* volumeRemovalEngine(providerId, volume);
          const action =
            path === "locate"
              ? plane.locateVolume({ app: appId, store: name }).pipe(Effect.asVoid)
              : path === "list"
                ? plane.listVolumes({ app: appId, store: name }).pipe(Effect.asVoid)
                : plane.removeVolume({ app: appId, store: name }, generation).pipe(Effect.asVoid);
          return yield* guard.observe(action);
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.provide(state.layer), Effect.flip),
    );
    expect(vanished).toBe(true);
    expect(failure).toBeInstanceOf(VolumeOperationError);
    expect(engine.assets.volumes.has(name)).toBe(false);
    expect(engine.containers.history).toHaveLength(0);
    expect(await Effect.runPromise(readVolumePublication(state.service, key))).toEqual(before);
  },
);
