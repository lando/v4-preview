import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  type ContainerHelperArtifact,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  type VolumeIdentity,
  type VolumeMountPlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import { StateStore, type StateStoreShape, physicalVolumeLockKey } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import * as StateStoreLayer from "@lando/state-store/service";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect, Fiber, Schema } from "effect";
import { CONTAINER_HELPER_TARGET } from "../src/container-helper.ts";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { DATA_HELPER_ROLE, ROLE_LABEL } from "../src/labels.ts";
import { prepareEphemeralServiceRun } from "../src/podman/bring-up.ts";
import { redactorFor } from "../src/redact.ts";
import { initializeFreshVolumeRoots } from "../src/volume-root-init.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { bringUp } from "./support/service-creation.ts";

const endpointNamespace = "test-engine";
const providerId = ProviderId.make("podman");
const ctx = { providerId: "podman", remediation: "Run `lando setup`.", env: {} } as const;

const helperTarget = { os: "linux" as const, arch: "x64" as const };
const helperArtifact: ContainerHelperArtifact = {
  target: helperTarget,
  digest: "a".repeat(64),
  path: AbsolutePath.make(
    "/opt/lando/helpers/linux-x64/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/lando-container-helper",
  ),
};

const resolveContainerHelper = () => Effect.succeed(helperArtifact);

interface CapturedCreate {
  readonly name: string;
  readonly body: Record<string, unknown>;
}

const CreatePayload = Schema.Struct({
  Image: Schema.String,
  User: Schema.String,
  Entrypoint: Schema.Array(Schema.String),
  Cmd: Schema.Array(Schema.String),
  Labels: Schema.Record(Schema.String, Schema.String),
  HostConfig: Schema.Struct({
    NetworkMode: Schema.String,
    UsernsMode: Schema.optionalKey(Schema.String),
    CapAdd: Schema.optionalKey(Schema.Array(Schema.String)),
    Binds: Schema.optionalKey(Schema.Array(Schema.String)),
    Mounts: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  }),
});

const TargetSpec = Schema.Struct({
  targets: Schema.Array(
    Schema.Union([
      Schema.Struct({
        path: Schema.String,
        user: Schema.String,
        mode: Schema.String,
        recursive: Schema.Boolean,
        mountParents: Schema.optionalKey(Schema.Array(Schema.String)),
        settleMarker: Schema.optionalKey(Schema.String),
      }),
      Schema.Struct({
        path: Schema.String,
        settleOnly: Schema.Literal(true),
        decisiveOnly: Schema.Boolean,
        settleMarker: Schema.optionalKey(Schema.String),
      }),
    ]),
  ),
});

const withLiveStateStore = async <A>(body: (store: StateStoreShape) => Promise<A>): Promise<A> => {
  const root = await mkdtemp(join(tmpdir(), "lando-vol-root-init-"));
  try {
    const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
    const scoped: StateStoreShape = {
      open: (spec) => live.open({ ...spec, root: { path: AbsolutePath.make(root) } }),
      withLock: (_key, effect) => effect,
    };
    return await body(scoped);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const identityFor = (
  store: string,
  ownerRoot = "/owner",
  origin: VolumeIdentity["origin"] = "created",
  generation = "gen-1",
): VolumeIdentity => ({
  coordinationKey: JSON.stringify([`endpoint:${endpointNamespace}`, store]),
  nativeName: store,
  generation,
  ownerRoot: AbsolutePath.make(ownerRoot),
  origin,
});

const makePlan = (stores: AppPlan["stores"], services: ReadonlyArray<ServicePlan>): AppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make("rootinit-app"),
    name: "rootinit-app",
    slug: "rootinit-app",
    root: AbsolutePath.make("/owner"),
    provider: providerId,
    identity: { appRoot: AbsolutePath.make("/owner"), ownerKey: appIdentityKey("owner", "/owner") },
    stores,
    services: Object.fromEntries(services.map((service) => [service.name, service])),
  });

const decodeTargets = (payload: { readonly Cmd: ReadonlyArray<string> } | undefined) =>
  Schema.decodeUnknownSync(TargetSpec)(JSON.parse(payload?.Cmd[0] ?? ""));

const makeHelperEngine = (
  options: {
    readonly dialect?: typeof libpodLifecycleDialect | typeof dockerLifecycleDialect;
    readonly exitCode?: number;
    readonly exitCodes?: ReadonlyArray<number>;
    readonly stderr?: string;
    readonly imageUsers?: Readonly<Record<string, string>>;
    readonly imageVolumes?: Readonly<Record<string, string>>;
    readonly volumes?: Readonly<Record<string, VolumeIdentity>>;
    readonly onCreate?: (name: string) => void;
    readonly running?: () => ReadonlyArray<string>;
    readonly runningStatus?: number;
    readonly createStatus?: number;
    readonly startStatus?: number;
  } = {},
) => {
  const dialect = options.dialect ?? libpodLifecycleDialect;
  const creates: CapturedCreate[] = [];
  const started: string[] = [];
  const waited: string[] = [];
  const removed: string[] = [];
  const requests: string[] = [];
  let failOnce = false;
  let waitIndex = 0;

  const api: EngineHttpApi = {
    request: (req: EngineHttpRequest) =>
      Effect.sync(() => {
        requests.push(`${req.method} ${req.path}`);
        if (req.method === "GET" && req.path.startsWith("/volumes/")) {
          const name = decodeURIComponent(req.path.slice("/volumes/".length));
          const vol = options.volumes?.[name];
          if (vol === undefined) return { status: 404, body: "{}" };
          return {
            status: 200,
            body: JSON.stringify({
              Name: vol.nativeName,
              Labels: {
                "dev.lando.volume-owner": vol.ownerRoot,
                "dev.lando.volume-instance": vol.generation,
                ...(vol.origin === "adopted" ? { "dev.lando.volume-origin": "adopted" } : {}),
              },
            }),
          };
        }
        if (options.running !== undefined && req.path.startsWith("/containers/json?")) {
          const body = options.running().map((service) => ({ Labels: { "dev.lando.service": service } }));
          return { status: options.runningStatus ?? 200, body: JSON.stringify(body) };
        }
        if (req.method === "GET" && req.path.startsWith("/images/") && req.path.endsWith("/json")) {
          const ref = decodeURIComponent(req.path.slice("/images/".length, -"/json".length));
          const user = options.imageUsers?.[ref] ?? "";
          const volume = options.imageVolumes?.[ref];
          return {
            status: 200,
            body: JSON.stringify({
              Id: `sha256:${ref}`,
              Config: { User: user, ...(volume === undefined ? {} : { Volumes: { [volume]: {} } }) },
            }),
          };
        }
        if (req.method === "POST" && req.path.startsWith("/containers/create?name=")) {
          const name = decodeURIComponent(req.path.slice("/containers/create?name=".length));
          creates.push({ name, body: req.body as Record<string, unknown> });
          options.onCreate?.(name);
          return { status: options.createStatus ?? 201, body: JSON.stringify({ Id: `id-${name}` }) };
        }
        if (req.method === "POST" && req.path.endsWith("/start")) {
          const match = req.path.match(/^\/containers\/([^/?]+)\/start$/u);
          if (match?.[1] !== undefined) started.push(decodeURIComponent(match[1]));
          return { status: options.startStatus ?? 204, body: "" };
        }
        if (
          req.method === "POST" &&
          req.path.endsWith("/wait") &&
          (dialect.engine === "libpod"
            ? req.path.startsWith("/libpod/")
            : req.path.startsWith("/containers/"))
        ) {
          const match = req.path.match(/\/containers\/([^/?]+)\/wait$/u);
          if (match?.[1] !== undefined) waited.push(decodeURIComponent(match[1]));
          const scripted = options.exitCodes?.[waitIndex];
          waitIndex += 1;
          const code = failOnce ? 1 : (scripted ?? options.exitCode ?? 0);
          failOnce = false;
          return {
            status: 200,
            body: dialect.engine === "libpod" ? String(code) : JSON.stringify({ StatusCode: code }),
          };
        }
        if (req.method === "GET" && req.path.includes("/logs?")) {
          return { status: 200, body: options.stderr ?? "permission denied" };
        }
        if (req.method === "DELETE" && req.path.startsWith("/containers/")) {
          const match = req.path.match(/^\/containers\/([^/?]+)/u);
          if (match?.[1] !== undefined) removed.push(decodeURIComponent(match[1]));
          return { status: 204, body: "" };
        }
        return { status: 404, body: "{}" };
      }),
  };

  return {
    api,
    creates,
    started,
    waited,
    removed,
    requests,
    setFailNext: () => {
      failOnce = true;
    },
  };
};

describe("initializeFreshVolumeRoots", () => {
  test("initializes each-writer caches without keep-id and user-owned volumes with keep-id in separate batches", async () => {
    await withLiveStateStore(async (stateStore) => {
      const cacheId = identityFor("lando-cache-node-packages", "/.lando/global-cache");
      const homeId = identityFor("volinit-app--home");
      const dataId = identityFor("volinit-app--data");

      for (const id of [cacheId, homeId, dataId]) {
        const handle = await Effect.runPromise(volumeInitialization(stateStore, id));
        await Effect.runPromise(handle.recordCreation);
      }

      const mounts: ReadonlyArray<VolumeMountPlan> = [
        {
          type: "volume",
          origin: "service",
          store: cacheId.nativeName,
          target: PortablePath.make("/var/lib/lando/node-cache"),
          readOnly: false,
          initialization: { owner: "each-writer" },
        },
        {
          type: "volume",
          origin: "derived",
          store: homeId.nativeName,
          target: PortablePath.make("/home/node"),
          readOnly: false,
          initialization: { owner: "user", user: "node", mode: 0o755 },
        },
        {
          type: "volume",
          origin: "derived",
          store: dataId.nativeName,
          target: PortablePath.make("/app/node_modules"),
          readOnly: false,
          initialization: {
            owner: "user",
            user: "1000:1000",
            mode: 0o770,
            mountParents: [PortablePath.make("/app/node_modules/pkg")],
          },
        },
      ];
      const web = makeServicePlanFixture({
        name: ServiceName.make("web"),
        type: "node:22",
        provider: providerId,
        artifact: { kind: "ref", ref: "docker.io/library/node:22" },
        projectUser: { name: "node", uid: 1000, gid: 1000 },
        mounts,
      });
      const plan = makePlan(
        [
          { name: cacheId.nativeName, scope: "global", kind: "cache", key: "node-packages" },
          { name: homeId.nativeName, scope: "service", kind: "data" },
          { name: dataId.nativeName, scope: "service", kind: "data" },
        ],
        [web],
      );
      const engine = makeHelperEngine({
        volumes: {
          [cacheId.nativeName]: cacheId,
          [homeId.nativeName]: homeId,
          [dataId.nativeName]: dataId,
        },
      });

      await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: libpodLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );

      // Two batches: each-writer runs without UsernsMode; home + data share the keep-id batch.
      expect(engine.creates).toHaveLength(2);
      expect(engine.started).toHaveLength(2);
      expect(engine.waited).toHaveLength(2);
      expect(engine.removed).toHaveLength(2);

      const payloads = engine.creates.map((entry) => Schema.decodeUnknownSync(CreatePayload)(entry.body));
      const eachWriter = payloads.find((p) => p.HostConfig.UsernsMode === undefined);
      const keepId = payloads.find((p) => p.HostConfig.UsernsMode === "keep-id:uid=1000,gid=1000");

      expect(eachWriter).toBeDefined();
      expect(eachWriter?.User).toBe("0:0");
      expect(eachWriter?.HostConfig.NetworkMode).toBe("none");
      expect(eachWriter?.Labels[ROLE_LABEL]).toBe(DATA_HELPER_ROLE);
      expect(eachWriter?.HostConfig.Mounts).toContainEqual({
        Type: "bind",
        Source: "/opt/lando/helpers/linux-x64",
        Target: CONTAINER_HELPER_TARGET,
        ReadOnly: true,
      });
      expect(eachWriter?.Entrypoint).toEqual([
        `${CONTAINER_HELPER_TARGET}/${"a".repeat(64)}/lando-container-helper`,
        "init-volume-roots",
      ]);
      expect(decodeTargets(eachWriter)).toEqual({
        targets: [
          {
            path: "/var/lib/lando/node-cache",
            user: "0:0",
            mode: "1777",
            recursive: false,
            settleMarker: expect.stringMatching(/^\.lando-volinit-[0-9a-f]{12}-[0-9a-f]{12}$/),
          },
        ],
      });

      expect(keepId).toBeDefined();
      expect(keepId?.User).toBe("0:0");
      expect(decodeTargets(keepId)).toEqual({
        targets: [
          {
            path: "/app/node_modules",
            user: "1000:1000",
            mode: "0770",
            recursive: true,
            mountParents: ["/app/node_modules/pkg"],
            settleMarker: expect.stringMatching(/^\.lando-volinit-[0-9a-f]{12}-[0-9a-f]{12}$/),
          },
          {
            path: "/home/node",
            user: "node",
            mode: "0755",
            recursive: true,
            settleMarker: expect.stringMatching(/^\.lando-volinit-[0-9a-f]{12}-[0-9a-f]{12}$/),
          },
        ],
      });

      // Every volume transitions to root: "initialized" while keeping state: "fresh" for db:seed.
      for (const id of [cacheId, homeId, dataId]) {
        const handle = await Effect.runPromise(volumeInitialization(stateStore, id));
        const record = await Effect.runPromise(handle.read);
        expect(record?.root).toBe("initialized");
        expect(record?.state._tag).toBe("fresh");
      }

      // A second call hits the local fast path with ZERO daemon HTTP requests.
      const before = engine.requests.length;
      await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: libpodLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );
      expect(engine.requests.length).toBe(before);
    });
  });

  test("resolves effective user from image USER when initialization omits user, and skips root services via skipRoot", async () => {
    await withLiveStateStore(async (stateStore) => {
      const nonRootShadow = identityFor("volinit-app--shadow--cache");
      const rootShadow = identityFor("volinit-app--shadow--root");
      for (const id of [nonRootShadow, rootShadow]) {
        const handle = await Effect.runPromise(volumeInitialization(stateStore, id));
        await Effect.runPromise(handle.recordCreation);
      }

      const nonRootService = makeServicePlanFixture({
        name: ServiceName.make("app"),
        type: "generic",
        provider: providerId,
        artifact: { kind: "ref", ref: "my/nonroot:1" },
        mounts: [
          {
            type: "volume",
            origin: "derived",
            store: nonRootShadow.nativeName,
            target: PortablePath.make("/var/cache"),
            readOnly: false,
            initialization: { owner: "user", mode: 0o755 },
          },
        ],
      });
      const rootService = makeServicePlanFixture({
        name: ServiceName.make("admin"),
        type: "generic",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.22" },
        mounts: [
          {
            type: "volume",
            origin: "derived",
            store: rootShadow.nativeName,
            target: PortablePath.make("/var/tmp-data"),
            readOnly: false,
            initialization: { owner: "user", mode: 0o755 },
          },
        ],
      });
      const plan = makePlan(
        [
          { name: nonRootShadow.nativeName, scope: "service", kind: "data" },
          { name: rootShadow.nativeName, scope: "service", kind: "data" },
        ],
        [nonRootService, rootService],
      );
      const engine = makeHelperEngine({
        dialect: dockerLifecycleDialect,
        imageUsers: { "my/nonroot:1": "1001:50", "alpine:3.22": "" },
        volumes: {
          [nonRootShadow.nativeName]: nonRootShadow,
          [rootShadow.nativeName]: rootShadow,
        },
      });

      await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: dockerLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );

      expect(engine.creates).toHaveLength(1);
      const payload = Schema.decodeUnknownSync(CreatePayload)(engine.creates[0]?.body);
      expect(decodeTargets(payload)).toEqual({
        targets: [
          {
            path: "/var/cache",
            user: "1001:50",
            mode: "0755",
            recursive: true,
          },
        ],
      });

      const rootRecord = await Effect.runPromise(
        Effect.flatMap(volumeInitialization(stateStore, rootShadow), (h) => h.read),
      );
      expect(rootRecord?.root).toBe("initialized");
    });
  });

  test("splits ancestor and descendant fresh volumes into separate shallow-to-deep batches", async () => {
    await withLiveStateStore(async (stateStore) => {
      const parentId = identityFor("volinit-app--parent");
      const childId = identityFor("volinit-app--child");
      for (const id of [parentId, childId]) {
        const handle = await Effect.runPromise(volumeInitialization(stateStore, id));
        await Effect.runPromise(handle.recordCreation);
      }

      const web = makeServicePlanFixture({
        name: ServiceName.make("web"),
        type: "generic",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.22" },
        user: "1001",
        mounts: [
          {
            type: "volume",
            origin: "derived",
            store: childId.nativeName,
            target: PortablePath.make("/var/data/nested"),
            readOnly: false,
            initialization: { owner: "user", mode: 0o755 },
          },
          {
            type: "volume",
            origin: "derived",
            store: parentId.nativeName,
            target: PortablePath.make("/var/data"),
            readOnly: false,
            initialization: { owner: "user", mode: 0o755 },
          },
        ],
      });
      const plan = makePlan(
        [
          { name: childId.nativeName, scope: "service", kind: "data" },
          { name: parentId.nativeName, scope: "service", kind: "data" },
        ],
        [web],
      );
      const engine = makeHelperEngine({
        volumes: { [parentId.nativeName]: parentId, [childId.nativeName]: childId },
      });

      await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: libpodLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );

      expect(engine.creates).toHaveLength(2);
      const batchTargets = engine.creates.map((entry) => {
        const payload = Schema.decodeUnknownSync(CreatePayload)(entry.body);
        return decodeTargets(payload).targets.map((t) => t.path);
      });
      expect(batchTargets).toEqual([["/var/data"], ["/var/data/nested"]]);
    });
  });

  test("marks receipt failed and cleans up helper on non-zero exit, then succeeds on retry", async () => {
    await withLiveStateStore(async (stateStore) => {
      const volId = identityFor("volinit-app--shadow");
      const handle = await Effect.runPromise(volumeInitialization(stateStore, volId));
      await Effect.runPromise(handle.recordCreation);

      const web = makeServicePlanFixture({
        name: ServiceName.make("web"),
        type: "generic",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.22" },
        user: "1001",
        mounts: [
          {
            type: "volume",
            origin: "derived",
            store: volId.nativeName,
            target: PortablePath.make("/var/cache"),
            readOnly: false,
            initialization: { owner: "user", mode: 0o755 },
          },
        ],
      });
      const plan = makePlan([{ name: volId.nativeName, scope: "service", kind: "data" }], [web]);
      const engine = makeHelperEngine({
        volumes: { [volId.nativeName]: volId },
        stderr: "init-volume-roots: cannot resolve user",
      });
      engine.setFailNext();

      const failure = await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: libpodLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore), Effect.flip),
      );

      expect(failure).toMatchObject({
        _tag: "ProviderInternalError",
        operation: "bringUp.volumeRootInit",
      });
      expect(failure.message).toContain("exit code 1");
      expect(failure.message).toContain("cannot resolve user");
      expect(engine.removed).toHaveLength(1);
      expect((await Effect.runPromise(handle.read))?.root).toBe("failed");

      // Retry succeeds and settles root to initialized.
      await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: libpodLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );
      expect(engine.creates).toHaveLength(2);
      expect(engine.removed).toHaveLength(2);
      const firstPayload = Schema.decodeUnknownSync(CreatePayload)(engine.creates[0]?.body);
      const retryPayload = Schema.decodeUnknownSync(CreatePayload)(engine.creates[1]?.body);
      const firstMarker = decodeTargets(firstPayload).targets[0]?.settleMarker;
      const retryMarker = decodeTargets(retryPayload).targets[0]?.settleMarker;
      expect(firstMarker).toMatch(/^\.lando-volinit-[0-9a-f]{12}-[0-9a-f]{12}$/);
      expect(retryMarker).toMatch(/^\.lando-volinit-[0-9a-f]{12}-[0-9a-f]{12}$/);
      expect(retryMarker).not.toBe(firstMarker);
      expect(retryMarker?.slice(0, 28)).toBe(firstMarker?.slice(0, 28));
      expect((await Effect.runPromise(handle.read))?.root).toBe("initialized");
    });
  });

  test("runs a second start pass on the same libpod helper container when pass 1 exits 10 to settle NeedsChown", async () => {
    await withLiveStateStore(async (stateStore) => {
      const volId = identityFor("rootinit-app--solr");
      const handle = await Effect.runPromise(volumeInitialization(stateStore, volId));
      await Effect.runPromise(handle.recordCreation);

      const solr = makeServicePlanFixture({
        name: ServiceName.make("search"),
        type: "solr:9",
        provider: providerId,
        artifact: { kind: "ref", ref: "solr:9" },
        user: "10001",
        mounts: [
          {
            type: "volume",
            origin: "service",
            store: volId.nativeName,
            target: PortablePath.make("/var/solr"),
            readOnly: false,
            initialization: { owner: "user", user: "10001", mode: 0o770 },
          },
        ],
      });
      const plan = makePlan([{ name: volId.nativeName, scope: "service", kind: "data" }], [solr]);
      const engine = makeHelperEngine({
        dialect: libpodLifecycleDialect,
        exitCodes: [10, 0],
        volumes: { [volId.nativeName]: volId },
      });

      await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: libpodLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );

      expect(engine.creates).toHaveLength(1);
      expect(engine.started).toHaveLength(2);
      expect(engine.started[0]).toBe(engine.started[1]);
      expect(engine.waited).toHaveLength(2);
      expect(engine.removed).toHaveLength(1);
      expect((await Effect.runPromise(handle.read))?.root).toBe("initialized");
    });
  });

  test("never runs helpers for adopted or untracked existing volumes", async () => {
    await withLiveStateStore(async (stateStore) => {
      const untracked = identityFor("volinit-app--existing");
      const web = makeServicePlanFixture({
        name: ServiceName.make("web"),
        type: "generic",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.22" },
        user: "1001",
        mounts: [
          {
            type: "volume",
            origin: "derived",
            store: untracked.nativeName,
            target: PortablePath.make("/var/cache"),
            readOnly: false,
            initialization: { owner: "user", mode: 0o755 },
          },
        ],
      });
      const plan = makePlan([{ name: untracked.nativeName, scope: "service", kind: "data" }], [web]);
      const engine = makeHelperEngine({ volumes: { [untracked.nativeName]: untracked } });

      await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: libpodLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );

      expect(engine.requests).toEqual([]);
      expect(engine.creates).toHaveLength(0);
    });
  });

  test("runs root initialization before consumer container creation in bringUp and prepareEphemeralServiceRun", async () => {
    await withLiveStateStore(async (stateStore) => {
      const storeName = "lando-cache-node-packages";
      const web = makeServicePlanFixture({
        name: ServiceName.make("web"),
        type: "node:22",
        provider: providerId,
        artifact: { kind: "ref", ref: "docker.io/library/node:22" },
        mounts: [
          {
            type: "volume",
            origin: "service",
            store: storeName,
            target: PortablePath.make("/var/lib/lando/node-cache"),
            readOnly: false,
            initialization: { owner: "each-writer" },
          },
        ],
      });
      const plan = makePlan(
        [{ name: storeName, scope: "global", kind: "cache", key: "node-packages" }],
        [web],
      );

      const order: string[] = [];
      let volumeGeneration: string | undefined;
      const createdContainers = new Map<string, boolean>();
      const api: EngineHttpApi = {
        request: (req: EngineHttpRequest) =>
          Effect.sync(() => {
            if (req.method === "POST" && req.path === "/volumes/create") {
              const body = req.body as { Name: string; Labels: Record<string, string> };
              if (volumeGeneration !== undefined) return { status: 409, body: "{}" };
              volumeGeneration = body.Labels["dev.lando.volume-instance"];
              order.push(`volume.create:${body.Name}`);
              return { status: 201, body: JSON.stringify({ Name: body.Name, Labels: body.Labels }) };
            }
            if (req.method === "GET" && req.path === `/volumes/${encodeURIComponent(storeName)}`) {
              if (volumeGeneration === undefined) return { status: 404, body: "{}" };
              return {
                status: 200,
                body: JSON.stringify({
                  Name: storeName,
                  Labels: {
                    "dev.lando.volume-owner": "/.lando/global-cache",
                    "dev.lando.volume-instance": volumeGeneration,
                  },
                }),
              };
            }
            if (req.method === "GET" && req.path.startsWith("/networks/")) {
              const network = decodeURIComponent(req.path.slice("/networks/".length));
              return { status: 200, body: JSON.stringify(ownedNetworkInspection(plan, network)) };
            }
            if (req.method === "GET" && req.path.startsWith("/containers/json")) {
              return { status: 200, body: "[]" };
            }
            if (req.method === "POST" && req.path.startsWith("/containers/create?name=")) {
              const name = decodeURIComponent(req.path.slice("/containers/create?name=".length));
              createdContainers.set(name, false);
              order.push(`container.create:${name.startsWith("lando-volinit-") ? "helper" : name}`);
              return { status: 201, body: JSON.stringify({ Id: `id-${name}` }) };
            }
            if (req.method === "POST" && req.path.endsWith("/start")) {
              const match = req.path.match(/^\/containers\/([^/?]+)\/start$/u);
              const name = decodeURIComponent(match?.[1] ?? "");
              createdContainers.set(name, true);
              order.push(`container.start:${name.startsWith("lando-volinit-") ? "helper" : name}`);
              return { status: 204, body: "" };
            }
            if (req.method === "POST" && req.path.endsWith("/wait")) {
              return { status: 200, body: "0" };
            }
            if (req.method === "GET" && req.path.endsWith("/json")) {
              if (req.path.startsWith("/images/")) {
                return { status: 200, body: JSON.stringify({ Id: "sha256:node", Config: { User: "" } }) };
              }
              const match = req.path.match(/^\/containers\/([^/?]+)\/json$/u);
              const ref = decodeURIComponent(match?.[1] ?? "");
              const found = [...createdContainers.entries()].find(
                ([name]) => name === ref || `id-${name}` === ref,
              );
              if (found !== undefined) {
                const [name, running] = found;
                return {
                  status: 200,
                  body: JSON.stringify({
                    Id: `id-${name}`,
                    Config: { Env: [], Labels: {} },
                    State: running
                      ? { Running: true, Status: "running" }
                      : { Running: false, Status: "created" },
                  }),
                };
              }
              return { status: 404, body: "{}" };
            }
            if (req.method === "PUT" && req.path.includes("/archive")) {
              return { status: 200, body: "" };
            }
            if (req.method === "DELETE" && req.path.startsWith("/containers/")) {
              const match = req.path.match(/^\/containers\/([^/?]+)/u);
              if (match?.[1] !== undefined) createdContainers.delete(decodeURIComponent(match[1]));
              return { status: 204, body: "" };
            }
            return { status: 200, body: "{}" };
          }),
      };

      const recordCreation = (fact: {
        readonly nativeName: string;
        readonly generation: string;
        readonly ownerRoot: AbsolutePath;
      }) =>
        volumeInitialization(stateStore, {
          coordinationKey: JSON.stringify([`endpoint:${endpointNamespace}`, fact.nativeName]),
          nativeName: fact.nativeName,
          generation: fact.generation,
          ownerRoot: fact.ownerRoot,
          origin: "created",
        }).pipe(
          Effect.flatMap((handle) => handle.recordCreation),
          Effect.asVoid,
          Effect.orDie,
        );

      // First exercise prepareEphemeralServiceRun (creates volume + runs helper before ephemeral container).
      await Effect.runPromise(
        prepareEphemeralServiceRun(
          plan,
          { service: web.name },
          { command: ["npm", "ci"] },
          {
            ctx,
            api,
            endpointNamespace,
            resolveContainerHelper,
            helperTarget,
            onVolumeCreated: recordCreation,
          },
        ).pipe(Effect.scoped, Effect.provideService(StateStore, stateStore)),
      );

      expect(order).toEqual([
        `volume.create:${storeName}`,
        "container.create:helper",
        "container.start:helper",
      ]);

      // Subsequent bringUp sees the cache already initialized and creates the service without another helper.
      order.length = 0;
      await Effect.runPromise(
        bringUp(plan, {
          ctx,
          api,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          onVolumeCreated: recordCreation,
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );
      expect(order).toEqual([
        "container.create:lando-rootinit-app--web",
        "container.start:lando-rootinit-app--web",
      ]);
    });
  });

  test("deprioritizes clonedBy companions behind their parent even when sorted alphabetically first", async () => {
    await withLiveStateStore(async (stateStore) => {
      const shadowId = identityFor("volinit-app--shadow--cache");
      const handle = await Effect.runPromise(volumeInitialization(stateStore, shadowId));
      await Effect.runPromise(handle.recordCreation);

      const companion = makeServicePlanFixture({
        name: ServiceName.make("aaa-companion"),
        type: "generic",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.21" },
        user: "root",
        provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "test.companion", from: "web" } },
        mounts: [
          {
            type: "volume",
            origin: "derived",
            store: shadowId.nativeName,
            target: PortablePath.make("/var/cache"),
            readOnly: false,
            initialization: { owner: "user", mode: 0o755 },
          },
        ],
      });
      const parent = makeServicePlanFixture({
        name: ServiceName.make("web"),
        type: "generic",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.21" },
        user: "1001",
        mounts: [
          {
            type: "volume",
            origin: "derived",
            store: shadowId.nativeName,
            target: PortablePath.make("/var/cache"),
            readOnly: false,
            initialization: { owner: "user", mode: 0o755 },
          },
        ],
      });
      const plan = makePlan(
        [{ name: shadowId.nativeName, scope: "service", kind: "data" }],
        [companion, parent],
      );
      const engine = makeHelperEngine({
        dialect: dockerLifecycleDialect,
        volumes: { [shadowId.nativeName]: shadowId },
      });

      await Effect.runPromise(
        initializeFreshVolumeRoots({
          plan,
          stores: plan.stores,
          api: engine.api,
          ctx,
          dialect: dockerLifecycleDialect,
          endpointNamespace,
          resolveContainerHelper,
          helperTarget,
          redactor: redactorFor(ctx),
        }).pipe(Effect.provideService(StateStore, stateStore)),
      );

      expect(engine.creates).toHaveLength(1);
      const payload = Schema.decodeUnknownSync(CreatePayload)(engine.creates[0]?.body);
      expect(decodeTargets(payload)).toEqual({
        targets: [{ path: "/var/cache", user: "1001", mode: "0755", recursive: true }],
      });
    });
  });

  test("preserves StateStoreError newer-version upgrade remediation when reading receipts", async () => {
    await withLiveStateStore(async (stateStore) => {
      const storeName = "volinit-app--future-receipt";
      const key = JSON.stringify([`endpoint:${endpointNamespace}`, storeName]);
      const futureBucket = await Effect.runPromise(
        stateStore.open({
          root: "userData",
          namespace: "volume-initialization",
          key: `${physicalVolumeLockKey(key)}.json`,
          schema: Schema.Unknown,
          version: 99,
          lock: "advisory",
          onCorrupt: "fail",
        }),
      );
      await Effect.runPromise(futureBucket.set({ future: true }));

      const web = makeServicePlanFixture({
        name: ServiceName.make("web"),
        type: "generic",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.21" },
      });
      const plan = makePlan([{ name: storeName, scope: "service", kind: "data" }], [web]);
      const engine = makeHelperEngine({ dialect: dockerLifecycleDialect });

      const failure = await Effect.runPromise(
        Effect.flip(
          initializeFreshVolumeRoots({
            plan,
            stores: plan.stores,
            api: engine.api,
            ctx,
            dialect: dockerLifecycleDialect,
            endpointNamespace,
            resolveContainerHelper,
            helperTarget,
            redactor: redactorFor(ctx),
          }).pipe(Effect.provideService(StateStore, stateStore)),
        ),
      );

      expect(failure._tag).toBe("ProviderInternalError");
      expect(failure.remediation).toContain("newer Lando");
    });
  });

  describe("volumes shared by services that claim no owner", () => {
    const storeName = "rootinit-app--shared";
    const sharing = (
      name: string,
      ref: string,
      target: string,
      extra: Partial<Parameters<typeof makeServicePlanFixture>[0]> = {},
      mount: Partial<Extract<VolumeMountPlan, { type: "volume" }>> = {},
    ): ServicePlan =>
      makeServicePlanFixture({
        name: ServiceName.make(name),
        type: "lando",
        provider: providerId,
        artifact: { kind: "ref", ref },
        mounts: [
          {
            type: "volume",
            origin: "authored",
            store: storeName,
            target: PortablePath.make(target),
            readOnly: false,
            ...mount,
          },
        ],
        ...extra,
      });
    const plain = (name: string) => sharing(name, "plain:1", "/data");

    const start = async (
      services: ReadonlyArray<ServicePlan>,
      engineOptions: Parameters<typeof makeHelperEngine>[0] = {},
    ) =>
      withLiveStateStore(async (stateStore) => {
        const identity = identityFor(storeName);
        const handle = await Effect.runPromise(volumeInitialization(stateStore, identity));
        await Effect.runPromise(handle.recordCreation);
        const plan = makePlan([{ name: storeName, scope: "app", kind: "data" }], services);
        const dialect = engineOptions.dialect ?? libpodLifecycleDialect;
        const engine = makeHelperEngine({ volumes: { [storeName]: identity }, ...engineOptions });
        const initialize = () =>
          Effect.runPromise(
            initializeFreshVolumeRoots({
              plan,
              stores: plan.stores,
              api: engine.api,
              ctx,
              dialect,
              endpointNamespace,
              resolveContainerHelper,
              helperTarget,
              redactor: redactorFor(ctx),
            }).pipe(Effect.provideService(StateStore, stateStore)),
          );
        await initialize();
        expect((await Effect.runPromise(handle.read))?.root).toBe("initialized");
        const afterFirst = engine.requests.length;
        await initialize();
        expect(engine.requests.length).toBe(afterFirst);
        const helpers = engine.creates.map((entry) => Schema.decodeUnknownSync(CreatePayload)(entry.body));
        return {
          engine,
          helpers,
          tried: helpers.map((helper) => ({
            image: helper.Image,
            user: helper.User,
            target: decodeTargets(helper).targets[0],
          })),
        };
      });

    const settleTarget = (path: string, decisiveOnly: boolean) => ({
      path,
      settleOnly: true as const,
      decisiveOnly,
      settleMarker: expect.stringMatching(/^\.lando-volinit-[0-9a-f]{12}-[0-9a-f]{12}$/),
    });

    for (const [owner, other] of [
      ["aaa", "bbb"],
      ["bbb", "aaa"],
    ] as const) {
      test(`the image that declares the VOLUME decides first when it is ${owner}`, async () => {
        const { engine, helpers, tried } = await start(
          [
            sharing(owner, "database:1", "/var/lib/db"),
            sharing(other, "worker:1", "/data", { user: "1000" }),
          ],
          { imageVolumes: { "database:1": "/var/lib/db" }, exitCodes: [10, 0] },
        );
        expect(tried).toEqual([
          { image: "database:1", user: "0:0", target: settleTarget("/var/lib/db", true) },
        ]);
        expect(helpers[0]?.HostConfig.Binds).toEqual([`${storeName}:/var/lib/db:nocopy`]);
        expect(engine.started).toHaveLength(2);
        expect(engine.removed).toHaveLength(1);
      });

      test(`a non-root image decides as its own user before a root one when it is ${owner}`, async () => {
        const { helpers, tried } = await start(
          [sharing(owner, "jenkins:1", "/var/jenkins_home"), plain(other)],
          { imageUsers: { "jenkins:1": "jenkins" }, exitCodes: [10, 0] },
        );
        expect(tried).toEqual([
          { image: "jenkins:1", user: "jenkins", target: settleTarget("/var/jenkins_home", true) },
        ]);
        expect(helpers[0]?.HostConfig.CapAdd).toEqual(["DAC_OVERRIDE", "FOWNER"]);
      });
    }

    test("passes the decision on when the first image leaves the root to root alone", async () => {
      const { engine, tried } = await start([plain("aaa"), sharing("bbb", "drops-user:1", "/home/app")], {
        exitCodes: [11, 10, 0],
      });
      expect(tried).toEqual([
        { image: "plain:1", user: "0:0", target: settleTarget("/data", true) },
        { image: "drops-user:1", user: "0:0", target: settleTarget("/home/app", false) },
      ]);
      expect(engine.removed).toHaveLength(2);
    });

    test("tries a dependency before its dependent", async () => {
      const dependent = sharing("aaa", "plain:1", "/data", {
        dependsOn: [{ service: ServiceName.make("bbb"), condition: "service_started", required: true }],
      });
      const { tried } = await start([dependent, sharing("bbb", "other:1", "/srv")], { exitCodes: [10, 0] });
      expect(tried.map((entry) => entry.image)).toEqual(["other:1"]);
    });

    test("counts a read-only sharer but never lets it decide", async () => {
      const reader = sharing("aaa", "reader:1", "/data", {}, { readOnly: true });
      const { tried } = await start([reader, sharing("bbb", "writer:1", "/srv")], { exitCodes: [10, 0] });
      expect(tried).toEqual([{ image: "writer:1", user: "0:0", target: settleTarget("/srv", false) }]);
    });

    test("settles a root service's derived claim the same way", async () => {
      const claimed = sharing(
        "aaa",
        "plain:1",
        "/var/cache",
        {},
        { initialization: { owner: "user", mode: 0o755 } },
      );
      const { tried } = await start([claimed, sharing("bbb", "worker:1", "/data", { user: "1000" })], {
        exitCodes: [10, 0],
      });
      expect(tried).toEqual([{ image: "worker:1", user: "1000", target: settleTarget("/data", true) }]);
    });

    test("runs no helper for a volume only one service mounts, or on Docker", async () => {
      expect((await start([plain("aaa")])).engine.creates).toEqual([]);
      const docker = await start([plain("aaa"), plain("bbb")], { dialect: dockerLifecycleDialect });
      expect(docker.engine.creates).toEqual([]);
    });

    const database = sharing("database", "database:1", "/var/lib/db");
    const planFor = (services: ReadonlyArray<ServicePlan>) =>
      makePlan([{ name: storeName, scope: "app", kind: "data" }], services);

    /** Drive several starts of one app against one volume; `exits` scripts the helpers of each start. */
    const withApp = (
      body: (app: {
        readonly start: (
          names: ReadonlyArray<string>,
          full: ReadonlyArray<ServicePlan>,
          exits?: ReadonlyArray<number>,
        ) => Promise<{
          readonly requests: ReadonlyArray<string>;
          readonly tried: ReadonlyArray<{ readonly image: string; readonly target: unknown }>;
          readonly failed: boolean;
        }>;
        readonly receipt: () => Promise<string | undefined>;
      }) => Promise<void>,
      engineOptions: Parameters<typeof makeHelperEngine>[0] = {},
      ensureImage: NonNullable<Parameters<typeof initializeFreshVolumeRoots>[0]["ensureImage"]> = () =>
        Effect.succeed(undefined),
    ) =>
      withLiveStateStore(async (stateStore) => {
        const identity = identityFor(storeName);
        const handle = await Effect.runPromise(volumeInitialization(stateStore, identity));
        await Effect.runPromise(handle.recordCreation);
        const exitCodes: number[] = [];
        const engine = makeHelperEngine({
          volumes: { [storeName]: identity },
          exitCodes,
          running: () => [],
          ...engineOptions,
        });
        await body({
          receipt: async () => {
            const record = await Effect.runPromise(handle.read);
            if (record?.root !== "initialized") return record?.root;
            return record.sharedRoot === "undecided" ? "deferred" : "settled";
          },
          start: async (names, full, exits = []) => {
            exitCodes.splice(engine.waited.length, exitCodes.length, ...exits);
            const requestsBefore = engine.requests.length;
            const createsBefore = engine.creates.length;
            const plan = planFor(full.filter((service) => names.includes(service.name)));
            const exit = await Effect.runPromiseExit(
              initializeFreshVolumeRoots({
                plan,
                fullPlan: planFor(full),
                ensureImage,
                stores: plan.stores,
                api: engine.api,
                ctx,
                dialect: libpodLifecycleDialect,
                endpointNamespace,
                resolveContainerHelper,
                helperTarget,
                redactor: redactorFor(ctx),
              }).pipe(Effect.provideService(StateStore, stateStore)),
            );
            return {
              requests: engine.requests.slice(requestsBefore),
              tried: engine.creates.slice(createsBefore).map((entry) => {
                const helper = Schema.decodeUnknownSync(CreatePayload)(entry.body);
                return { image: helper.Image, target: decodeTargets(helper).targets[0] };
              }),
              failed: exit._tag === "Failure",
            };
          },
        });
      });
    const claimant = sharing(
      "worker",
      "worker:1",
      "/data",
      {},
      { initialization: { owner: "user", user: "1000", mode: 0o755 } },
    );
    const lookup = `GET /volumes/${storeName}`;

    test("leaves the decision to the whole app when the database starts alone first", () =>
      withApp(
        async ({ start, receipt }) => {
          const full = [database, plain("other")];
          expect((await start(["database"], full)).requests).toEqual([lookup]);
          expect(await receipt()).toBe("deferred");
          expect((await start(["database"], full)).requests).toEqual([]);

          expect((await start(["database", "other"], full, [10, 0])).tried).toEqual([
            { image: "database:1", target: settleTarget("/var/lib/db", true) },
          ]);
          expect(await receipt()).toBe("settled");
          expect((await start(["database", "other"], full)).requests).toEqual([]);
        },
        { imageVolumes: { "database:1": "/var/lib/db" } },
      ));

    test("never re-owns what a lone service wrote when another service claims an owner", () =>
      withApp(async ({ start, receipt }) => {
        const full = [plain("root"), claimant];
        await start(["root"], full);
        expect((await start(["root", "worker"], full)).tried).toEqual([]);
        expect(await receipt()).toBe("settled");
      }));

    test("never re-owns what a lone service wrote when the Landofile gains a claim later", () =>
      withApp(async ({ start, receipt }) => {
        await start(["root"], [plain("root"), plain("worker")]);
        expect(await receipt()).toBe("deferred");
        // The claiming service alone, as an ephemeral run starts it, then the whole app.
        expect((await start(["worker"], [plain("root"), claimant])).tried).toEqual([]);
        expect((await start(["root", "worker"], [plain("root"), claimant])).tried).toEqual([]);
        expect(await receipt()).toBe("settled");
      }));

    test("lets the third sharer decide when two that leave the root to root start first", () =>
      withApp(async ({ start, receipt }) => {
        const full = [plain("aaa"), sharing("bbb", "tool:1", "/srv"), sharing("ccc", "drops:1", "/home/app")];
        const partial = await start(["aaa", "bbb"], full, [11, 11]);
        expect(partial.failed).toBe(false);
        expect(partial.tried).toEqual([
          { image: "plain:1", target: settleTarget("/data", true) },
          { image: "tool:1", target: settleTarget("/srv", true) },
        ]);
        expect(await receipt()).toBe("deferred");
        expect((await start(["aaa", "bbb"], full)).requests).toEqual([]);

        expect((await start(["aaa", "bbb", "ccc"], full, [11, 11, 10, 0])).tried.at(-1)).toEqual({
          image: "drops:1",
          target: settleTarget("/home/app", false),
        });
        expect(await receipt()).toBe("settled");
      }));

    test("settles a partial start only on a decisive root, even for its last candidate", () =>
      withApp(async ({ start, receipt }) => {
        const full = [plain("aaa"), sharing("bbb", "drops:1", "/home/app"), plain("ccc")];
        expect((await start(["aaa", "bbb"], full, [11, 10, 0])).tried).toEqual([
          { image: "plain:1", target: settleTarget("/data", true) },
          { image: "drops:1", target: settleTarget("/home/app", true) },
        ]);
        expect(await receipt()).toBe("settled");
        expect((await start(["aaa", "bbb", "ccc"], full)).requests).toEqual([]);
      }));

    test("mounts no helper while any sharer runs, or when the engine cannot tell", async () => {
      const full = [plain("aaa"), plain("bbb"), plain("job")];
      for (const engineOptions of [{ running: () => ["aaa"] }, { runningStatus: 500 }]) {
        await withApp(async ({ start, receipt }) => {
          await start(["aaa"], full);
          const next = await start(["aaa", "bbb", "job"], full);
          expect(next.failed).toBe(false);
          expect(next.tried).toEqual([]);
          expect(await receipt()).toBe("settled");
        }, engineOptions);
      }
    });

    test("starts without a settle when no candidate's target is a real directory", () =>
      withApp(
        async ({ start, receipt }) => {
          const full = [plain("aaa"), plain("bbb")];
          const first = await start(["aaa", "bbb"], full, [1, 1]);
          expect(first.failed).toBe(false);
          expect(first.tried).toHaveLength(2);
          expect(await receipt()).toBe("settled");
          expect((await start(["aaa", "bbb"], full)).requests).toEqual([]);
        },
        { stderr: "init-volume-roots: /data: target is not a real directory" },
      ));

    for (const [step, engineOptions] of [
      ["created", { createStatus: 500 }],
      ["started", { startStatus: 500 }],
    ] as const) {
      test(`starts without a settle when the helper cannot be ${step}`, () =>
        withApp(async ({ start, receipt }) => {
          const first = await start(["aaa", "bbb"], [plain("aaa"), plain("bbb")]);
          expect(first.failed).toBe(false);
          expect(first.tried).toHaveLength(2);
          expect(await receipt()).toBe("settled");
        }, engineOptions));
    }

    test("lets the next service decide after one fails before writing its marker", () =>
      withApp(async ({ start, receipt }) => {
        const full = [plain("aaa"), plain("bbb")];
        expect((await start(["aaa", "bbb"], full, [1, 10, 0])).tried).toHaveLength(2);
        expect(await receipt()).toBe("settled");
      }));

    for (const [when, exits] of [
      ["the second pass fails", [10, 1, 0]],
      ["the first pass is killed", [137, 10, 0]],
    ] as const) {
      test(`removes the marker and fails the start when ${when}`, () =>
        withApp(async ({ start, receipt }) => {
          const full = [plain("aaa"), plain("worker")];
          const first = await start(["aaa", "worker"], full, exits);
          expect(first.failed).toBe(true);
          expect(first.tried).toHaveLength(1);
          expect(first.requests.filter((request) => request.endsWith("/start"))).toHaveLength(3);
          expect(await receipt()).toBe("deferred");

          expect((await start(["aaa", "worker"], [plain("aaa"), claimant])).tried).toEqual([]);
          expect(await receipt()).toBe("settled");
        }));
    }

    test("falls back to an indecisive service when the last one fails before its marker", () =>
      withApp(async ({ start, receipt }) => {
        const full = [plain("aaa"), sharing("bbb", "tool:1", "/srv")];
        expect((await start(["aaa", "bbb"], full, [11, 1, 10, 0])).tried).toEqual([
          { image: "plain:1", target: settleTarget("/data", true) },
          { image: "tool:1", target: settleTarget("/srv", false) },
          { image: "plain:1", target: settleTarget("/data", false) },
        ]);
        expect(await receipt()).toBe("settled");
      }));

    test("drops a service whose image cannot be resolved", () =>
      withApp(
        async ({ start, receipt }) => {
          const full = [sharing("aaa", "missing:1", "/data"), plain("bbb")];
          const first = await start(["aaa", "bbb"], full, [10, 0]);
          expect(first.failed).toBe(false);
          expect(first.tried).toEqual([{ image: "plain:1", target: settleTarget("/data", false) }]);
          expect(await receipt()).toBe("settled");
        },
        {},
        ({ ref }) =>
          ref === "missing:1"
            ? Effect.fail(
                new ProviderUnavailableError({
                  providerId,
                  operation: "pullImage",
                  message: "no such image",
                  remediation: "Check the image name.",
                }),
              )
            : Effect.succeed(undefined),
      ));

    test("removes the marker when the start is interrupted between the two passes", () =>
      withLiveStateStore(async (stateStore) => {
        const identity = identityFor(storeName);
        const handle = await Effect.runPromise(volumeInitialization(stateStore, identity));
        await Effect.runPromise(handle.recordCreation);
        const plan = planFor([plain("aaa"), plain("bbb")]);
        const engine = makeHelperEngine({ volumes: { [storeName]: identity }, exitCodes: [10, 0] });
        const send = engine.api.request;
        if (send === undefined) throw new Error("fake engine has no request");
        const abort = new AbortController();
        const secondStart = Promise.withResolvers<void>();
        const api: EngineHttpApi = {
          request: (req) =>
            Effect.suspend(() => {
              const second = req.path.endsWith("/start") && engine.started.length === 1;
              if (!second || abort.signal.aborted) return send(req);
              secondStart.resolve();
              return Effect.never;
            }),
        };
        const fiber = Effect.runFork(
          initializeFreshVolumeRoots({
            plan,
            stores: plan.stores,
            api,
            ctx,
            dialect: libpodLifecycleDialect,
            endpointNamespace,
            resolveContainerHelper,
            helperTarget,
            redactor: redactorFor(ctx),
            signal: abort.signal,
          }).pipe(Effect.provideService(StateStore, stateStore)),
        );
        await secondStart.promise;
        abort.abort();
        await Effect.runPromise(Fiber.interrupt(fiber));
        expect(engine.started).toHaveLength(2);
        expect(engine.waited).toHaveLength(2);
        expect(engine.removed).toHaveLength(1);
        expect((await Effect.runPromise(handle.read))?.sharedRoot).toBe("undecided");
      }));

    test("decides a global cache at once, because other apps share it unseen", async () => {
      await withLiveStateStore(async (stateStore) => {
        const identity = identityFor(storeName);
        const handle = await Effect.runPromise(volumeInitialization(stateStore, identity));
        await Effect.runPromise(handle.recordCreation);
        const services = [plain("aaa"), plain("bbb")];
        const plan = makePlan([{ name: storeName, scope: "global", kind: "cache", key: "shared" }], services);
        const engine = makeHelperEngine({ volumes: { [storeName]: identity } });
        await Effect.runPromise(
          initializeFreshVolumeRoots({
            plan,
            services: services.slice(0, 1),
            stores: plan.stores,
            api: engine.api,
            ctx,
            dialect: libpodLifecycleDialect,
            endpointNamespace,
            resolveContainerHelper,
            helperTarget,
            redactor: redactorFor(ctx),
          }).pipe(Effect.provideService(StateStore, stateStore)),
        );
        expect(await Effect.runPromise(handle.read)).toEqual({
          identity,
          state: { _tag: "fresh" },
          root: "initialized",
        });
      });
    });

    test("bringUp judges sharing by the completion plan", async () => {
      const undecidedAfter = (completionPlan?: AppPlan) =>
        withLiveStateStore(async (stateStore) => {
          const identity = identityFor(storeName);
          const handle = await Effect.runPromise(volumeInitialization(stateStore, identity));
          await Effect.runPromise(handle.recordCreation);
          const selected = planFor([database]);
          const engine = makeHelperEngine({ volumes: { [storeName]: identity } });
          const send = engine.api.request;
          if (send === undefined) throw new Error("fake engine has no request");
          const api: EngineHttpApi = {
            request: (req) =>
              req.path.startsWith("/networks/")
                ? Effect.succeed({
                    status: 200,
                    body: JSON.stringify(
                      ownedNetworkInspection(
                        selected,
                        decodeURIComponent(req.path.slice("/networks/".length)),
                      ),
                    ),
                  })
                : req.path.startsWith("/containers/json")
                  ? Effect.succeed({ status: 200, body: "[]" })
                  : req.path === "/volumes/create"
                    ? Effect.succeed({ status: 409, body: "{}" })
                    : send(req),
          };
          await Effect.runPromiseExit(
            bringUp(selected, {
              ctx,
              api,
              endpointNamespace,
              resolveContainerHelper,
              helperTarget,
              ...(completionPlan === undefined ? {} : { completionPlan }),
            }).pipe(Effect.provideService(StateStore, stateStore)),
          );
          expect(engine.creates.map((create) => create.name)).toEqual(["lando-rootinit-app--database"]);
          return (await Effect.runPromise(handle.read))?.sharedRoot;
        });
      expect(await undecidedAfter()).toBeUndefined();
      expect(await undecidedAfter(planFor([database, plain("other")]))).toBe("undecided");
    });
  });
});
