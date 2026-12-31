import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { volumeWitnessImage } from "@lando/container-runtime/data-plane";
import type { EngineHttpRequest, EngineHttpResponse } from "@lando/container-runtime/engine-api";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeRuntimeProvider } from "@lando/provider-lando";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, PortablePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema, Stream } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import {
  type WindowsSyncHelperSpec,
  ensureWindowsSyncHelper,
  inspectRecordedWindowsSyncBinding,
  inspectWindowsSyncHelper,
  prepareRecordedWindowsSyncDisposal,
  removeWindowsSyncHelper,
} from "../src/windows-sync-helper.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { podmanMarkerResponse, podmanMarkerResponseFor } from "./provider-fixture.ts";

const spec: WindowsSyncHelperSpec = {
  appId: "demo-id",
  appName: "demo",
  service: "web",
  mountKey: "app-mount",
  image: `example.invalid/lando-sync@sha256:${"a".repeat(64)}`,
};

const imageInspectPath = `/images/${encodeURIComponent(spec.image)}/json`;
const platformImageId = `sha256:${"b".repeat(64)}`;

type JsonRecord = Record<string, unknown>;
const clone = <T>(value: T): T => structuredClone(value);

const makeFakeApi = (image = spec.image) => {
  let volume: JsonRecord | undefined;
  let container: JsonRecord | undefined;
  const calls: EngineHttpRequest[] = [];
  const controls = {
    failVolumeInspectAfterCreate: false,
    failContainerInspectAfterCreate: false,
    helperCreateResponse: "valid" as "valid" | "malformed" | "lost",
    failContainerInspectAfterDelete: false,
    failDelete: false,
    imageId: platformImageId,
    repoDigests: [image],
  };
  const stateStore = makePluginStateStore(
    makeTestStateStore().service,
    AbsolutePath.make(makeProcessTestDir("lando-sync-helper-")),
    ownerOnlyFileAccess,
  );
  const response = (status: number, body: unknown = {}): EngineHttpResponse => ({
    status,
    body: JSON.stringify(body),
  });
  const api = {
    verifyStorage: Effect.void,
    request: (request: EngineHttpRequest) =>
      Effect.sync(() => {
        calls.push(request);
        const { method, path } = request;
        if (method === "GET" && path.startsWith("/containers/json?")) {
          return response(
            200,
            container === undefined
              ? []
              : [{ Id: container.Id, Labels: (container.Config as JsonRecord).Labels }],
          );
        }
        if (method === "GET" && path.startsWith("/volumes/")) {
          if (volume !== undefined && controls.failVolumeInspectAfterCreate) return response(500);
          return volume === undefined ? response(404) : response(200, volume);
        }
        if (method === "POST" && path === "/volumes/create") {
          if (volume !== undefined) return response(409);
          const body = request.body as JsonRecord;
          volume = {
            Name: body.Name,
            Driver: body.Driver,
            Labels: clone(body.Labels),
            CreatedAt: "2026-09-23T00:00:00Z",
          };
          return response(201, volume);
        }
        if (method === "GET" && path === `/images/${encodeURIComponent(image)}/json`) {
          return response(200, { Id: controls.imageId, RepoDigests: controls.repoDigests });
        }
        if (method === "GET" && path.startsWith("/containers/") && path.endsWith("/json")) {
          if (container !== undefined && controls.failContainerInspectAfterCreate) return response(500);
          if (container === undefined && controls.failContainerInspectAfterDelete) return response(500);
          return container === undefined ? response(404) : response(200, container);
        }
        if (method === "POST" && path.startsWith("/containers/create?name=")) {
          if (container !== undefined) return response(409);
          const body = request.body as JsonRecord;
          const host = body.HostConfig as JsonRecord;
          const name = new URL(`http://podman.test${path}`).searchParams.get("name");
          container = {
            Id: "helper-container-id",
            Name: `/${name}`,
            Image: platformImageId,
            ImageName: body.Image,
            Config: {
              Image: "example.invalid/lando-sync:latest",
              Entrypoint: clone(body.Entrypoint),
              Cmd: clone(body.Cmd),
              User: body.User,
              Labels: clone(body.Labels),
            },
            HostConfig: {
              NetworkMode: host.NetworkMode,
              RestartPolicy: clone(host.RestartPolicy),
            },
            Mounts: [
              {
                Type: "volume",
                Name: String((host.Binds as string[])[0]).split(":")[0],
                Destination: "/sync",
                RW: true,
              },
            ],
            State: { Running: false },
          };
          if (controls.helperCreateResponse === "malformed") return response(201, {});
          if (controls.helperCreateResponse === "lost") return response(500);
          return response(201, { Id: "helper-container-id" });
        }
        if (method === "POST" && path === "/containers/helper-container-id/start") {
          if (container === undefined) return response(404);
          container.State = { Running: true };
          return response(204);
        }
        if (method === "DELETE" && path === "/containers/helper-container-id?force=true&v=true") {
          if (container === undefined) return response(404);
          if (controls.failDelete) return response(500);
          container = undefined;
          return response(204);
        }
        if (method === "POST" && path.startsWith("/libpod/volumes/prune?")) {
          const params = new URL(`http://podman.test${path}`).searchParams;
          const filters = JSON.parse(params.get("filters") ?? "{}") as { label?: string[] };
          const wanted = filters.label?.[0];
          const actual = (volume?.Labels as JsonRecord | undefined)?.["dev.lando.sync.nonce"];
          if (container === undefined && wanted === `dev.lando.sync.nonce=${actual}`) {
            const removed = volume?.Name;
            volume = undefined;
            return response(200, { VolumesDeleted: [removed], SpaceReclaimed: 0 });
          }
          return response(200, { VolumesDeleted: [], SpaceReclaimed: 0 });
        }
        if (method === "DELETE" && path.startsWith("/volumes/")) {
          if (volume === undefined) return response(404);
          volume = undefined;
          return response(204);
        }
        throw new Error(`Unexpected Podman request: ${method} ${path}`);
      }),
  };
  return {
    api,
    stateStore,
    calls,
    controls,
    get volume() {
      return volume;
    },
    set volume(value: JsonRecord | undefined) {
      volume = value;
    },
    get container() {
      return container;
    },
    set container(value: JsonRecord | undefined) {
      container = value;
    },
  };
};

const failureOf = async (effect: ReturnType<typeof ensureWindowsSyncHelper>) => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (result._tag !== "Failure") throw new Error("Expected owned sync helper operation to fail");
  return result.failure;
};

const recordedTarget = { service: spec.service, mountKey: spec.mountKey, volumeName: "demo-web-app-mount" };

const makePreparedSyncProvider = async (
  swap?: "pull" | "create" | "missing",
  respond?: (input: EngineHttpRequest) => EngineHttpResponse | undefined,
) => {
  const image = volumeWitnessImage.ref;
  const fake = makeFakeApi(image);
  const replacement = podmanMarkerResponse("2d80609e-9ae7-4860-98db-b1b54f2336ed");
  let marker: EngineHttpResponse = replacement;
  let imagePulled = false;
  const nativeWrites: EngineHttpRequest[] = [];
  const providerId = ProviderId.make("lando");
  const root = AbsolutePath.make("/tmp/guarded-sync");
  const appId = AppId.make(spec.appId);
  const app = { kind: "user", id: appId, root } as const;
  const service = ServiceName.make(spec.service);
  const destination = PortablePath.make("/app");
  const plan = makeAppPlanFixture({
    id: appId,
    name: spec.appName,
    slug: spec.appName,
    root,
    provider: providerId,
    services: {
      [service]: makeServicePlanFixture({
        name: service,
        provider: providerId,
        mounts: [
          {
            type: "bind",
            role: "app",
            source: root,
            target: destination,
            readOnly: false,
            realization: "accelerated",
            excludes: [],
            includes: [],
            mountKey: spec.mountKey,
          },
        ],
      }),
    },
    fileSync: [
      {
        engineId: "mutagen",
        session: {
          app,
          service,
          mountKey: spec.mountKey,
          source: root,
          target: { _tag: "volume", name: recordedTarget.volumeName, path: destination },
          mode: "two-way-safe",
          excludes: [".git"],
        },
      },
    ],
  });
  const provider = await Effect.runPromise(
    makeRuntimeProvider({
      platform: "win32",
      providerSocketPath: "managed",
      sanitizeAppliedPlan: stripHostProxyRunLando,
      appliedPlanState: fake.stateStore,
      podmanApi: {
        info: Effect.succeed({ host: { arch: "x64" } }),
        ping: Effect.void,
        request: (input) =>
          Effect.suspend(() => {
            const response = respond?.(input);
            if (response !== undefined) return Effect.succeed(response);
            if (podmanMarkerResponseFor(input) !== undefined) return Effect.succeed(marker);
            if (input.path === `/libpod/images/${encodeURIComponent(image)}/json`) {
              if (swap === "pull") marker = replacement;
              return Effect.succeed(
                imagePulled
                  ? { status: 200, body: JSON.stringify({ Id: platformImageId, RepoDigests: [image] }) }
                  : { status: 404, body: "{}" },
              );
            }
            if (input.method !== "GET") nativeWrites.push(input);
            if (input.path === "/containers/helper-container-id/exec")
              return Effect.succeed({ status: 201, body: '{"Id":"chown"}' });
            if (input.path === "/exec/chown/start") return Effect.succeed({ status: 204, body: "" });
            if (input.path === "/exec/chown/json")
              return Effect.succeed({ status: 200, body: '{"Running":false,"ExitCode":0}' });
            return fake.api.request(input).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (input.path !== "/volumes/create") return;
                  if (swap === "create") marker = replacement;
                  if (swap === "missing") marker = { status: 404, body: "{}" };
                }),
              ),
            );
          }),
        stream: (input) =>
          Stream.fromEffect(
            Effect.sync(() => {
              nativeWrites.push(input);
              imagePulled = true;
              return new TextEncoder().encode("{}\n");
            }),
          ),
      },
    }),
  );
  const prepare = provider.prepareFileSyncTargets;
  const dispose = provider.disposeFileSyncTargets;
  const prepareRecordedTarget = provider.prepareRecordedFileSyncDisposal;
  if (
    prepare === undefined ||
    dispose === undefined ||
    prepareRecordedTarget === undefined ||
    provider.readEngineIdentity === undefined
  )
    throw new Error("Expected Windows prepared file-sync support");
  marker = podmanMarkerResponse();
  const approval = await Effect.runPromise(provider.readEngineIdentity);
  if (approval === undefined) throw new Error("Expected an initial storage identity");

  return {
    fake,
    nativeWrites,
    proof: { providerId, identity: approval },
    prepare: prepare(plan),
    dispose: dispose(plan),
    prepareRecordedTarget: prepareRecordedTarget({ app, targets: [recordedTarget] }),
  };
};

test.each([
  { scenario: "same store after provider construction", scope: true, swap: undefined, writes: 6 },
  { scenario: "replacement before streamed pull", scope: true, swap: "pull", writes: 0 },
  { scenario: "replacement after volume creation", scope: true, swap: "create", writes: 2 },
  { scenario: "marker missing after volume creation", scope: true, swap: "missing", writes: 2 },
  { scenario: "no approved identity", scope: false, swap: undefined, writes: 0 },
] as const)("guards prepared target mutations: $scenario", async ({ scope, swap, writes }) => {
  const { fake, nativeWrites, proof, prepare } = await makePreparedSyncProvider(swap);
  const result = await Effect.runPromise(
    Effect.result(withTeardownStorage(scope ? proof : undefined, prepare)),
  );

  if (scope && swap === undefined) {
    expect(result).toMatchObject({
      _tag: "Success",
      success: { targets: [{ endpoint: { containerId: "helper-container-id" } }] },
    });
  } else {
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ProviderUnavailableError",
        ...(swap === "pull"
          ? { cause: { operation: "storage-identity" } }
          : { operation: "storage-identity" }),
      },
    });
    expect(fake.container).toBeUndefined();
  }
  expect(nativeWrites).toHaveLength(writes);
  expect(nativeWrites.filter(({ retryApiVersion }) => retryApiVersion !== false)).toEqual([]);
});

test("preserves an interrupted cleanup receipt when the replacement store reports absence", async () => {
  let socket: "original" | "switch-on-inspect" | "replacement" = "original";
  const replacement = podmanMarkerResponse("2d80609e-9ae7-4860-98db-b1b54f2336ed");
  const { fake, proof, prepare, dispose } = await makePreparedSyncProvider(undefined, (input) => {
    if (socket === "switch-on-inspect" && input.path === "/volumes/demo-web-app-mount")
      socket = "replacement";
    if (socket !== "replacement") return undefined;
    expect(input.method).toBe("GET");
    return podmanMarkerResponseFor(input) === undefined ? { status: 404, body: "{}" } : replacement;
  });
  await Effect.runPromise(withTeardownStorage(proof, prepare));
  const disposeOnApprovedStorage = withTeardownStorage(proof, dispose);
  fake.controls.failDelete = true;
  const interrupted = await Effect.runPromise(Effect.result(disposeOnApprovedStorage));
  expect(interrupted).toMatchObject({
    _tag: "Failure",
    failure: { operation: "syncHelper.container.remove" },
  });
  expect(fake.container).toMatchObject({ Id: "helper-container-id" });
  fake.controls.failDelete = false;

  socket = "switch-on-inspect";
  const foreignAbsence = await Effect.runPromise(Effect.result(disposeOnApprovedStorage));
  socket = "original";
  const recovered = await Effect.runPromise(Effect.result(disposeOnApprovedStorage));

  expect({ foreignAbsence, recovered }).toMatchObject({
    foreignAbsence: {
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
    },
    recovered: { _tag: "Success" },
  });
  expect(fake.container).toBeUndefined();
  expect(fake.volume).toBeUndefined();
});

test.each([
  "before helper deletion",
  "before volume prune",
  "when the foreign store reports absence",
] as const)("guards recorded disposal when the storage marker disappears %s", async (scenario) => {
  let executing = false;
  let volumeInspections = 0;
  let storageLost = false;
  const { fake, nativeWrites, proof, prepare, prepareRecordedTarget } = await makePreparedSyncProvider(
    undefined,
    (input) => {
      const markerRead = podmanMarkerResponseFor(input) !== undefined;
      if (executing) {
        if (input.path === `/volumes/${recordedTarget.volumeName}`) {
          volumeInspections += 1;
          if (
            scenario === "when the foreign store reports absence" ||
            (scenario === "before helper deletion" && volumeInspections === 2)
          )
            storageLost = true;
        }
        if (scenario === "before volume prune" && input.method === "DELETE") storageLost = true;
      }
      if (!storageLost) return undefined;
      if (markerRead) return { status: 404, body: "{}" };
      if (scenario === "when the foreign store reports absence" && input.method === "GET")
        return { status: 404, body: "{}" };
      return undefined;
    },
  );
  await Effect.runPromise(withTeardownStorage(proof, prepare));
  if (scenario === "when the foreign store reports absence") {
    fake.controls.failDelete = true;
    const interrupted = await Effect.runPromise(prepareRecordedTarget);
    expect(await Effect.runPromise(Effect.result(withTeardownStorage(proof, interrupted)))).toMatchObject({
      _tag: "Failure",
      failure: { operation: "syncHelper.container.remove" },
    });
    fake.controls.failDelete = false;
  }
  const disposeRecorded = await Effect.runPromise(prepareRecordedTarget);
  const before = nativeWrites.length;
  executing = true;

  const refused = await Effect.runPromise(Effect.result(withTeardownStorage(proof, disposeRecorded)));

  expect(refused).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
  });
  if (scenario === "before volume prune") {
    expect(nativeWrites.slice(before)).toMatchObject([{ method: "DELETE", retryApiVersion: false }]);
    expect(fake.container).toBeUndefined();
  } else {
    expect(nativeWrites.slice(before)).toEqual([]);
    expect(fake.container).toMatchObject({ Id: "helper-container-id" });
  }
  expect(fake.volume).toBeDefined();
  executing = false;
  storageLost = false;
  const retry = await Effect.runPromise(prepareRecordedTarget);
  expect(await Effect.runPromise(withTeardownStorage(proof, retry))).toBe(1);
  expect(fake.container).toBeUndefined();
  expect(fake.volume).toBeUndefined();
  // A receipt-free preflight can list native holdings without an active proof.
  await Effect.runPromise(prepareRecordedTarget);
});

const recordedApp = {
  kind: "user",
  id: spec.appId,
  root: AbsolutePath.make("C:\\lando-test\\demo"),
} as const;
const boundSpec = { ...spec, root: recordedApp.root };

const prepareRecorded = (
  fake: ReturnType<typeof makeFakeApi>,
  app = recordedApp,
  targets = [recordedTarget],
) =>
  prepareRecordedWindowsSyncDisposal(
    fake.api,
    fake.stateStore,
    { providerId: "lando", remediation: "Retry the test.", env: {} },
    app,
    targets,
  );

describe("Recorded Windows sync target disposal", () => {
  test("proves the complete set without writing and counts volumes actually pruned", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, boundSpec));
    const before = fake.calls.length;
    const failure = await Effect.runPromise(
      Effect.result(
        prepareRecorded(fake, recordedApp, [
          recordedTarget,
          { ...recordedTarget, volumeName: "foreign-volume" },
        ]),
      ),
    );
    expect(failure._tag).toBe("Failure");
    expect(fake.calls.slice(before).every(({ method }) => method === "GET")).toBe(true);
    const dispose = await Effect.runPromise(prepareRecorded(fake));
    expect(fake.calls.slice(before).every(({ method }) => method === "GET")).toBe(true);
    expect(await Effect.runPromise(dispose)).toBe(1);
    expect(fake.volume).toBeUndefined();
    expect(fake.container).toBeUndefined();
    expect(await Effect.runPromise(await Effect.runPromise(prepareRecorded(fake)))).toBe(0);
  });

  test("a version 2 receipt cannot prove the original root even if it contains extra fields", async () => {
    const fake = makeFakeApi();
    const key = `${createHash("sha256")
      .update(JSON.stringify([spec.appId, spec.service, spec.mountKey]))
      .digest("hex")}.json`;
    const bucket = await Effect.runPromise(
      fake.stateStore.open({
        namespace: "windows-sync-helpers",
        key,
        schema: Schema.Unknown,
        version: 2,
        codec: "json",
        mode: 0o600,
        lock: "advisory",
      }),
    );
    await Effect.runPromise(
      bucket.set({
        phase: "claimed",
        specDigest: "a".repeat(64),
        volumeNonce: "b".repeat(64),
        helperNonce: "c".repeat(64),
        containerId: null,
        volumeCreatedAt: null,
        binding: { root: recordedApp.root, appName: spec.appName, image: spec.image },
      }),
    );
    expect(
      await Effect.runPromise(
        inspectRecordedWindowsSyncBinding(fake.stateStore, recordedApp, recordedTarget),
      ),
    ).toMatchObject({ supported: false });
    const result = await Effect.runPromise(Effect.result(prepareRecorded(fake)));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        message: expect.stringContaining("original project folder"),
        remediation: expect.stringContaining("--keep-data"),
      },
    });
    expect(fake.calls).toEqual([]);
  });

  test("rejects a different root or unbound receipt before native mutation", async () => {
    for (const candidate of [boundSpec, spec]) {
      const fake = makeFakeApi();
      await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, candidate));
      const before = fake.calls.length;
      const app =
        candidate === boundSpec
          ? { ...recordedApp, root: AbsolutePath.make("C:\\lando-test\\other") }
          : recordedApp;
      expect((await Effect.runPromise(Effect.result(prepareRecorded(fake, app))))._tag).toBe("Failure");
      expect(fake.calls.slice(before)).toEqual([]);
      expect(fake.volume).toBeDefined();
    }
  });

  test("rejects bound receipts through ordinary helper operations at a different app root", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, boundSpec));
    const other = { ...boundSpec, root: "C:\\lando-test\\other" };
    const offline = inspectRecordedWindowsSyncBinding(
      fake.stateStore,
      { ...recordedApp, root: AbsolutePath.make(other.root) },
      recordedTarget,
    );
    expect((await Effect.runPromise(Effect.result(offline)))._tag).toBe("Failure");
    const before = fake.calls.length;
    expect(
      (await Effect.runPromise(Effect.result(ensureWindowsSyncHelper(fake.api, fake.stateStore, other))))
        ._tag,
    ).toBe("Failure");
    expect(
      (await Effect.runPromise(Effect.result(inspectWindowsSyncHelper(fake.api, fake.stateStore, other))))
        ._tag,
    ).toBe("Failure");
    expect(
      (
        await Effect.runPromise(
          Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, other, { removeVolume: true })),
        )
      )._tag,
    ).toBe("Failure");
    expect(fake.calls.slice(before)).toEqual([]);
  });

  test("refuses an altered receipt generation, a foreign volume label, or new resources after absence", async () => {
    const fake = makeFakeApi();
    const absentDisposal = await Effect.runPromise(prepareRecorded(fake));
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, boundSpec));
    const ownedDisposal = await Effect.runPromise(prepareRecorded(fake));
    expect((await Effect.runPromise(Effect.result(absentDisposal)))._tag).toBe("Failure");
    const volume = fake.volume;
    if (volume === undefined) throw new Error("Expected the prepared volume");
    const labels = volume.Labels as JsonRecord;
    const originalNonce = labels["dev.lando.sync.nonce"];
    labels["dev.lando.sync.nonce"] = "other-nonce";
    const before = fake.calls.length;
    expect((await Effect.runPromise(Effect.result(ownedDisposal)))._tag).toBe("Failure");
    expect(fake.calls.slice(before).every(({ method }) => method === "GET")).toBe(true);

    labels["dev.lando.sync.nonce"] = originalNonce;
    expect(await Effect.runPromise(ownedDisposal)).toBe(1);
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, boundSpec));
    const replacement = fake.calls.length;
    expect((await Effect.runPromise(Effect.result(ownedDisposal)))._tag).toBe("Failure");
    expect(fake.calls.slice(replacement)).toEqual([]);
    expect(fake.volume).toBeDefined();
  });

  test("retries a recorded removal after the helper vanished and refuses a stranded helper without a receipt", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, boundSpec));
    const orphan = clone(fake.container);
    const disposal = await Effect.runPromise(prepareRecorded(fake));
    fake.controls.failContainerInspectAfterDelete = true;
    expect((await Effect.runPromise(Effect.result(disposal)))._tag).toBe("Failure");
    expect(fake.container).toBeUndefined();
    expect(fake.volume).toBeDefined();
    fake.controls.failContainerInspectAfterDelete = false;
    const inspect = inspectRecordedWindowsSyncBinding(fake.stateStore, recordedApp, recordedTarget, fake.api);
    const absent = await Effect.runPromise(inspect);
    const retry = await Effect.runPromise(prepareRecorded(fake));
    fake.container = orphan;
    expect((await Effect.runPromise(inspect)).identity).not.toBe(absent.identity);
    const before = fake.calls.length;
    expect((await Effect.runPromise(Effect.result(retry)))._tag).toBe("Failure");
    expect(fake.calls.slice(before).every(({ method }) => method === "GET")).toBe(true);
    fake.container = undefined;
    expect(await Effect.runPromise(await Effect.runPromise(prepareRecorded(fake)))).toBe(1);
    fake.container = orphan;
    expect((await Effect.runPromise(Effect.result(prepareRecorded(fake))))._tag).toBe("Failure");
  });
});

describe("Windows named-volume sync helper", () => {
  test("creates an owned volume before a persistent isolated helper and reuses both", async () => {
    const fake = makeFakeApi();
    const endpoint = await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));

    expect(endpoint).toEqual({
      containerId: "helper-container-id",
      containerName: expect.stringMatching(/^lando-sync-demo-id-[a-f0-9]{16}$/u),
      volumeName: "demo-web-app-mount",
      path: "/sync",
    });
    expect(
      fake.calls
        .filter((call) => call.path !== imageInspectPath)
        .map(({ method, path }) => `${method} ${path}`),
    ).toEqual([
      "GET /volumes/demo-web-app-mount",
      `GET /containers/${endpoint.containerName}/json`,
      "POST /volumes/create",
      "GET /volumes/demo-web-app-mount",
      `GET /containers/${endpoint.containerName}/json`,
      `POST /containers/create?name=${endpoint.containerName}`,
      `GET /containers/${endpoint.containerName}/json`,
      "POST /containers/helper-container-id/start",
      `GET /containers/${endpoint.containerName}/json`,
    ]);
    const volumeCreate = fake.calls.find((call) => call.path === "/volumes/create");
    expect(volumeCreate?.body).toMatchObject({
      Name: "demo-web-app-mount",
      Driver: "local",
      Labels: {
        "dev.lando.provider": "lando",
        "dev.lando.app": "demo-id",
        "dev.lando.sync.service": "web",
        "dev.lando.sync.mount-key": "app-mount",
        "dev.lando.sync.kind": "volume",
      },
    });
    const helperCreate = fake.calls.find((call) => call.path.startsWith("/containers/create?"));
    expect(helperCreate?.body).toMatchObject({
      Image: spec.image,
      Entrypoint: ["sh", "-c"],
      Cmd: ["while :; do sleep 3600; done"],
      User: "0:0",
      HostConfig: {
        LogConfig: { Type: "k8s-file", Config: { "max-size": "30m" } },
        Binds: ["demo-web-app-mount:/sync:rw"],
        NetworkMode: "none",
        RestartPolicy: { Name: "unless-stopped" },
      },
    });
    const volume = fake.volume;
    const container = fake.container;
    if (volume === undefined || container === undefined) throw new Error("Expected owned helper resources");
    (volume.Labels as JsonRecord)["io.podman.extra"] = "runtime";
    volume.Options = {};
    ((container.Config as JsonRecord).Labels as JsonRecord)["org.opencontainers.image.title"] = "helper";
    const count = fake.calls.length;
    expect(await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).toEqual(
      endpoint,
    );
    expect(fake.calls.slice(count).map(({ method }) => method)).toEqual(["GET", "GET", "GET"]);
  });

  test("refuses an existing foreign or unlabelled volume before container creation", async () => {
    const fake = makeFakeApi();
    fake.volume = { Name: "demo-web-app-mount", Driver: "local", Labels: {} };
    const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.message).toContain("ownership receipt");
    expect(fake.calls.some((call) => call.method === "POST")).toBe(false);
  });

  test("refuses same-labelled local volumes with driver options on reuse and cleanup", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const volume = fake.volume;
    if (volume === undefined) throw new Error("Expected sync volume");
    volume.Options = { type: "none", device: "/host/path", o: "bind" };
    const count = fake.calls.length;
    const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect(error.message).toContain("different specification");
    expect(fake.calls.slice(count).some((call) => call.path.startsWith("/containers/"))).toBe(false);
    const cleanup = await Effect.runPromise(
      Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec, { removeVolume: true })),
    );
    expect(cleanup._tag).toBe("Failure");
    expect(fake.volume).toBeDefined();
    expect(fake.container).toBeDefined();
    expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  test("refuses privileged, device, port, and shared-namespace helper drift", async () => {
    const changes: ReadonlyArray<readonly [string, unknown]> = [
      ["Privileged", true],
      ["Devices", [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda" }]],
      ["DeviceRequests", [{ Driver: "nvidia" }]],
      ["PortBindings", { "8080/tcp": [{ HostPort: "8080" }] }],
      ["PublishAllPorts", true],
      ["PidMode", "host"],
      ["IpcMode", "host"],
      ["UTSMode", "host"],
      ["UsernsMode", "host"],
      ["CgroupnsMode", "host"],
      ["CapAdd", ["SYS_ADMIN"]],
      ["SecurityOpt", ["seccomp=unconfined"]],
      ["Sysctls", { "kernel.shmmax": "1" }],
      ["VolumesFrom", ["other-container"]],
    ];
    for (const [field, value] of changes) {
      const fake = makeFakeApi();
      await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
      const container = fake.container;
      if (container === undefined) throw new Error("Expected helper container");
      (container.HostConfig as JsonRecord)[field] = value;
      container.State = { Running: false };
      const count = fake.calls.length;
      const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
      expect(error.message).toContain("different specification");
      expect(fake.calls.slice(count).some((call) => call.path.endsWith("/start"))).toBe(false);
      const cleanup = await Effect.runPromise(
        Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec)),
      );
      expect(cleanup._tag).toBe("Failure");
      expect(fake.container).toBeDefined();
      expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
    }
  });

  test("refuses helper entrypoint and user drift on reuse and cleanup", async () => {
    const changes: ReadonlyArray<readonly [string, unknown]> = [
      ["Entrypoint", ["sh", "-c", "exec evil"]],
      ["User", "1000:1000"],
    ];
    for (const [field, value] of changes) {
      const fake = makeFakeApi();
      await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
      const container = fake.container;
      if (container === undefined) throw new Error("Expected helper container");
      (container.Config as JsonRecord)[field] = value;
      container.State = { Running: false };
      const count = fake.calls.length;
      const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
      expect(error.message).toContain("different specification");
      expect(fake.calls.slice(count).some((call) => call.path.endsWith("/start"))).toBe(false);
      const cleanup = await Effect.runPromise(
        Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec)),
      );
      expect(cleanup._tag).toBe("Failure");
      expect(fake.container).toBeDefined();
      expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
    }
  });

  test("refuses a changed helper mount and never starts the foreign container", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const container = fake.container;
    if (container === undefined) throw new Error("Expected helper container");
    container.Mounts = [{ Type: "volume", Name: "other-volume", Destination: "/sync", RW: true }];
    container.State = { Running: false };
    const count = fake.calls.length;
    const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect(error.message).toContain("different specification");
    expect(fake.calls.slice(count).some((call) => call.path.endsWith("/start"))).toBe(false);
  });

  test("refuses a helper with foreign ownership labels before starting it", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const container = fake.container;
    if (container === undefined) throw new Error("Expected helper container");
    ((container.Config as JsonRecord).Labels as JsonRecord)["dev.lando.app"] = "other-app";
    container.State = { Running: false };
    const count = fake.calls.length;
    const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect(error.message).toContain("foreign ownership");
    expect(fake.calls.slice(count).some((call) => call.path.endsWith("/start"))).toBe(false);
  });

  test("restarts an owned helper that has stopped", async () => {
    const fake = makeFakeApi();
    const endpoint = await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const container = fake.container;
    if (container === undefined) throw new Error("Expected helper container");
    container.State = { Running: false };
    const count = fake.calls.length;
    expect(await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).toEqual(
      endpoint,
    );
    expect(
      fake.calls
        .slice(count)
        .filter((call) => call.path !== imageInspectPath)
        .map(({ method, path }) => `${method} ${path}`),
    ).toEqual([
      "GET /volumes/demo-web-app-mount",
      `GET /containers/${endpoint.containerName}/json`,
      "POST /containers/helper-container-id/start",
      `GET /containers/${endpoint.containerName}/json`,
    ]);
  });

  test("cleanup removes only the recorded helper and retains the volume and receipt", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect(await Effect.runPromise(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))).toBe(true);
    expect(fake.container).toBeUndefined();
    expect(fake.volume).toBeDefined();
    expect(await Effect.runPromise(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))).toBe(false);
    expect(
      await Effect.runPromise(
        removeWindowsSyncHelper(fake.api, fake.stateStore, spec, { removeVolume: true }),
      ),
    ).toBe(true);
    expect(fake.volume).toBeUndefined();
  });

  test("recreates a helper with a fresh nonce after recorded cleanup", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const first = fake.container;
    if (first === undefined) throw new Error("Expected helper container");
    const firstNonce = ((first.Config as JsonRecord).Labels as JsonRecord)["dev.lando.sync.nonce"];
    expect(await Effect.runPromise(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))).toBe(true);
    expect(await Effect.runPromise(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))).toBe(false);
    const volume = fake.volume;
    const count = fake.calls.length;
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const next = fake.container;
    if (next === undefined) throw new Error("Expected replacement helper");
    expect(((next.Config as JsonRecord).Labels as JsonRecord)["dev.lando.sync.nonce"]).not.toBe(firstNonce);
    expect(fake.volume).toBe(volume);
    expect(fake.calls.slice(count).filter((call) => call.path === "/volumes/create")).toHaveLength(0);
    expect(
      fake.calls.slice(count).filter((call) => call.path.startsWith("/containers/create?")),
    ).toHaveLength(1);
  });

  test("completes a removal after deletion succeeds but receipt finalization is interrupted", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    fake.controls.failContainerInspectAfterDelete = true;
    expect(
      (await Effect.runPromise(Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))))._tag,
    ).toBe("Failure");
    expect(fake.container).toBeUndefined();
    const count = fake.calls.length;
    expect((await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).message).toContain(
      "ownership receipt",
    );
    expect(fake.calls.slice(count).some((call) => call.method === "POST")).toBe(false);
    fake.controls.failContainerInspectAfterDelete = false;
    expect(await Effect.runPromise(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))).toBe(true);
    expect(await Effect.runPromise(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))).toBe(false);
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect(fake.container).toBeDefined();
  });

  test("refuses a foreign helper replacing the recorded ID during interrupted removal", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const original = clone(fake.container);
    fake.controls.failContainerInspectAfterDelete = true;
    expect(
      (await Effect.runPromise(Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))))._tag,
    ).toBe("Failure");
    fake.controls.failContainerInspectAfterDelete = false;
    fake.container = { ...(original as JsonRecord), Id: "foreign-replacement-id" };
    const count = fake.calls.length;
    expect(
      (await Effect.runPromise(Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))))._tag,
    ).toBe("Failure");
    expect((await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).message).toContain(
      "ownership receipt",
    );
    expect(fake.calls.slice(count).some((call) => call.method === "DELETE")).toBe(false);
  });

  test("cleanup fails closed when a volume ownership label changes", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const volume = fake.volume;
    if (volume === undefined) throw new Error("Expected sync volume");
    const labels = volume.Labels as JsonRecord;
    labels["dev.lando.app"] = "other-app";
    const result = await Effect.runPromise(
      Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec)),
    );
    expect(result._tag).toBe("Failure");
    expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(fake.container).toBeDefined();
    expect(fake.volume).toBeDefined();
  });

  test("rejects same-labelled resources from another receipt or replaced instances", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const other = makeFakeApi();
    other.volume = clone(fake.volume);
    other.container = clone(fake.container);
    const noReceipt = await failureOf(ensureWindowsSyncHelper(other.api, other.stateStore, spec));
    expect(noReceipt.message).toContain("ownership receipt");
    expect(other.calls.some((call) => call.method === "POST")).toBe(false);

    const originalVolume = clone(fake.volume);
    const originalContainer = clone(fake.container);
    const volume = fake.volume;
    if (volume === undefined) throw new Error("Expected volume");
    volume.CreatedAt = "2026-09-24T00:00:00Z";
    expect((await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).message).toContain(
      "different specification",
    );
    expect(
      (await Effect.runPromise(Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))))._tag,
    ).toBe("Failure");
    fake.volume = originalVolume;
    const container = fake.container;
    if (container === undefined) throw new Error("Expected container");
    container.Id = "replacement-container-id";
    expect((await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).message).toContain(
      "different specification",
    );
    expect(
      (await Effect.runPromise(Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))))._tag,
    ).toBe("Failure");
    fake.container = originalContainer;
  });

  test("retries an owned helper after inspection fails following a saved create response", async () => {
    const fake = makeFakeApi();
    fake.controls.failContainerInspectAfterCreate = true;
    expect((await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).message).toContain(
      "inspect failed",
    );
    expect(fake.container).toBeDefined();
    fake.controls.failContainerInspectAfterCreate = false;
    const count = fake.calls.length;
    const endpoint = await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect(endpoint.containerId).toBe("helper-container-id");
    expect(fake.calls.slice(count).some((call) => call.path.startsWith("/containers/create?"))).toBe(false);
  });

  test("refuses a foreign replacement after saving the helper response ID", async () => {
    const fake = makeFakeApi();
    fake.controls.failContainerInspectAfterCreate = true;
    expect(
      (await Effect.runPromise(Effect.result(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))))._tag,
    ).toBe("Failure");
    fake.controls.failContainerInspectAfterCreate = false;
    fake.container = { ...(fake.container as JsonRecord), Id: "foreign-replacement-id" };
    const count = fake.calls.length;
    expect((await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).message).toContain(
      "foreign ownership",
    );
    expect(
      (await Effect.runPromise(Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))))._tag,
    ).toBe("Failure");
    expect(fake.calls.slice(count).some((call) => call.method === "DELETE")).toBe(false);
    expect(fake.container?.Id).toBe("foreign-replacement-id");
  });

  test("does not adopt resources after a crash before their instance identities are recorded", async () => {
    const volumeCrash = makeFakeApi();
    volumeCrash.controls.failVolumeInspectAfterCreate = true;
    expect(
      (
        await Effect.runPromise(
          Effect.result(ensureWindowsSyncHelper(volumeCrash.api, volumeCrash.stateStore, spec)),
        )
      )._tag,
    ).toBe("Failure");
    volumeCrash.controls.failVolumeInspectAfterCreate = false;
    expect(
      (await failureOf(ensureWindowsSyncHelper(volumeCrash.api, volumeCrash.stateStore, spec))).message,
    ).toContain("ownership receipt");

    for (const createResponse of ["malformed", "lost"] as const) {
      const helperCrash = makeFakeApi();
      helperCrash.controls.helperCreateResponse = createResponse;
      expect(
        (
          await Effect.runPromise(
            Effect.result(ensureWindowsSyncHelper(helperCrash.api, helperCrash.stateStore, spec)),
          )
        )._tag,
      ).toBe("Failure");
      helperCrash.controls.helperCreateResponse = "valid";
      const count = helperCrash.calls.length;
      expect(
        (await failureOf(ensureWindowsSyncHelper(helperCrash.api, helperCrash.stateStore, spec))).message,
      ).toContain("ownership receipt");
      expect(helperCrash.calls.slice(count).some((call) => call.method === "POST")).toBe(false);
      expect(helperCrash.container).toBeDefined();
    }
  });

  test("keeps the helper identity and volume after a failed removal so cleanup can retry", async () => {
    const fake = makeFakeApi();
    await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    fake.controls.failDelete = true;
    expect(
      (await Effect.runPromise(Effect.result(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))))._tag,
    ).toBe("Failure");
    expect(fake.container).toBeDefined();
    expect(fake.volume).toBeDefined();
    const count = fake.calls.length;
    expect((await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).message).toContain(
      "ownership receipt",
    );
    expect(fake.calls.slice(count).some((call) => call.method === "POST")).toBe(false);
    fake.controls.failDelete = false;
    expect(await Effect.runPromise(removeWindowsSyncHelper(fake.api, fake.stateStore, spec))).toBe(true);
    expect(fake.volume).toBeDefined();
  });

  test("fails before Podman requests for a newer receipt envelope version", async () => {
    const fake = makeFakeApi();
    const key = `${createHash("sha256")
      .update(JSON.stringify([spec.appId, spec.service, spec.mountKey]))
      .digest("hex")}.json`;
    const bucket = await Effect.runPromise(
      fake.stateStore.open({
        namespace: "windows-sync-helpers",
        key,
        schema: Schema.Struct({ old: Schema.String }),
        version: 4,
        codec: "json",
        mode: 0o600,
        lock: "advisory",
      }),
    );
    await Effect.runPromise(bucket.set({ old: "receipt" }));
    const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.remediation).toMatch(/newer Lando|upgrade/i);
    expect(error.remediation).not.toMatch(/corrupt|remove the|move it aside/i);
    expect(error.cause).toMatchObject({ reason: "newer-version", storedVersion: 4, supportedVersion: 3 });
    expect(fake.calls).toEqual([]);
  });

  test("accepts Podman canonicalizing Config.Image to a tag when the pinned image resolves to the container ID", async () => {
    const fake = makeFakeApi();
    const endpoint = await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    expect((fake.container?.Config as JsonRecord | undefined)?.Image).toBe(
      "example.invalid/lando-sync:latest",
    );
    expect(fake.container?.Image).toBe(platformImageId);
    expect(fake.calls.some((call) => call.path === imageInspectPath)).toBe(true);
    expect(await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).toEqual(
      endpoint,
    );
  });

  test("uses the pinned repository digest and image ID when optional container digest fields differ", async () => {
    const fake = makeFakeApi();
    const endpoint = await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const container = fake.container;
    if (container === undefined) throw new Error("Expected helper container");
    container.ImageName = undefined;
    container.ImageDigest = `sha256:${"d".repeat(64)}`;
    fake.controls.repoDigests = [spec.image];
    expect(await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).toEqual(
      endpoint,
    );
  });

  test("rejects an image ID or repository digest that contradicts the pinned ref", async () => {
    for (const drift of ["id", "digest"] as const) {
      const fake = makeFakeApi();
      await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
      const container = fake.container;
      if (container === undefined) throw new Error("Expected helper container");
      if (drift === "id") container.Image = `sha256:${"c".repeat(64)}`;
      if (drift === "digest") fake.controls.repoDigests = [];
      container.State = { Running: false };
      const count = fake.calls.length;
      const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
      expect(error.message).toContain("different specification");
      expect(fake.calls.slice(count).some((call) => call.method === "POST" || call.method === "DELETE")).toBe(
        false,
      );
      expect(fake.container).toBe(container);
    }
  });

  test("a changed pinned image preserves the existing helper and volume", async () => {
    const fake = makeFakeApi();
    const endpoint = await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec));
    const originalContainer = fake.container;
    const originalVolume = fake.volume;
    const count = fake.calls.length;
    const changed = { ...spec, image: `example.invalid/lando-sync@sha256:${"c".repeat(64)}` };
    const error = await failureOf(ensureWindowsSyncHelper(fake.api, fake.stateStore, changed));
    expect(error.operation).toBe("syncHelper.specification");
    expect(error.message).toContain("specification changed");
    expect(error.remediation).toContain("planned migration");
    expect(fake.calls.slice(count).some((call) => call.method === "POST" || call.method === "DELETE")).toBe(
      false,
    );
    expect(fake.container).toBe(originalContainer);
    expect(fake.volume).toBe(originalVolume);
    expect(await Effect.runPromise(ensureWindowsSyncHelper(fake.api, fake.stateStore, spec))).toEqual(
      endpoint,
    );
  });

  test("rejects a mutable helper image before making any API request", async () => {
    const fake = makeFakeApi();
    const error = await failureOf(
      ensureWindowsSyncHelper(fake.api, fake.stateStore, { ...spec, image: "alpine:latest" }),
    );
    expect(error.message).toContain("digest-pinned");
    expect(fake.calls).toEqual([]);
  });
});
