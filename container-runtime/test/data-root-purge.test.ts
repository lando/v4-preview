import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  LANDO_DATA_ROOT_LABEL,
  LANDO_NETWORK_ROLE_LABEL,
  LANDO_SHARED_NETWORK_ROLE,
  ProviderId,
  appIdentityKey,
  landoSharedCrossAppNetworkName,
} from "@lando/sdk/schema";
import { assertDestroyCommandsPairProviders } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { makeAppliedPlanStore } from "../src/applied-state.ts";
import { type DataRootPurgeOptions, preflightDataRootPurge } from "../src/data-root-purge.ts";
import type { EngineApiClient, EngineHttpApi, EngineHttpResponse } from "../src/engine-api.ts";
import { dockerEngineIdentity, engineIdentityId } from "../src/engine-identity.ts";
import { volumeSelectorValue } from "../src/podman/volume-prune.ts";
import { preflightRecordedPurge } from "../src/purge-placement.ts";
import { makeResourceOwnershipStore } from "../src/resource-ownership.ts";
import { windowsMachineNetworkName } from "../src/windows-machine-network-name.ts";
import { plan } from "./fixtures/environment-values.ts";
import { purgeImages } from "./fixtures/purge-images.ts";

const dataRoot = "/installation/a";
const appRoot = "/project/web";
const pluginId = "@lando/provider-docker";
const options = { endpoint: "/fake/engine.sock", dataRoot, buildStore: "abcd1234", pluginId };
const ctx = { providerId: "docker", remediation: "Start the engine and retry.", env: {} };
const rootLabels = { [LANDO_DATA_ROOT_LABEL]: dataRoot };
const appLabels = {
  ...rootLabels,
  "dev.lando.app": "web",
  "dev.lando.app-root": appRoot,
  "dev.lando.provider": "podman",
  "dev.lando.owner": appIdentityKey("owner", appRoot),
};
const bridge = landoSharedCrossAppNetworkName(dataRoot);
const tags: readonly [string, string] = [
  "localhost/lando-build-abcd1234-web:latest",
  "lando-build-abcd1234-db:latest",
];

const fixture = ({
  attached = false,
  changed = false,
  foreign = false,
  used = false,
  reachable = true,
  legacy = false,
  reserved = false,
  reservedProvider = "podman",
  installationRoot = dataRoot,
  bridgeName = bridge,
} = {}) => {
  const containers = new Map<string, Readonly<Record<string, string>>>([
    ["owned", { ...appLabels, "dev.lando.service": "web" }],
    ["peer", { ...appLabels, "dev.lando.service": "web", [LANDO_DATA_ROOT_LABEL]: "/installation/b" }],
  ]);
  const networks = new Map<string, { Name: string; Labels: Readonly<Record<string, string>> }>([
    [
      "bridge",
      { Name: bridgeName, Labels: { ...rootLabels, [LANDO_NETWORK_ROLE_LABEL]: LANDO_SHARED_NETWORK_ROLE } },
    ],
    ["private", { Name: "web-private", Labels: appLabels }],
  ]);
  const volumes = new Map<string, Readonly<Record<string, string>>>([
    [
      "db",
      {
        ...appLabels,
        "dev.lando.volume-owner": appRoot,
        "dev.lando.volume-selector": volumeSelectorValue({
          providerId: "podman",
          appId: "web",
          ownerKey: appIdentityKey("owner", appRoot),
          volumeClass: "data",
        }),
        "dev.lando.scope": "app",
        "dev.lando.store": "db",
        "dev.lando.volume-instance": "original",
      },
    ],
  ]);
  if (reserved)
    volumes.set("lando-storage-identity-v1", {
      ...volumes.get("db"),
      [LANDO_DATA_ROOT_LABEL]: installationRoot,
      "dev.lando.provider": reservedProvider,
      "dev.lando.store": "lando-storage-identity-v1",
      "dev.lando.volume-selector": volumeSelectorValue({
        providerId: reservedProvider,
        appId: "web",
        ownerKey: appIdentityKey("owner", appRoot),
        volumeClass: "data",
      }),
    });
  if (legacy) {
    const { [LANDO_DATA_ROOT_LABEL]: _root, ...labels } = appLabels;
    const legacyLabels = { ...labels, "dev.lando.provider": "docker" };
    containers.set("adopted", { ...legacyLabels, "dev.lando.service": "web" });
    containers.set("replacement", { ...legacyLabels, "dev.lando.service": "web" });
    networks.set("adopted-net", { Name: "legacy-private", Labels: legacyLabels });
    const db = volumes.get("db");
    const { [LANDO_DATA_ROOT_LABEL]: _volumeRoot, ...volumeLabels } = db ?? {};
    volumes.set("legacy-db", {
      ...volumeLabels,
      "dev.lando.provider": "docker",
      "dev.lando.store": "legacy-db",
      "dev.lando.volume-selector": volumeSelectorValue({
        providerId: "docker",
        appId: "web",
        ownerKey: appIdentityKey("owner", appRoot),
        volumeClass: "data",
      }),
    });
    const legacyDb = volumes.get("legacy-db") ?? {};
    volumes.set("recreated-db", { ...legacyDb, "dev.lando.store": "recreated-db" });
  }
  const imageEngine = purgeImages([
    { id: "sha256:image", tags: foreign ? [...tags, "my-project:latest"] : tags, store: options.buildStore },
  ]);
  const actions: string[] = [];
  let volumeReads = 0;
  const json = (value: unknown, status = 200): EngineHttpResponse => ({
    status,
    body: JSON.stringify(value),
  });
  const missing = json(null, 404);
  const api: EngineHttpApi = {
    request: ({ method, path }) =>
      Effect.sync(() => {
        const url = new URL(path, "http://fixture.invalid");
        const [, kind, rawRef, verb] = url.pathname.split("/");
        const ref = decodeURIComponent(rawRef ?? "");
        if (kind === "_ping") return json(null, reachable ? 200 : 503);
        const filter: unknown = JSON.parse(url.searchParams.get("filters") ?? "{}");
        const values = (key: string): readonly string[] => {
          const selected: unknown =
            typeof filter === "object" && filter !== null ? Reflect.get(filter, key) : undefined;
          return Array.isArray(selected)
            ? selected.filter((value): value is string => typeof value === "string")
            : [];
        };
        const matches = (labels: Readonly<Record<string, string>>) =>
          values("label").every((label) =>
            Object.entries(labels).some(([key, value]) => label === key || label === `${key}=${value}`),
          );
        if (kind === "containers" && ref === "json") {
          if (values("ancestor").length) return json(used ? [{ Id: "peer" }] : []);
          if (values("network").length) return json(attached ? [{ Id: "peer" }] : []);
          return json([...containers].filter(([, labels]) => matches(labels)).map(([Id]) => ({ Id })));
        }
        if (kind === "networks" && !ref)
          return json([...networks].filter(([, value]) => matches(value.Labels)).map(([Id]) => ({ Id })));
        if (kind === "volumes" && !ref)
          return json({
            Volumes: [...volumes].filter(([, labels]) => matches(labels)).map(([Name]) => ({ Name })),
          });
        if (kind === "images") {
          if (method === "DELETE") actions.push(`${kind}:${ref}`);
          return imageEngine.request(method, ref, url.searchParams, values("label"));
        }
        if (method === "POST" && kind === "containers" && verb === "stop") {
          actions.push(`stop:${ref}`);
          return containers.has(ref) ? json(null, 204) : missing;
        }
        if (method === "DELETE") {
          actions.push(`${kind}:${ref}`);
          if (kind === "containers" && url.searchParams.get("force") === "true" && containers.delete(ref))
            return json(null, 204);
          if (kind === "networks" && networks.delete(ref)) return json(null, 204);
          if (kind === "volumes" && !url.searchParams.has("force") && volumes.delete(ref))
            return json(null, 204);
          return json(null, 500);
        }
        if (kind === "containers" && containers.has(ref))
          return json({
            Id: ref,
            Name: ref === "adopted" || ref === "replacement" ? "/legacy-web" : `/${ref}`,
            Config: { Labels: containers.get(ref) },
          });
        if (kind === "networks" && networks.has(ref))
          return json({
            Id: ref,
            ...networks.get(ref),
            Containers: ref === "bridge" && attached ? { peer: {} } : {},
          });
        if (kind === "volumes" && volumes.has(ref))
          return json({
            Name: ref,
            Labels: {
              ...volumes.get(ref),
              "dev.lando.volume-instance": changed && ++volumeReads >= 3 ? "replacement" : "original",
            },
          });
        return missing;
      }),
  };
  return { api, actions, containers };
};

const sweep = async (api: EngineHttpApi, opts: DataRootPurgeOptions = options) => {
  const prepared = await Effect.runPromise(preflightDataRootPurge(api, ctx, opts));
  if (prepared.kind !== "reachable") throw new Error(`Fixture unexpectedly skipped: ${prepared.reason}`);
  return Effect.runPromise(prepared.sweep());
};

test("deletes only this root's objects in dependency order, with owned images removed by tag", async () => {
  const { api, actions, containers } = fixture({ reserved: true });
  const result = await sweep(api);
  expect(result).toMatchObject({ outsideScope: 1, retained: [], failed: [] });
  expect(actions).toEqual([
    "stop:owned",
    "containers:owned",
    "networks:private",
    "networks:bridge",
    "volumes:db",
    ...tags.map((tag) => `images:${tag}`),
  ]);
  expect([...containers.keys()]).toEqual(["peer"]);
});

/** Runs a sweep over containers with their own `StopTimeout`, answering each stop as `stop` says. */
const sweepStops = (
  timeouts: Readonly<Record<string, number>>,
  stop: (ref: string) => Effect.Effect<EngineHttpResponse>,
  wait: "89 seconds" | "2 hours",
) => {
  const { api, actions, containers } = fixture();
  const inner = api.request;
  if (inner === undefined) throw new Error("Missing fixture request");
  const stops: string[] = [];
  for (const ref of Object.keys(timeouts)) containers.set(ref, containers.get("owned") ?? {});
  const engine: EngineHttpApi = {
    request: (input) => {
      const [, kind, ref = "", verb] = input.path.split("/");
      if (kind === "containers" && input.method === "POST") {
        stops.push(input.path);
        return stop(ref);
      }
      if (kind !== "containers" || verb !== "json" || timeouts[ref] === undefined) return inner(input);
      return inner(input).pipe(
        Effect.map((response) => {
          const body = JSON.parse(response.body);
          return response.status === 200
            ? {
                ...response,
                body: JSON.stringify({ ...body, Config: { ...body.Config, StopTimeout: timeouts[ref] } }),
              }
            : response;
        }),
      );
    },
  };
  return Effect.runPromise(
    Effect.gen(function* () {
      const prepared = yield* preflightDataRootPurge(engine, ctx, options);
      if (prepared.kind !== "reachable") throw new Error("Expected a reachable engine");
      const child = yield* Effect.forkChild(prepared.sweep());
      yield* TestClock.adjust(wait);
      const early = child.pollUnsafe();
      yield* TestClock.adjust("1 second");
      return { early, result: yield* Fiber.join(child), actions, stops, containers };
    }).pipe(Effect.provide(TestClock.layer())),
  );
};

test("keeps a container that outlasts its own stop deadline, reports it, and sweeps the rest", async () => {
  const swept = await sweepStops(
    { owned: 60, next: 0 },
    (ref) => (ref === "owned" ? Effect.never : Effect.succeed({ status: 204, body: "" })),
    "89 seconds",
  );

  expect(swept.early).toBeUndefined();
  expect(swept.stops).toEqual(["/containers/owned/stop", "/containers/next/stop"]);
  expect(swept.result.failed).toEqual([
    "container owned: The container did not stop within 90 seconds: its stop grace period plus 30 seconds for the runtime to answer. It was not removed.",
  ]);
  expect(swept.actions).not.toContain("containers:owned");
  expect(swept.containers.has("owned")).toBe(true);
  expect(swept.result.removed).toContain("container next");
  expect(swept.result.removed).toContain("volume db");
});

test.each([
  ["a grace longer than the flat request limit", 7200],
  ["an unlimited grace", -1],
])("waits out %s", async (_name, timeout) => {
  const swept = await sweepStops(
    { owned: timeout },
    () => Effect.sleep("7201 seconds").pipe(Effect.as({ status: 204, body: "" })),
    "2 hours",
  );

  expect(swept.early).toBeUndefined();
  expect(swept.result).toMatchObject({ failed: [], retained: [] });
  expect(swept.result.removed).toContain("container owned");
});

test.each([
  ["already gone", 404, false],
  ["already stopped", 304, true],
])("treats a container %s as no failure", async (_name, status, removed) => {
  const swept = await sweepStops({ owned: 10 }, () => Effect.succeed({ status, body: "" }), "89 seconds");

  expect(swept.result.failed).toEqual([]);
  expect(swept.actions.includes("containers:owned")).toBe(removed);
});

test("removes a shared bridge the Windows machine renamed, and retains one under a name nobody planned", async () => {
  const renamed = fixture({ bridgeName: windowsMachineNetworkName("2026-12-24T00:00:00Z", bridge) });
  expect(await sweep(renamed.api)).toMatchObject({ retained: [], failed: [] });
  // The shared bridge goes last, after every private network that could still use it.
  expect(renamed.actions.filter((action) => action.startsWith("networks:"))).toEqual([
    "networks:private",
    "networks:bridge",
  ]);

  const unplanned = fixture({ bridgeName: "vm-shared" });
  expect((await sweep(unplanned.api)).retained).toEqual(["network bridge: structural ownership unverified"]);
  expect(unplanned.actions).not.toContain("networks:bridge");
});

const withInventory = async (run: (opts: typeof options, pluginRoot: string) => Promise<void>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-purge-")));
  try {
    await run(
      { ...options, dataRoot: root },
      makeLandoPaths({ userDataRoot: root }).pluginStateDir(pluginId),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test.each(["Docker", "Podman compatibility", "native Podman"] as const)(
  "purge counts and removes the owned marker-named volume only on true Docker: %s",
  (engine) =>
    withInventory(async (opts, pluginRoot) => {
      const liveDocker = engine === "Docker";
      const { api, actions } = fixture({
        reserved: true,
        installationRoot: opts.dataRoot,
        reservedProvider: liveDocker ? "docker" : "podman",
      });
      const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
      const waived =
        engine === "Podman compatibility"
          ? dockerEngineIdentity({ ID: "previous-engine" }, opts.endpoint)
          : undefined;
      if (waived !== undefined) {
        const access = { enforce: async () => undefined, verify: async () => undefined };
        const state = makePluginStateStore(
          makeStateStore({ privateFileAccess: access }),
          AbsolutePath.make(pluginRoot),
          access,
        );
        const recorded = { ...plan, engineIdentity: waived };
        await Effect.runPromise(store.persistAppliedPlan(state, recorded));
      }
      const prepared = await Effect.runPromise(
        preflightRecordedPurge(
          ctx,
          { ...opts, ...(waived === undefined ? {} : { forgetEngines: [engineIdentityId(waived)] }) },
          { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
          {
            api: {
              ...api,
              info: Effect.succeed(
                engine === "Docker" ? { ID: "verified-docker" } : { BuildahVersion: "1.40.0" },
              ),
            },
            endpoint: opts.endpoint,
            dialect: engine === "native Podman" ? "podman" : "docker",
          },
        ),
      );
      if (prepared.kind !== "reachable") throw new Error("Expected reachable engine");
      const result = await Effect.runPromise(prepared.sweep());
      expect(prepared.counts.volume).toBe(liveDocker ? 1 : 0);
      expect(result).toMatchObject({
        removed: liveDocker ? ["volume lando-storage-identity-v1", ...tags.map((tag) => `image ${tag}`)] : [],
        failed: [],
      });
      expect(actions.includes("volumes:lando-storage-identity-v1")).toBe(liveDocker);
      if (waived !== undefined) expect(result.forgotten).toHaveLength(1);
    }),
);

const expectInventoryRefusal = async (dataRoot: string) => {
  const api: EngineHttpApi = {
    request: () => Effect.die("Purge must verify ownership before probing the engine"),
  };
  await expect(
    Effect.runPromise(preflightDataRootPurge(api, ctx, { ...options, dataRoot })),
  ).rejects.toMatchObject({
    _tag: "ProviderUnavailableError",
    operation: "resource-ownership",
  });
};

test("purge accepts the canonical root with missing inventory but refuses its alias", () =>
  withInventory(async ({ dataRoot }) => {
    const root = join(dataRoot, process.platform === "win32" ? "installation" : "literal\\..");
    const alias = join(dataRoot, "alias");
    await mkdir(root);
    await symlink(root, alias, "junction");
    await expectInventoryRefusal(alias);
    const { api } = fixture();
    const result = await Effect.runPromise(preflightDataRootPurge(api, ctx, { ...options, dataRoot: root }));
    expect(result.kind).toBe("reachable");
  }));

test("purge refuses a dangling link in place of a missing inventory", () =>
  withInventory(async ({ dataRoot }, pluginRoot) => {
    await mkdir(pluginRoot, { recursive: true });
    await symlink(join(dataRoot, "missing"), join(pluginRoot, "resource-ownership"), "junction");
    await expectInventoryRefusal(dataRoot);
  }));

test("purge refuses a data root whose parent traversal crosses a directory link", () =>
  withInventory(async ({ dataRoot }) => {
    const child = join(dataRoot, "physical", "child");
    await mkdir(child, { recursive: true });
    const alias = join(dataRoot, "alias");
    await symlink(child, alias, "junction");
    await expectInventoryRefusal(`${alias}/..`);
  }));

test("purge refuses an inventory linked outside the canonical data root", () =>
  withInventory(async ({ dataRoot }) => {
    const root = join(dataRoot, "installation");
    const pluginRoot = makeLandoPaths({ userDataRoot: root }).pluginStateDir(pluginId);
    await mkdir(pluginRoot, { recursive: true });
    await symlink(dataRoot, join(pluginRoot, "resource-ownership"), "junction");
    await expectInventoryRefusal(root);
  }));

test("purge needs the recorded daemon, including when a different socket aliases it", () =>
  withInventory(async (opts, pluginRoot) => {
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(pluginRoot),
      access,
    );
    const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
    const recorded = dockerEngineIdentity({ ID: "A" }, "unix:///recorded.sock");
    if (!recorded) throw new Error("Expected a Docker identity");
    const applied = { ...plan, engineIdentity: recorded };
    await Effect.runPromise(store.persistAppliedPlan(state, applied));
    const { api, actions } = fixture();
    let daemon = "B";
    const prepare = preflightRecordedPurge(
      ctx,
      opts,
      { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
      {
        api: { ...api, info: Effect.sync(() => ({ ID: daemon })) },
        endpoint: "tcp://proxy:2375",
        dialect: "docker",
      },
    );
    // Another daemon answering at the same address leaves the recorded engine unverifiable.
    const wrong = await Effect.runPromise(prepare);
    if (wrong.kind !== "reachable") throw new Error("Expected a reachable proxy");
    expect(wrong.unverifiedClaims?.map((claim) => claim.endpoint)).toEqual(["unix:///recorded.sock"]);
    const skipped = await Effect.runPromise(
      preflightRecordedPurge(
        ctx,
        opts,
        { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
        {
          kind: "skipped",
          endpoint: "Docker context",
          reason: "Unsupported transport",
        },
      ),
    );
    expect(skipped.unverifiedClaims?.map((claim) => claim.endpoint)).toEqual(["unix:///recorded.sock"]);
    expect(skipped.unverifiedClaims?.[0]?.proofFailure).toEqual({
      provider: "docker",
      probe: "connection",
      reason: "unavailable",
    });
    daemon = "A";
    const found = await Effect.runPromise(prepare);
    if (found.kind !== "reachable") throw new Error("Expected alias to reach the recorded daemon");
    daemon = "B";
    const blocked = await Effect.runPromise(found.sweep());
    expect(blocked.retained).toHaveLength(1);
    const refusal = blocked.retained[0] ?? "";
    expect(refusal).toContain("unix:///recorded.sock");
    // One sentence per engine, and a waiver command that can actually run.
    expect(refusal).toContain("Purge cannot verify 1 recorded docker engine:");
    expect(refusal).toContain("lando uninstall --purge --yes --forget-engine");
    expect(refusal).not.toContain("..");
    expect(refusal).not.toContain("  ");
    expect(actions).toEqual([]);
    expect((await Effect.runPromise(store.loadAppliedPlanStrict(state, plan.id)))?.engineIdentity).toEqual(
      recorded,
    );
    const replacement = await Effect.runPromise(
      preflightRecordedPurge(
        ctx,
        opts,
        { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
        {
          api: { ...api, info: Effect.succeed({ ID: "replacement" }) },
          endpoint: recorded.endpoint,
          dialect: "docker",
        },
      ),
    );
    if (replacement.kind !== "reachable") throw new Error("Expected reachable replacement");
    // A replacement at the recorded address is a different engine: its sweep retains, and offers
    // the waiver instead of treating the recorded engine's data as gone.
    expect(replacement.unverifiedClaims?.map((claim) => claim.id)).toEqual([
      recorded.fingerprint.slice(0, 12),
    ]);
    const replaced = await Effect.runPromise(replacement.sweep());
    expect(replaced.retained).toHaveLength(1);
    expect(replaced.retained[0]).toContain("--forget-engine");
    expect((await Effect.runPromise(store.loadAppliedPlanStrict(state, plan.id)))?.engineIdentity).toEqual(
      recorded,
    );
  }));

const withRecordedDockerClaim = (
  run: (fixture: {
    prepare: (api: EngineApiClient) => ReturnType<typeof preflightRecordedPurge>;
    expectPlanRetained: () => Promise<void>;
    endpoint: string;
  }) => Promise<void>,
) =>
  withInventory(async (opts, pluginRoot) => {
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(pluginRoot),
      access,
    );
    const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
    const endpoint = "unix:///recorded.sock";
    const recorded = dockerEngineIdentity({ ID: "recorded" }, endpoint);
    if (!recorded) throw new Error("Expected a Docker identity");
    const applied = { ...plan, engineIdentity: recorded };
    await Effect.runPromise(store.persistAppliedPlan(state, applied));
    await run({
      endpoint,
      prepare: (api) =>
        preflightRecordedPurge(
          ctx,
          opts,
          { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
          { api, endpoint, dialect: "docker" },
        ),
      expectPlanRetained: async () => {
        expect(
          (await Effect.runPromise(store.loadAppliedPlanStrict(state, plan.id)))?.engineIdentity,
        ).toEqual(recorded);
      },
    });
  });

const secretInfoError = "synthetic-private-auth-token";
const unavailableInfo = Effect.fail(
  new ProviderUnavailableError({
    providerId: "docker",
    operation: "info",
    message: secretInfoError,
    remediation: secretInfoError,
  }),
);

test.each([
  [
    "ping HTTP failure despite a matching identity",
    false,
    Effect.succeed({ ID: "recorded" }),
    "/_ping",
    "http-error",
  ],
  ["info request failure", true, unavailableInfo, "identity", "request-failed"],
  ["info without an identity", true, Effect.succeed({}), "identity", "unreadable"],
  [
    "different engine at the same endpoint",
    true,
    Effect.succeed({ ID: "replacement" }),
    "identity",
    "mismatch",
  ],
] as const)("purge refuses %s and reports the proof failure", (_name, reachable, info, probe, reason) =>
  withRecordedDockerClaim(async ({ prepare, expectPlanRetained, endpoint }) => {
    const { api, actions } = fixture({ reachable });
    const prepared = await Effect.runPromise(prepare({ ...api, info }));
    if (prepared?.sweep === undefined) throw new Error("Expected a guarded purge sweep");
    const proofFailure = { provider: "docker", probe, reason };
    expect(prepared.kind).toBe(reachable ? "reachable" : "skipped");
    expect(prepared.unverifiedClaims).toHaveLength(1);
    expect(prepared.unverifiedClaims?.[0]).toMatchObject({ endpoint, proofFailure });
    const result = await Effect.runPromise(prepared.sweep());
    expect(result).toMatchObject({ removed: [], failed: [], proofFailure });
    expect(result.retained).toHaveLength(1);
    expect(JSON.stringify({ claims: prepared.unverifiedClaims, result })).not.toContain(secretInfoError);
    expect(actions).toEqual([]);
    await expectPlanRetained();
  }),
);

test.each(["/_ping", "identity"] as const)(
  "reports the actual timed out %s probe without retrying",
  (probe) =>
    withRecordedDockerClaim(async ({ prepare, expectPlanRetained }) => {
      const { api, actions } = fixture();
      let attempts = 0;
      const prepared = await Effect.runPromise(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const wait = Effect.gen(function* () {
            attempts++;
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          });
          const worker = yield* Effect.forkChild(
            prepare({
              ...api,
              ...(probe === "/_ping" && { request: () => wait }),
              info: probe === "identity" ? wait : Effect.succeed({ ID: "recorded" }),
            }),
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust("2 seconds");
          return yield* Fiber.join(worker);
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect(attempts).toBe(1);
      expect(prepared.unverifiedClaims?.[0]?.proofFailure).toEqual({
        provider: "docker",
        probe,
        reason: "timeout",
      });
      expect(actions).toEqual([]);
      await expectPlanRetained();
    }),
);

test("purge requires fresh proof at sweep and can proceed in a fresh run after the proof is restored", () =>
  withRecordedDockerClaim(async ({ prepare, expectPlanRetained }) => {
    const { api, actions } = fixture();
    const requests: string[] = [];
    let infoReads = 0;
    let info: EngineApiClient["info"] = Effect.succeed({ ID: "recorded" });
    const client: EngineApiClient = {
      request: (request) => {
        requests.push(`${request.method} ${request.path}`);
        const send = api.request;
        if (send === undefined) return Effect.die("Fixture has no request handler");
        return send(request);
      },
      info: Effect.suspend(() => {
        infoReads++;
        return info;
      }),
    };

    const prepared = await Effect.runPromise(prepare(client));
    if (prepared?.kind !== "reachable") throw new Error("Expected successful purge preflight");
    expect(prepared.unverifiedClaims).toBeUndefined();
    const preflightInfoReads = infoReads;
    requests.length = 0;
    info = unavailableInfo;
    const blocked = await Effect.runPromise(prepared.sweep());
    expect(blocked).toMatchObject({
      removed: [],
      proofFailure: { provider: "docker", probe: "identity", reason: "request-failed" },
    });
    expect(blocked.retained).toHaveLength(1);
    expect(blocked.retained[0]).toContain("could not read its engine identity");
    expect(infoReads).toBe(preflightInfoReads + 1);
    expect(requests.every((request) => request === "GET /_ping")).toBe(true);
    expect(actions).toEqual([]);
    await expectPlanRetained();

    info = Effect.succeed({ ID: "recorded" });
    const fresh = await Effect.runPromise(prepare(client));
    if (fresh?.kind !== "reachable") throw new Error("Expected a fresh successful preflight");
    expect(fresh.unverifiedClaims).toBeUndefined();
    const result = await Effect.runPromise(fresh.sweep());
    expect(result).toMatchObject({ retained: [], failed: [] });
    expect(result.removed).toEqual(tags.map((tag) => `image ${tag}`));
  }));

test("purges exactly receipted legacy objects and leaves replacements and peer-labeled objects alone", () =>
  withInventory(async (opts, pluginRoot) => {
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(pluginRoot),
      access,
    );
    const { api, containers, actions } = fixture({ legacy: true });
    const observed = { ID: "adopter" };
    const identity = dockerEngineIdentity(observed, opts.endpoint);
    if (identity === undefined) throw new Error("Expected adopter identity");
    const owner = {
      appId: AppId.make("web"),
      appRoot: AbsolutePath.make(appRoot),
      providerId: ProviderId.make(ctx.providerId),
      dataRoot: AbsolutePath.make(opts.dataRoot),
    };
    await Effect.runPromise(
      makeResourceOwnershipStore(ctx.providerId, state, identity).recordAdoption(
        owner.appRoot,
        {
          dataRoot: owner.dataRoot,
          previousAppId: owner.appId,
          receipts: [
            { ...owner, kind: "container", nativeName: "legacy-web", nativeId: "adopted" },
            { ...owner, kind: "container", nativeName: "peer", nativeId: "peer" },
            { ...owner, kind: "network", nativeName: "legacy-private", nativeId: "adopted-net" },
            { ...owner, kind: "volume", nativeName: "legacy-db", volumeInstance: "original" },
            { ...owner, kind: "volume", nativeName: "recreated-db", volumeInstance: "retired" },
            { ...owner, kind: "volume", nativeName: "db", volumeInstance: "original" },
          ],
        },
        [],
      ),
    );

    const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
    const prepare = preflightRecordedPurge(
      ctx,
      opts,
      { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
      { api: { ...api, info: Effect.succeed(observed) }, endpoint: opts.endpoint, dialect: "docker" },
    );
    const first = await Effect.runPromise(prepare);
    const second = await Effect.runPromise(prepare);
    if (first.kind !== "reachable" || second.kind !== "reachable")
      throw new Error("Expected both preflights to succeed");
    expect(first.counts).toEqual({ container: 1, volume: 1, network: 1, image: 1 });
    expect(await Effect.runPromise(first.sweep())).toMatchObject({ retained: [], failed: [] });
    expect(await Effect.runPromise(second.sweep())).toMatchObject({ removed: [], retained: [], failed: [] });
    expect(actions).toEqual([
      "stop:adopted",
      "containers:adopted",
      "networks:adopted-net",
      "volumes:legacy-db",
      ...tags.map((tag) => `images:${tag}`),
    ]);
    expect([...containers.keys()]).toEqual(["owned", "peer", "replacement"]);
  }));

test.each(["corrupt record", "unreadable directory"])(
  "blocks purge on %s without modifying inventory",
  (problem) =>
    withInventory(async (opts, pluginRoot) => {
      const dir = join(pluginRoot, "resource-ownership");
      const file = problem === "corrupt record" ? join(dir, `${appIdentityKey("owner", appRoot)}.json`) : dir;
      await mkdir(problem === "corrupt record" ? dir : pluginRoot, { recursive: true });
      await Bun.write(file, "not an inventory");
      const { api, actions } = fixture();
      await expect(sweep(api, opts)).rejects.toMatchObject({
        _tag: "ProviderUnavailableError",
        remediation: expect.stringContaining("Repair the provider plugin state"),
      });
      expect(await Bun.file(file).text()).toBe("not an inventory");
      expect(actions).toEqual([]);
    }),
);

test.each([
  [{ attached: true }, "network bridge:", "networks:bridge"],
  [{ changed: true }, "volume generation or ownership changed", "volumes:db"],
  [{ foreign: true }, "foreign tags", `images:${tags[0]}`],
  [{ used: true }, "in use", `images:${tags[0]}`],
] as const)("retains an unsafe deletion: %j", async (scenario, reason, forbidden) => {
  const { api, actions } = fixture(scenario);
  const result = await sweep(api);
  expect(result.failed).toEqual([]);
  expect(result.retained).toHaveLength(1);
  expect(result.retained[0]).toContain(reason);
  expect(actions).not.toContain(forbidden);
});

test("reports an unreachable endpoint without listing or removing anything", async () => {
  const { api, actions } = fixture({ reachable: false });
  const result = await Effect.runPromise(preflightDataRootPurge(api, ctx, options));
  expect(result).toEqual({
    kind: "skipped",
    endpoint: options.endpoint,
    reason: "HTTP 503",
    proofFailure: { provider: ctx.providerId, probe: "/_ping", reason: "http-error" },
  });
  expect(actions).toEqual([]);
});

test.each([503, 200])(
  "a waiver does not hide connected-store drift or forget records when the marker read returns %d at sweep",
  (status) =>
    withInventory(async (opts, pluginRoot) => {
      const access = { enforce: async () => undefined, verify: async () => undefined };
      const state = makePluginStateStore(
        makeStateStore({ privateFileAccess: access }),
        AbsolutePath.make(pluginRoot),
        access,
      );
      const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
      const old = dockerEngineIdentity({ ID: "old-storage" }, opts.endpoint);
      if (old === undefined) throw new Error("Expected an old engine identity");
      const recorded = { ...plan, engineIdentity: old };
      await Effect.runPromise(store.persistAppliedPlan(state, recorded));
      const { api, actions } = fixture();
      const request = api.request;
      if (request === undefined) throw new Error("Expected a fixture transport");
      let sweeping = false;
      const input = { ...opts, forgetEngines: [old.fingerprint.slice(0, 12)] };
      const prepared = await Effect.runPromise(
        preflightRecordedPurge(
          ctx,
          input,
          { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
          {
            api: {
              info: Effect.die("Native Podman proof does not use /info"),
              request: (input) =>
                input.path === "/volumes/lando-storage-identity-v1"
                  ? Effect.sync(() => ({
                      status: sweeping ? status : 200,
                      body:
                        sweeping && status === 503
                          ? secretInfoError
                          : JSON.stringify({
                              Name: "lando-storage-identity-v1",
                              Driver: "local",
                              Options: null,
                              Labels: {
                                "dev.lando.storage-identity-version": "1",
                                "dev.lando.storage-identity": sweeping
                                  ? "abcdef12-1234-4234-8234-123456789abc"
                                  : "12345678-1234-4234-8234-123456789abc",
                              },
                            }),
                    }))
                  : request(input),
            },
            endpoint: opts.endpoint,
            dialect: "podman",
          },
        ),
      );
      if (prepared.kind !== "reachable") throw new Error("Expected reachable engine");
      expect(prepared.counts.image).toBe(1);
      expect(prepared.unverifiedClaims?.[0]?.proofFailure).toEqual({
        provider: "docker",
        probe: "identity",
        reason: "mismatch",
      });
      sweeping = true;
      const result = await Effect.runPromise(prepared.sweep());
      expect(result).toMatchObject({
        retained: [expect.stringContaining(opts.endpoint)],
        removed: [],
        proofFailure: {
          provider: "docker",
          probe: "identity",
          reason: status === 503 ? "http-error" : "mismatch",
        },
      });
      expect(JSON.stringify(result)).not.toContain(secretInfoError);
      expect(actions).toEqual([]);
      expect((await Effect.runPromise(store.loadAppliedPlanStrict(state, plan.id)))?.engineIdentity).toEqual(
        old,
      );
    }),
);

test.each([
  "missing throughout",
  "missing at preflight",
  "missing at sweep",
  "replaced at sweep",
  "unchanged at sweep",
])("a Podman compatibility endpoint can purge only with continuous marker proof (%s)", async (scenario) => {
  const { api, actions } = fixture();
  let uuid =
    scenario.startsWith("missing") && scenario !== "missing at sweep"
      ? undefined
      : "12345678-1234-4234-8234-123456789abc";
  const prepare = await Effect.runPromise(
    preflightRecordedPurge(
      ctx,
      options,
      { list: () => Effect.succeed({ plans: [], unreadable: [] }), remove: () => Effect.void },
      {
        api: {
          info: Effect.succeed({ BuildahVersion: "1.0", Name: "podman", DockerRootDir: "/storage" }),
          request: (request) =>
            request.path === "/volumes/lando-storage-identity-v1"
              ? Effect.sync(() => ({
                  status: uuid === undefined ? 404 : 200,
                  body: JSON.stringify({
                    Name: "lando-storage-identity-v1",
                    Driver: "local",
                    Options: null,
                    Labels: {
                      "dev.lando.storage-identity-version": "1",
                      "dev.lando.storage-identity": uuid,
                    },
                  }),
                }))
              : (api.request?.(request) ?? Effect.die("missing fixture transport")),
        },
        endpoint: options.endpoint,
        dialect: "docker",
      },
    ),
  );
  if (prepare.kind !== "reachable") throw new Error("Expected reachable engine");
  if (scenario !== "unchanged at sweep" && scenario !== "missing throughout")
    uuid = scenario === "missing at sweep" ? undefined : "abcdef12-1234-4234-8234-123456789abc";
  const result = await Effect.runPromise(prepare.sweep());
  if (scenario === "unchanged at sweep") {
    expect(result.retained).toEqual([]);
    expect(result.removed).toContain("volume db");
  } else {
    expect(prepare.counts.volume).toBe(1);
    expect(result.removed).toEqual([]);
    expect(result.retained).toHaveLength(1);
    expect(result.proofFailure).toEqual({
      provider: "docker",
      probe: "identity",
      reason:
        scenario === "replaced at sweep" || scenario === "missing at preflight" ? "mismatch" : "unreadable",
    });
    expect(actions).toEqual([]);
  }
});

test.each(
  (["native Podman", "Docker-compatible Podman", "Docker"] as const).flatMap((engine) =>
    (
      [
        "during inspection",
        "after stop",
        "between image deletions",
        "to unreadable during inspection",
      ] as const
    ).map((replacement) => [engine, replacement] as const),
  ),
)("%s purge stops writing when storage changes %s", async (engine, replacement) => {
  const { api, actions } = fixture();
  const request = api.request;
  if (request === undefined) throw new Error("Missing fixture transport");
  let sweeping = false;
  let replaced = false;
  const unreadable = replacement === "to unreadable during inspection";
  const prepared = await Effect.runPromise(
    preflightRecordedPurge(
      ctx,
      options,
      { list: () => Effect.succeed({ plans: [], unreadable: [] }), remove: () => Effect.void },
      {
        api: {
          info: Effect.sync(() => {
            if (engine !== "Docker") return { BuildahVersion: "1.0" };
            return { ID: replaced ? (unreadable ? "" : "replacement") : "original" };
          }),
          request: (input) =>
            Effect.gen(function* () {
              if (input.path === "/volumes/lando-storage-identity-v1") {
                if (engine === "Docker" || (replaced && unreadable)) return { status: 404, body: "" };
                return {
                  status: 200,
                  body: JSON.stringify({
                    Name: "lando-storage-identity-v1",
                    Driver: "local",
                    Options: null,
                    Labels: {
                      "dev.lando.storage-identity-version": "1",
                      "dev.lando.storage-identity": replaced
                        ? "abcdef12-1234-4234-8234-123456789abc"
                        : "12345678-1234-4234-8234-123456789abc",
                    },
                  }),
                };
              }
              const response = yield* request(input);
              if (
                sweeping &&
                (((replacement === "during inspection" || unreadable) &&
                  input.path === "/containers/owned/json") ||
                  (replacement === "after stop" && input.path === "/containers/owned/stop") ||
                  (replacement === "between image deletions" &&
                    input.method === "DELETE" &&
                    input.path.startsWith(`/images/${encodeURIComponent(tags[0])}?`)))
              )
                replaced = true;
              return response;
            }),
        },
        endpoint: options.endpoint,
        dialect: engine === "native Podman" ? "podman" : "docker",
      },
    ),
  );
  if (prepared.kind !== "reachable") throw new Error("Expected reachable engine");
  sweeping = true;
  const result = await Effect.runPromise(prepared.sweep());

  expect(replaced).toBe(true);
  expect(actions).toEqual(
    replacement === "during inspection" || unreadable
      ? []
      : replacement === "after stop"
        ? ["stop:owned"]
        : [
            "stop:owned",
            "containers:owned",
            "networks:private",
            "networks:bridge",
            "volumes:db",
            `images:${tags[0]}`,
          ],
  );
  expect(result.failed).not.toEqual([]);
  expect(result.proofFailure).toEqual({
    provider: "docker",
    probe: "identity",
    reason: unreadable ? "unreadable" : "mismatch",
  });
  if (engine === "Docker" && unreadable) {
    const approved = dockerEngineIdentity({ ID: "original" }, options.endpoint);
    if (approved === undefined) throw new Error("Expected a Docker identity for the fixture");
    expect(result.failed[0]).toContain(engineIdentityId(approved));
    expect(result.failed[0]).toContain(approved.endpoint);
  }
});

test.each([
  { dialect: "podman", appears: undefined, reason: undefined },
  { dialect: "podman", appears: "new-data", reason: "unreadable" },
  { dialect: "docker", appears: "lando-storage-identity-v1", reason: "request-failed" },
] as const)(
  "$dialect with unverifiable identity only retires if still empty at execution (volume appears: $appears)",
  async ({ dialect, appears, reason }) => {
    let present: string | undefined;
    const actions: string[] = [];
    const prepared = await Effect.runPromise(
      preflightRecordedPurge(
        ctx,
        options,
        { list: () => Effect.succeed({ plans: [], unreadable: [] }), remove: () => Effect.void },
        {
          api: {
            info:
              dialect === "podman"
                ? Effect.die("Native Podman proof does not use /info")
                : Effect.fail(
                    new ProviderUnavailableError({
                      ...ctx,
                      operation: "info",
                      message: "Engine info unavailable.",
                    }),
                  ),
            request: ({ method, path }) =>
              Effect.sync(() => {
                if (method !== "GET") actions.push(`${method} ${path}`);
                if (path === "/volumes/lando-storage-identity-v1") return { status: 404, body: "" };
                if (path.startsWith("/volumes?")) {
                  expect(path).toBe(
                    `/volumes?filters=${encodeURIComponent(JSON.stringify({ label: [`${LANDO_DATA_ROOT_LABEL}=${options.dataRoot}`] }))}`,
                  );
                  return {
                    status: 200,
                    body: JSON.stringify({
                      Volumes: present === undefined ? null : [{ Name: present, Labels: rootLabels }],
                    }),
                  };
                }
                return { status: 200, body: "[]" };
              }),
          },
          endpoint: options.endpoint,
          dialect,
        },
      ),
    );
    if (prepared.kind !== "reachable") throw new Error("Expected reachable engine");
    present = appears;
    const result = await Effect.runPromise(prepared.sweep());
    expect(result.retained).toHaveLength(appears === undefined ? 0 : 1);
    expect(result.removed).toEqual([]);
    expect(result.proofFailure).toEqual(
      reason === undefined ? undefined : { provider: "docker", probe: "identity", reason },
    );
    expect(actions).toEqual([]);
  },
);

test("claim IDs lengthen colliding marker digests without their shared version prefix or duplicate suffixes", () =>
  withInventory(async (opts, pluginRoot) => {
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(pluginRoot),
      access,
    );
    const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
    const sharedSuffix = "f".repeat(64);
    const fingerprints = [
      { key: "1", value: `podman-storage-v1:abcdef012345${"1".repeat(52)}` },
      { key: "2", value: `podman-storage-v1:abcdef012345${"2".repeat(52)}` },
      { key: "3", value: `podman-storage-v1:${sharedSuffix}` },
      { key: "4", value: `podman-storage-v2:${sharedSuffix}` },
    ];
    for (const { key, value } of fingerprints) {
      const claim = {
        ...plan,
        id: AppId.make(`claim-${key}`),
        engineIdentity: { fingerprint: value, endpoint: `unix:///${key}.sock` },
      };
      await Effect.runPromise(store.persistAppliedPlan(state, claim));
    }
    const prepared = await Effect.runPromise(
      preflightRecordedPurge(
        ctx,
        opts,
        { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
        { kind: "skipped", endpoint: opts.endpoint, reason: "fixture transport is offline" },
      ),
    );
    expect(prepared.unverifiedClaims?.map(({ id }) => id).sort()).toEqual([
      "abcdef0123451111",
      "abcdef0123452222",
      `${sharedSuffix}1167`,
      `${sharedSuffix}72c6`,
    ]);
  }));

test("--forget-engine forgets only the named engine's group, even with identical records elsewhere", () =>
  withInventory(async (opts, pluginRoot) => {
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(pluginRoot),
      access,
    );
    const engineA = dockerEngineIdentity({ ID: "A" }, "unix:///a.sock");
    const engineB = dockerEngineIdentity({ ID: "B" }, "unix:///b.sock");
    if (engineA === undefined || engineB === undefined) throw new Error("Expected Docker identities");
    const applied = { ...plan, provider: ProviderId.make("docker") };
    const storeFor = (engine: typeof engineA) => makeResourceOwnershipStore("docker", state, engine);
    await Effect.runPromise(storeFor(engineA).prepare(applied));
    await Effect.runPromise(storeFor(engineB).prepare(applied));

    const { api, actions } = fixture();
    const prepare = (forgetEngines?: readonly string[]) =>
      preflightRecordedPurge(
        ctx,
        { ...opts, ...(forgetEngines === undefined ? {} : { forgetEngines }) },
        {
          list: makeAppliedPlanStore({ providerId: "docker", layout: "per-app" }).listAppliedPlans,
          remove: makeAppliedPlanStore({ providerId: "docker", layout: "per-app" }).removeAppliedPlan,
        },
        {
          api: { ...api, info: Effect.sync(() => ({ ID: "B" })) },
          endpoint: engineB.endpoint,
          dialect: "docker",
        },
      );

    // Connected to B: A's identical records are a claim this run cannot verify.
    const found = await Effect.runPromise(prepare());
    if (found?.kind !== "reachable") throw new Error("Expected a reachable engine");
    const claims = found.unverifiedClaims ?? [];
    expect(claims.map((claim) => claim.endpoint)).toEqual([engineA.endpoint]);
    expect(claims[0]?.kind).toBe("inventory");

    // Without a waiver the sweep retains, and both groups are untouched.
    const blocked = await Effect.runPromise(found.sweep());
    expect(blocked.retained).toHaveLength(1);
    expect(actions).toEqual([]);

    // Waiving A drops only A's group; B's identical records stay.
    const waiver = await Effect.runPromise(prepare([claims[0]?.id ?? ""]));
    if (waiver?.kind !== "reachable") throw new Error("Expected a reachable engine");
    const forgotten = await Effect.runPromise(waiver.sweep());
    expect(forgotten.forgotten?.map((entry) => entry.endpoint)).toEqual([engineA.endpoint]);
    expect(await storeFor(engineB).load(applied.identity?.appRoot ?? applied.root)).toBeDefined();
    const mine = await Effect.runPromise(storeFor(engineA).load(applied.identity?.appRoot ?? applied.root));
    expect(mine?.groups.map((group) => group.engine?.fingerprint)).toEqual([engineB?.fingerprint]);
    expect(mine?.groups[0]?.resources.length).toBeGreaterThan(0);
  }));

/**
 * A record that names no engine is outside every waiver. It must block a skipped sweep even when a
 * named claim is waived, and it must be listed so the dry run never looks complete without it.
 */
test("a waived claim cannot sweep past a record that names no engine", () =>
  withInventory(async (opts, pluginRoot) => {
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(pluginRoot),
      access,
    );
    const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
    const recorded = dockerEngineIdentity({ ID: "A" }, "unix:///recorded.sock");
    if (recorded === undefined) throw new Error("Expected a Docker identity");
    const claimed = { ...plan, engineIdentity: recorded, provider: ProviderId.make("docker") };
    await Effect.runPromise(store.persistAppliedPlan(state, claimed));
    // An applied plan persisted without an identity, as a failed identity probe leaves it.
    await Effect.runPromise(
      store.persistAppliedPlan(state, {
        ...plan,
        id: AppId.make("orphan"),
        provider: ProviderId.make("docker"),
      }),
    );
    const skipped = { kind: "skipped" as const, endpoint: "Podman socket", reason: "No engine answered" };
    const prepare = (forgetEngines?: readonly string[]) =>
      preflightRecordedPurge(
        ctx,
        { ...opts, ...(forgetEngines === undefined ? {} : { forgetEngines }) },
        { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
        skipped,
      );

    const found = await Effect.runPromise(prepare());
    if (found === undefined || found.kind !== "skipped") throw new Error("Expected a skipped preflight");
    const claims = found.unverifiedClaims ?? [];
    expect(claims).toHaveLength(1);
    expect(found.unattributableRecords).toEqual([
      { kind: "applied-plan", appRoots: [plan.root], resources: 1 },
    ]);

    // The one named engine is waived, so only the unattributable record can block the sweep.
    const waived = await Effect.runPromise(prepare([claims[0]?.id ?? ""]));
    if (waived === undefined || waived.kind !== "skipped" || waived.sweep === undefined)
      throw new Error("Expected a skipped preflight with a sweep");
    const result = await Effect.runPromise(waived.sweep());
    expect(result.removed).toEqual([]);
    expect(result.retained).toHaveLength(1);
    expect(result.retained[0]).toContain("names no engine");
    expect(result.retained[0]).toContain(`from ${plan.root}`);
    // Both records survive: nothing was dropped with the data root.
    expect(await Effect.runPromise(store.loadAppliedPlanStrict(state, plan.id))).toBeDefined();
    expect(await Effect.runPromise(store.loadAppliedPlanStrict(state, AppId.make("orphan")))).toBeDefined();
  }));

/**
 * Each purge refusal is built from one provider's records; a command for another provider's app
 * folder would reach a live app the refusal never judged.
 */
test("every destroy command a purge refusal prints names a root its own provider records", () =>
  withInventory(async (opts) => {
    const ownership = [
      { providerId: "docker" as const, roots: ["/apps/a"] },
      { providerId: "podman" as const, roots: ["/apps/b"] },
    ];
    const reasons: string[] = [];
    for (const entry of ownership) {
      const appRoot = AbsolutePath.make(entry.roots[0] ?? "");
      const provider = ProviderId.make(entry.providerId);
      const pluginId = `@lando/provider-${entry.providerId}`;
      const pluginRoot = makeLandoPaths({ userDataRoot: opts.dataRoot }).pluginStateDir(pluginId);
      const access = { enforce: async () => undefined, verify: async () => undefined };
      const state = makePluginStateStore(
        makeStateStore({ privateFileAccess: access }),
        AbsolutePath.make(pluginRoot),
        access,
      );
      const store = makeAppliedPlanStore({ providerId: entry.providerId, layout: "per-app" });
      // A plan persisted without an identity: purge cannot attribute it, so it refuses.
      await Effect.runPromise(
        store.persistAppliedPlan(state, {
          ...plan,
          id: AppId.make(`${entry.providerId}-app`),
          root: appRoot,
          identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
          provider,
        }),
      );
      const prepared = await Effect.runPromise(
        preflightRecordedPurge(
          { providerId: entry.providerId, remediation: "Start the engine and retry.", env: {} },
          { ...opts, pluginId },
          { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
          { kind: "skipped", endpoint: `${entry.providerId} socket`, reason: "No engine answered" },
        ),
      );
      if (prepared === undefined || prepared.kind !== "skipped" || prepared.sweep === undefined)
        throw new Error("Expected a skipped preflight with a sweep");
      const result = await Effect.runPromise(prepared.sweep());
      reasons.push(...result.retained);
    }
    expect(reasons).toHaveLength(2);
    for (const text of reasons) assertDestroyCommandsPairProviders(text, ownership);
  }));

test("purge preflight inspects pre-upgrade legacy applied plans under plugins/ read-only even with extra files", () =>
  withInventory(async (opts) => {
    const appRoot = AbsolutePath.make("/apps/legacy-app");
    const pluginId = "@lando/provider-docker";
    const legacyRoot = join(opts.dataRoot, "plugins", "@lando", "provider-docker");
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(legacyRoot),
      access,
    );
    const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
    await Effect.runPromise(
      store.persistAppliedPlan(state, {
        ...plan,
        id: AppId.make("legacy-app"),
        root: appRoot,
        identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
        provider: ProviderId.make("docker"),
      }),
    );
    // An unrelated file blocks automatic move migration, but read-only purge preflight still inspects records.
    await Bun.write(join(legacyRoot, "notes.txt"), "keep");

    const prepared = await Effect.runPromise(
      preflightRecordedPurge(
        { providerId: "docker", remediation: "Start the engine and retry.", env: {} },
        { ...opts, pluginId },
        { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
        { kind: "skipped", endpoint: "docker socket", reason: "No engine answered" },
      ),
    );
    expect(prepared?.unattributableRecords).toEqual([
      { kind: "applied-plan", appRoots: [appRoot], resources: 1 },
    ]);
    // Preflight stays read-only: the legacy record remains in place without migration.
    expect(await Bun.file(join(legacyRoot, "applied-plans", "legacy-app.json")).exists()).toBe(true);
  }));

test("purge preflight does not follow a symlinked legacy plugin directory", () =>
  withInventory(async (opts) => {
    const externalDir = await realpath(await mkdtemp(join(tmpdir(), "lando-linked-checkout-")));
    try {
      const appRoot = AbsolutePath.make("/apps/outside-app");
      const pluginId = "@lando/provider-docker";
      const access = { enforce: async () => undefined, verify: async () => undefined };
      const externalState = makePluginStateStore(
        makeStateStore({ privateFileAccess: access }),
        AbsolutePath.make(externalDir),
        access,
      );
      const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
      await Effect.runPromise(
        store.persistAppliedPlan(externalState, {
          ...plan,
          id: AppId.make("outside-app"),
          root: appRoot,
          identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
          provider: ProviderId.make("docker"),
        }),
      );
      const scopeDir = join(opts.dataRoot, "plugins", "@lando");
      await mkdir(scopeDir, { recursive: true });
      await symlink(externalDir, join(scopeDir, "provider-docker"), "dir");

      const prepared = await Effect.runPromise(
        preflightRecordedPurge(
          { providerId: "docker", remediation: "Start the engine and retry.", env: {} },
          { ...opts, pluginId },
          { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
          { kind: "skipped", endpoint: "docker socket", reason: "No engine answered" },
        ),
      );
      expect(prepared?.unattributableRecords).toBeUndefined();
    } finally {
      await rm(externalDir, { recursive: true, force: true });
    }
  }));
