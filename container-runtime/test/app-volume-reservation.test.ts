import { expect, test } from "bun:test";
import { AppId, PortablePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import { dockerEngineIdentity } from "../src/engine-identity.ts";
import { guardDockerStorage } from "../src/provider-storage-placement.ts";
import { standaloneSecretsRedactor } from "../src/redact.ts";
import { locateVolume, observeMountedVolume } from "../src/volume-observation.ts";
import { FakeEngine } from "./support/fake-engine.ts";
import { fakeStorageUuid, storageMarker, storageMarkerName } from "./support/fake-engine-assets.ts";

const ref = { app: AppId.make("reserved-test"), store: storageMarkerName };
const redactor = standaloneSecretsRedactor({});

test("offline metadata returns unknown presence without inspecting or mounting the marker-named volume", async () => {
  const provider = {
    providerId: "docker",
    endpointNamespace: "/test/engine",
    api: {
      request: ({ path }: { readonly path: string }) =>
        path === "/info" ? Effect.succeed({ status: 503, body: "" }) : Effect.die("Unexpected volume probe"),
    },
    runVolumeWitness: () => Effect.die("Unexpected volume witness"),
  };
  const result = await Effect.runPromise(
    locateVolume(provider, ref, { metadataOnly: true }).pipe(Effect.result),
  );
  expect(result).toMatchObject({ _tag: "Success", success: { nativeName: ref.store } });
  if (result._tag === "Success") expect(result.success.presence).toBeUndefined();
});

test.each(["unclassified client", "retained Docker client"] as const)(
  "locating the authored Podman marker never dispatches a named witness: %s",
  async (client) => {
    const mounts: string[] = [];
    let switched = client === "unclassified client";
    const raw = {
      info: Effect.sync(() => (switched ? { BuildahVersion: "1.40.0" } : { ID: "selected-docker" })),
      request: () => Effect.succeed({ status: 200, body: JSON.stringify(storageMarker(fakeStorageUuid)) }),
    };
    const providerId = "docker";
    const endpointNamespace = "/test/engine";
    const selection = dockerEngineIdentity(await Effect.runPromise(raw.info), endpointNamespace);
    if (client === "retained Docker client" && selection === undefined)
      throw new Error("Expected a selected Docker engine");
    const provider = {
      providerId,
      endpointNamespace,
      api: selection === undefined ? raw : guardDockerStorage(raw, { providerId, identity: selection }),
      runVolumeWitness: (name: string) =>
        Effect.sync(() => {
          mounts.push(name);
          return { exitCode: 0, stdout: "null", stderr: "" };
        }),
    };
    switched = true;
    const result = await Effect.runPromise(locateVolume(provider, ref).pipe(Effect.result));
    expect(mounts).toEqual([]);
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    const metadata = await Effect.runPromise(
      locateVolume(provider, ref, { metadataOnly: true }).pipe(Effect.result),
    );
    expect(metadata).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  },
);

test.each(["Podman", "Docker", "unclassified"] as const)(
  "volume discovery and exact removal distinguish the Podman marker from an owned Docker volume: %s",
  async (daemon) => {
    const engine = new FakeEngine();
    engine.assets.storageIdentity = undefined;
    const volume = {
      Name: storageMarkerName,
      Driver: "local",
      Labels: {
        "dev.lando.app": ref.app,
        "dev.lando.store": ref.store,
        "dev.lando.volume-owner": "/test/app",
        "dev.lando.volume-instance": fakeStorageUuid,
      },
    };
    engine.assets.volumes.set(storageMarkerName, volume);
    const port = makeProviderDataPlane({
      providerId: "docker",
      endpointNamespace: "/test/engine",
      api: {
        ...engine.api,
        info: Effect.succeed(
          daemon === "Docker"
            ? { ID: "fixture-docker" }
            : daemon === "Podman"
              ? { BuildahVersion: "1.40" }
              : {},
        ),
        request: (input) =>
          input.method === "GET" && input.path === `/volumes/${storageMarkerName}`
            ? Effect.succeed({ status: 200, body: JSON.stringify(volume) })
            : engine.request(input),
      },
      capabilities: { volumeSnapshot: "none" },
      redactor,
    });
    const listed = await Effect.runPromise(port.listVolumes({ app: ref.app }).pipe(Effect.result));
    const removed = await Effect.runPromise(port.removeVolume(ref, fakeStorageUuid).pipe(Effect.result));
    if (daemon === "Podman") {
      expect(listed).toMatchObject({ _tag: "Success", success: [] });
      expect(removed).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
      expect(engine.assets.volumes.get(storageMarkerName)).toEqual(volume);
    } else if (daemon === "Docker") {
      expect(listed).toMatchObject({ _tag: "Success", success: [{ ref }] });
      expect(removed).toMatchObject({ _tag: "Success", success: { outcome: "removed" } });
      expect(engine.assets.volumes.has(storageMarkerName)).toBe(false);
    } else {
      expect(listed).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
      expect(removed).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
      expect(engine.assets.volumes.get(storageMarkerName)).toEqual(volume);
    }
  },
);

test.each([
  ["direct", { _tag: "VolumeOperationError", store: storageMarkerName }],
  ["borrowed", { _tag: "VolumeOperationError", store: storageMarkerName }],
  ["borrowed without a name", { _tag: "ProviderUnavailableError", operation: "run.mountsFrom" }],
] as const)("a Podman helper cannot mount reserved or unverifiable storage: %s", async (source, failure) => {
  const engine = new FakeEngine();
  const port = makeProviderDataPlane({
    providerId: "docker",
    podman: true,
    api: {
      ...engine.api,
      request: (input) =>
        input.path === "/containers/source/json"
          ? Effect.succeed({
              status: 200,
              body: JSON.stringify({
                HostConfig: {},
                Mounts: [
                  {
                    Type: "volume",
                    ...(source === "borrowed without a name" ? {} : { Name: storageMarkerName }),
                    Destination: "/data",
                  },
                ],
              }),
            })
          : engine.request(input),
    },
    capabilities: { volumeSnapshot: "none" },
    redactor,
  });
  const result = await Effect.runPromise(
    Effect.scoped(
      port.run({
        image: "fixture:latest",
        command: ["true"],
        ...(source === "direct"
          ? {
              mounts: [
                {
                  store: storageMarkerName,
                  type: "volume",
                  target: PortablePath.make("/data"),
                  readOnly: true,
                },
              ],
            }
          : { mountsFrom: { containerId: "source", readOnly: true } }),
      }),
    ).pipe(Effect.result),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure });
  expect(engine.httpRequests.filter(({ method }) => method !== "GET")).toEqual([]);
});

test("a mounted Podman witness refuses an unverifiable sibling volume before borrowing mounts", async () => {
  const provider = {
    providerId: "docker",
    podman: true,
    api: {
      request: () =>
        Effect.succeed({
          status: 200,
          body: JSON.stringify({
            Mounts: [
              { Type: "volume", Name: "data", Destination: "/data" },
              { Type: "volume", Destination: "/unknown" },
            ],
            Name: "data",
            Driver: "local",
          }),
        }),
    },
    runWitness: () => Effect.die("A witness must not borrow unverifiable mounts."),
  };
  const result = await Effect.runPromise(
    observeMountedVolume(provider, {
      app: ref.app,
      containerId: "source",
      destination: PortablePath.make("/data"),
    }).pipe(Effect.result),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "VolumeOperationError", operation: "observeVolume" },
  });
});
