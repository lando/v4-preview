import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Schema } from "effect";
import { dockerLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpRequest } from "../src/engine-api.ts";
import { dockerEngineIdentity } from "../src/engine-identity.ts";
import { bringDown } from "../src/podman/bring-down.ts";
import { guardDockerStorage } from "../src/provider-storage-placement.ts";
import { volumeCreationLabels } from "../src/volume-creation.ts";
import { FakeEngine } from "./support/fake-engine.ts";
import { storageMarkerName } from "./support/fake-engine-assets.ts";

test.each([
  ["selected Docker", "healthy", "marker-named data"],
  ["selected Docker", "offline", "marker-named data"],
  ["unclassified client", "offline", "marker-named data"],
  ["selected Docker", "offline before delete", "marker-named data"],
  ["selected Docker", "offline", "marker-named shared cache"],
  ["selected Docker", "offline before delete", "marker-named shared cache"],
  ["selected Docker", "offline", "ordinary data"],
] as const)("planful teardown: %s, %s, %s", async (client, status, storage) => {
  const name = storage === "ordinary data" ? "data" : storageMarkerName;
  const store =
    storage === "marker-named shared cache"
      ? ({ name, kind: "cache", scope: "global" } as const)
      : ({ name, kind: "data", scope: "app" } as const);
  const providerId = ProviderId.make("docker");
  const plan = makeAppPlanFixture({ provider: providerId, services: {}, stores: [store] });
  const ctx = { providerId, remediation: "Retry.", env: {} };
  const endpoint = "/fixture.sock";
  const engine = new FakeEngine();
  const volume = { Name: store.name, Driver: "local", Labels: volumeCreationLabels(plan, store) };
  if (name === storageMarkerName) engine.assets.storageIdentity = volume;
  engine.assets.volumes.set(store.name, volume);
  const infoBody = JSON.stringify({ ID: "selected-docker" });
  let probes = 0;
  const request = (input: EngineHttpRequest) => {
    if (input.path === "/info")
      return Effect.sync(() => {
        const probe = probes++;
        const online =
          probe === 0 || status === "healthy" || (status === "offline before delete" && probe === 1);
        return online ? { status: 200, body: infoBody } : { status: 503, body: "" };
      });
    if (input.method === "GET" && input.path.startsWith("/networks/"))
      return Effect.succeed({ status: 404, body: "" });
    return engine.request(input).pipe(Effect.orDie);
  };
  const info = request({ method: "GET", path: "/info" }).pipe(
    Effect.flatMap((response) =>
      response.status === 200
        ? Effect.succeed(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(response.body))
        : Effect.fail(
            new ProviderUnavailableError({ ...ctx, operation: "info", message: "Engine offline." }),
          ),
    ),
  );
  const identity = dockerEngineIdentity(await Effect.runPromise(info), endpoint);
  if (identity === undefined) throw new Error("Expected a Docker identity");
  const api =
    client === "selected Docker"
      ? guardDockerStorage({ request, info }, { providerId, identity })
      : { request };
  const result = await Effect.runPromise(
    bringDown(plan, {
      ctx,
      api,
      dialect: dockerLifecycleDialect,
      volumes: true,
      purgeCaches: store.kind === "cache",
      endpointNamespace: endpoint,
    }).pipe(Effect.provide(makeTestStateStore().layer), Effect.result),
  );
  if (status === "healthy" || storage === "ordinary data") {
    expect(result).toMatchObject({ _tag: "Success", success: { volumesRemoved: { data: 1, cache: 0 } } });
    expect(engine.assets.volumes.has(store.name)).toBe(false);
    if (storage === "ordinary data") expect(probes).toBe(1); // Just the initial selection.
  } else if (store.kind === "cache") {
    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        volumesRemoved: { data: 0, cache: 0 },
        skipped: [
          { resource: store.name, errorTag: "ProviderUnavailableError", remediation: expect.any(String) },
        ],
      },
    });
    expect(engine.assets.volumes.get(store.name)).toEqual(volume);
  } else {
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ProviderUnavailableError",
        operation: "volume-reservation",
        details: { store: store.name },
      },
    });
    expect(engine.httpRequests.some(({ method }) => method === "DELETE")).toBe(false);
    expect(engine.assets.volumes.get(store.name)).toEqual(volume);
  }
});
