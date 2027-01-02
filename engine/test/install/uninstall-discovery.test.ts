import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appliedPlanPath, makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { preflightDataRootPurge } from "@lando/container-runtime/data-root-purge";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { preflightRecordedPurge } from "@lando/container-runtime/purge-placement";
import { makeLandoPaths, runtimeLayoutPaths } from "@lando/paths";
import { plugin as providerLando } from "@lando/provider-lando";
import {
  ProviderUnavailableError,
  UninstallRelocatedStorageError,
  UninstallResourceCleanupError,
} from "@lando/sdk/errors";
import type { LandoPluginModule, ProviderPurgeHook } from "@lando/sdk/plugins";
import { AbsolutePath, AppId, type AppliedAppPlan, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { DateTime, Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import type { PurgeEngineReport } from "../../src/install/purge-engine-report.ts";
import { makePrepareUninstallCleanup, providerPurgeHooks } from "../../src/install/uninstall-discovery.ts";

const missingRuntime = async () => {
  throw Object.assign(new Error("not installed"), { code: "ENOENT" });
};

test.each([200, 503])(
  "purge reports unreadable placement without requiring a repair (ping %d)",
  async (status) => {
    const dataRoot = await mkdtemp(join(tmpdir(), "purge-unreadable-"));
    try {
      const pluginId = "@lando/provider-docker";
      const root = makeLandoPaths({ userDataRoot: dataRoot }).pluginStateDir(pluginId);
      const path = appliedPlanPath(root, AppId.make("web"));
      await Bun.write(path, "not a plan");
      const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });
      const purge: ProviderPurgeHook = (input) =>
        preflightRecordedPurge(
          { providerId: "docker", remediation: "Retry", env: {} },
          { ...input, pluginId },
          { list: store.listAppliedPlans, remove: store.removeAppliedPlan },
          {
            endpoint: "/fixture.sock",
            dialect: "docker",
            api: {
              info: Effect.succeed({ ID: "current" }),
              request: ({ method, path }) =>
                method !== "GET"
                  ? Effect.die("No ownership evidence for deletion")
                  : Effect.succeed({
                      status: path === "/_ping" ? status : 200,
                      body: path.startsWith("/volumes?") ? '{"Volumes":null}' : "[]",
                    }),
            },
          },
        );
      const prepared = await makePrepareUninstallCleanup(
        [{ providerId: "docker", purge }],
        missingRuntime,
        "linux",
      )(dataRoot, join(dataRoot, "cache"));
      expect(prepared.detail).toContain(path);
      expect(await prepared.cleanup()).toContain(path);
      expect(await Bun.file(path).text()).toBe("not a plan");
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  },
);

test("descriptor-only discovery reports this root's app without constructing a runtime provider", async () => {
  const providerId = ProviderId.make("podman");
  const api: EngineHttpApi = {
    request: ({ method, path }) =>
      Effect.sync(() => {
        if (method !== "GET") throw new Error("Discovery issued a mutation");
        if (path.startsWith("/containers/json"))
          return { status: 200, body: '[{"Id":"here"},{"Id":"peer"}]' };
        if (path.startsWith("/containers/"))
          return {
            status: 200,
            body: JSON.stringify({
              Id: path.split("/")[2],
              Config: {
                Labels: {
                  "dev.lando.app": "app",
                  "dev.lando.app-root": "/project",
                  "dev.lando.service": "web",
                  "dev.lando.data-root": path.includes("/here/") ? "/uninstall-test-data" : "/peer",
                },
              },
            }),
          };
        return { status: 200, body: path.startsWith("/volumes?") ? '{"Volumes":null}' : "[]" };
      }),
  };
  const purge: ProviderPurgeHook = (input) =>
    preflightDataRootPurge(
      api,
      { providerId, remediation: "Retry", env: {} },
      { ...input, endpoint: "/test/engine.sock", pluginId: "@lando/provider-podman" },
    );
  const descriptor: Pick<LandoPluginModule, "runtimeProviders"> = {
    runtimeProviders: new Map([
      [
        providerId,
        {
          id: providerId,
          purge,
          appliedPlans: () => Effect.die("no applied plan bootstrap"),
          appliedStateInventory: () => Effect.die("no applied state inventory read"),
          readAppliedPlanStrict: () => Effect.die("no applied plan read"),
          make: () => Effect.die("no provider bootstrap"),
        },
      ],
    ]),
  };
  const prepare = makePrepareUninstallCleanup(providerPurgeHooks([descriptor]), missingRuntime, "linux");
  expect((await prepare("/uninstall-test-data", "/uninstall-test-cache")).apps).toEqual([
    { appId: "app", appName: "app", providerId, appRoot: "/project", services: [] },
  ]);
});

test("skips an unreachable endpoint and still completes cleanup", async () => {
  const purge: ProviderPurgeHook = (input) =>
    preflightDataRootPurge(
      {
        request: ({ path }) => {
          if (path !== "/_ping") return Effect.die("Unreachable endpoint was queried");
          return Effect.succeed({ status: 503, body: "" });
        },
      },
      { providerId: "docker", remediation: "Retry", env: {} },
      { ...input, endpoint: "/test/unreachable.sock", pluginId: "@lando/provider-docker" },
    );
  const prepared = await makePrepareUninstallCleanup([{ providerId: "docker", purge }], missingRuntime)(
    "/uninstall-test-data",
    "/uninstall-test-cache",
  );
  expect(prepared.apps).toEqual([]);
  expect(prepared.engines?.()).toEqual([
    {
      provider: "docker",
      endpoint: "/test/unreachable.sock",
      scope: "data-root",
      inspection: {
        status: "skipped",
        reason: "HTTP 503",
        proofFailure: { provider: "docker", probe: "/_ping", reason: "http-error" },
      },
    },
  ]);
  expect(prepared.detail).not.toContain("no engine answered at /test/unreachable.sock");
  expect(await prepared.cleanup()).not.toContain("/test/unreachable.sock");
});

const writeOwnedMachine = async (data: string, createdByLando = true): Promise<void> => {
  const state = join(data, "providers", "provider-lando");
  await mkdir(state, { recursive: true });
  await writeFile(
    join(state, "setup-state.json"),
    JSON.stringify({
      machine: { name: "lando", createdByLando, createdAt: "recorded" },
    }),
  );
};

const vmExec = (calls: string[][], state: string) => async (_file: string, args: readonly string[]) => {
  calls.push([...args]);
  if (args[0] === "machine") return { stdout: JSON.stringify([{ Created: "recorded", State: state }]) };
  if (args.includes("--version")) return { stdout: "podman" };
  if (args.includes("images")) return { stdout: "image-one\nimage-two\n" };
  return { stdout: "" };
};

test("a verified created VM skips only the lando sweep and reports private storage counts", async () => {
  const root = makeProcessTestDir("lando-uninstall-verified-vm-");
  try {
    const data = join(root, "data");
    await writeOwnedMachine(data);
    const calls: string[][] = [];
    let swept = false;
    let skipLiveResources: boolean | undefined;
    const purge: ProviderPurgeHook = (input) => {
      skipLiveResources = input.skipLiveResources;
      return Effect.succeed({
        kind: "reachable" as const,
        endpoint: "fixture-vm",
        counts: { container: 1, network: 1, volume: 1, image: 0 },
        apps: [],
        syncPresent: false,
        sweep: () =>
          Effect.sync(() => {
            swept = true;
            return {
              endpoint: "fixture-vm",
              removed: [],
              retained: ["volume legacy: structural ownership unverified"],
              failed: [],
              outsideScope: 0,
            };
          }),
      });
    };
    let sharedSkipLiveResources: boolean | undefined;
    let sharedSwept = false;
    const sharedPurge: ProviderPurgeHook = (input) => {
      sharedSkipLiveResources = input.skipLiveResources;
      return Effect.succeed({
        kind: "reachable" as const,
        endpoint: "fixture-docker",
        counts: { container: 0, network: 0, volume: 0, image: 0 },
        apps: [],
        syncPresent: false,
        sweep: () =>
          Effect.sync(() => {
            sharedSwept = true;
            return { endpoint: "fixture-docker", removed: [], retained: [], failed: [], outsideScope: 0 };
          }),
      });
    };
    const prepared = await makePrepareUninstallCleanup(
      [
        { providerId: "lando", purge },
        { providerId: "docker", purge: sharedPurge },
      ],
      vmExec(calls, "running"),
      "darwin",
      { hostEnv: {} },
    )(data, join(root, "cache"));
    expect(skipLiveResources).toBe(true);
    expect(sharedSkipLiveResources).toBeUndefined();
    expect(prepared.detail).not.toContain("images");
    const privateEngine = {
      provider: "lando",
      placement: "created-machine",
      endpoint: makeLandoPaths({ userDataRoot: data }).providerSocketPath,
      inspection: {
        status: "inspected",
        counts: { container: 0, pod: 0, volume: 0, network: 0, image: 2 },
      },
      scope: "private-storage",
    } satisfies PurgeEngineReport;
    const sharedEngine = {
      provider: "docker",
      endpoint: "fixture-docker",
      scope: "data-root",
      inspection: { status: "reachable", counts: { container: 0, network: 0, volume: 0, image: 0 } },
    } satisfies PurgeEngineReport;
    expect(prepared.engines?.()).toEqual([sharedEngine, privateEngine]);
    await prepared.cleanup();
    expect(prepared.engines?.()).toEqual([
      {
        ...sharedEngine,
        result: { action: "swept", removed: [], retained: [], failed: [] },
      },
      privateEngine,
    ]);
    expect(swept).toBe(false);
    expect(sharedSwept).toBe(true);
    expect(calls.some((args) => args[0] === "machine" && args[1] === "inspect")).toBe(true);
    expect(calls.some((args) => args.includes("images") && args.includes("--quiet"))).toBe(true);
    expect(calls.some((args) => args.includes("df"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const readableOwnershipRoot = AbsolutePath.make("/projects/readable");
const writeReadableOwnershipRecord = async (data: string): Promise<void> => {
  const dir = join(
    makeLandoPaths({ userDataRoot: data }).pluginStateDir("@lando/provider-lando"),
    "resource-ownership",
  );
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${appIdentityKey("owner", readableOwnershipRoot)}.json`),
    JSON.stringify({
      version: 4,
      data: {
        appRoot: readableOwnershipRoot,
        ownerKey: appIdentityKey("owner", readableOwnershipRoot),
        providerId: "lando",
        appIds: [],
        groups: [],
      },
    }),
  );
};

test.each(["undecodable record", "unreadable record"] as const)(
  "a verified created machine still fails on %s before live inventory",
  async (problem) => {
    const root = makeProcessTestDir("lando-uninstall-created-records-");
    try {
      const data = join(root, "data");
      await writeOwnedMachine(data);
      const ownershipDir = join(
        makeLandoPaths({ userDataRoot: data }).pluginStateDir("@lando/provider-lando"),
        "resource-ownership",
      );
      await mkdir(ownershipDir, { recursive: true });
      const record = join(ownershipDir, `${appIdentityKey("owner", readableOwnershipRoot)}.json`);
      await writeFile(record, problem === "undecodable record" ? "not an inventory" : "{}");
      if (problem === "unreadable record") await chmod(record, 0o000);
      const calls: string[][] = [];
      const failure = await makePrepareUninstallCleanup(
        providerPurgeHooks([providerLando]),
        vmExec(calls, "running"),
        "darwin",
        { hostEnv: {} },
      )(data, join(root, "cache")).then(
        () => new Error("expected unreadable ownership records to fail the plan"),
        (cause: unknown) => cause,
      );
      expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
      if (!(failure instanceof UninstallResourceCleanupError)) throw failure;
      expect(failure.message).toContain(
        "Cannot inspect lando resources: Resource ownership inventory could not be verified or persisted.",
      );
      expect(failure.message).toContain(
        "Repair the provider plugin state and retry cleanup before starting this app",
      );
      expect(
        calls.some((args) => args.some((arg) => ["ps", "images", "volume", "network"].includes(arg))),
      ).toBe(false);
      if (problem === "unreadable record") await chmod(record, 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a verified created machine with readable records proceeds when in-VM listing fails", async () => {
  const root = makeProcessTestDir("lando-uninstall-created-list-failure-");
  try {
    const data = join(root, "data");
    await writeOwnedMachine(data);
    await writeReadableOwnershipRecord(data);
    const calls: string[][] = [];
    const exec = async (_file: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === "machine")
        return { stdout: JSON.stringify([{ Created: "recorded", State: "running" }]) };
      if (args.includes("--version")) return { stdout: "podman" };
      throw new Error("in-VM list failed");
    };
    const prepared = await makePrepareUninstallCleanup(providerPurgeHooks([providerLando]), exec, "darwin", {
      hostEnv: {},
    })(data, join(root, "cache"));
    const entries = prepared.engines?.() ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: "lando",
      placement: "created-machine",
      inspection: { status: "uninspected", reason: "in-VM list failed" },
      scope: "private-storage",
    });
    expect(prepared.detail).not.toContain("in-VM list failed");
    expect(await prepared.cleanup()).not.toContain("in-VM list failed");
    expect(calls.some((args) => args[0] === "machine" && args[1] === "inspect")).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "forgetting a reused machine's old storage sweeps only independently owned resources on the connected store",
  async () => {
    const root = makeProcessTestDir("lando-reused-");
    const dataRoot = AbsolutePath.make(await mkdtemp(join(root, "data-")));
    const endpoint = runtimeLayoutPaths(dataRoot, "darwin").providerSocketPath;
    await mkdir(dirname(endpoint), { recursive: true });
    await writeOwnedMachine(dataRoot, false);
    const ctx = { providerId: "lando", env: {}, remediation: "Retry" };
    const volume = (uuid: string) => ({
      Name: "lando-storage-identity-v1",
      Driver: "local",
      Options: null,
      Labels: {
        "dev.lando.storage-identity-version": "1",
        "dev.lando.storage-identity": uuid,
      },
    });
    const engineIdentity = await Effect.runPromise(
      makePodmanStorageIdentity(
        {
          request: () =>
            Effect.succeed({
              status: 200,
              body: JSON.stringify(volume("11111111-1111-4111-8111-111111111111")),
            }),
        },
        endpoint,
        ctx,
      ).read(),
    );
    if (engineIdentity === undefined) throw new Error("Expected a recorded engine identity");
    const plans = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });
    const paths = makeLandoPaths({ userDataRoot: dataRoot });
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(paths.pluginStateDir("@lando/provider-lando")),
      access,
    );
    const appRoot = AbsolutePath.make(join(root, "app"));
    const ownerKey = appIdentityKey("owner", appRoot);
    const appId = AppId.make("app");
    const providerId = ProviderId.make("lando");
    const plan: AppliedAppPlan = {
      id: appId,
      name: "app",
      slug: "app",
      root: appRoot,
      identity: { appRoot, ownerKey },
      provider: providerId,
      services: {},
      stores: [],
      routes: [],
      fileSync: [],
      metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
      extensions: {},
      engineIdentity,
    };
    await Effect.runPromise(plans.persistAppliedPlan(state, plan));
    const inventory = makeResourceOwnershipStore("lando", state, engineIdentity);
    await Effect.runPromise(
      inventory.recordAdoption(
        appRoot,
        {
          previousAppId: appId,
          dataRoot,
          receipts: [
            {
              kind: "network",
              nativeName: "legacy",
              nativeId: "legacy",
              providerId,
              appId,
              appRoot,
              dataRoot,
            },
          ],
        },
        [],
      ),
    );
    const owners = {
      "dev.lando.app": appId,
      "dev.lando.app-root": appRoot,
      "dev.lando.owner": ownerKey,
      "dev.lando.provider": providerId,
    };
    const networks = new Map<string, Readonly<Record<string, string>>>([
      ["legacy", owners],
      ["owned", { ...owners, "dev.lando.data-root": dataRoot }],
    ]);
    const server = Bun.serve({
      unix: endpoint,
      fetch(request) {
        const url = new URL(request.url);
        const path = url.pathname;
        if (path.endsWith("/volumes/lando-storage-identity-v1"))
          return Response.json(volume("22222222-2222-4222-8222-222222222222"));
        if (path.endsWith("/volumes")) return Response.json({ Volumes: null });
        if (path.endsWith("/networks")) {
          const scoped = url.searchParams.get("filters")?.includes("dev.lando.data-root=") ?? false;
          return Response.json(
            [...networks.keys()].filter((id) => !scoped || id === "owned").map((Id) => ({ Id })),
          );
        }
        if (path.includes("/networks/")) {
          const id = path.split("/").at(-1) ?? "";
          const Labels = networks.get(id);
          if (Labels === undefined) return new Response(null, { status: 404 });
          if (request.method === "DELETE") {
            networks.delete(id);
            return new Response(null, { status: 204 });
          }
          return Response.json({ Id: id, Name: id, Labels });
        }
        return Response.json([]);
      },
    });
    try {
      const prepare = makePrepareUninstallCleanup(
        providerPurgeHooks([providerLando]),
        missingRuntime,
        "darwin",
        {
          hostEnv: {},
        },
      );
      const built = await prepare(dataRoot, join(root, "cache"));
      expect(built.claims?.map(({ kind }) => kind).sort()).toEqual(["applied-plan", "inventory"]);
      const id = built.claims?.[0]?.id ?? "";
      const waived = await prepare(dataRoot, join(root, "cache"), [id]);
      const detail = await waived.cleanup();
      expect(waived.forgotten?.().map(({ engine }) => engine)).toEqual([engineIdentity.fingerprint]);
      expect(detail).toContain(`${engineIdentity.endpoint} (${id})`);
      expect(await Effect.runPromise(plans.loadAppliedPlanStrict(state, appId))).toBeUndefined();
      expect(await Effect.runPromise(inventory.load(appRoot))).toBeUndefined();
      expect([...networks.keys()]).toEqual(["legacy"]);
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("another provider hook still reports unverifiedClaims and forgotten engines on a created VM", async () => {
  const root = makeProcessTestDir("lando-uninstall-credited-vm-");
  try {
    const data = join(root, "data");
    await writeOwnedMachine(data);
    const calls: string[][] = [];
    let swept = false;
    const claim = {
      id: "9f1c0b7e2a41",
      engine: "9f1c0b7e2a41ffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      endpoint: "unix:///old.sock",
      kind: "inventory" as const,
      appRoots: [AbsolutePath.make("/apps/one")],
      resources: 3,
    };
    const forgotten = {
      engine: claim.engine,
      endpoint: claim.endpoint,
      appRoots: claim.appRoots,
      resources: ["lando-one--web"],
    };
    const purge: ProviderPurgeHook = () =>
      Effect.succeed({
        kind: "reachable" as const,
        endpoint: "fixture-vm",
        counts: { container: 0, network: 0, volume: 0, image: 0 },
        apps: [],
        syncPresent: false,
        unverifiedClaims: [claim],
        sweep: () =>
          Effect.sync(() => {
            swept = true;
            return {
              endpoint: "fixture-vm",
              removed: [],
              retained: [],
              failed: [],
              outsideScope: 0,
              forgotten: [forgotten],
            };
          }),
      });
    const prepared = await makePrepareUninstallCleanup(
      [{ providerId: "docker", purge }],
      vmExec(calls, "stopped"),
      "darwin",
      { hostEnv: {} },
    )(data, join(root, "cache"));
    expect(prepared.claims).toEqual([claim]);
    expect(prepared.forgotten?.()).toEqual([]);
    await prepared.cleanup();
    expect(swept).toBe(true);
    expect(prepared.forgotten?.()).toEqual([forgotten]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["retained", "Kept", "volume legacy: structural ownership unverified"],
  ["failed", "Failed", "container web: The container did not stop within 40 seconds."],
] as const)("a reused VM still blocks on %s provider resources", async (outcome, label, resource) => {
  const root = makeProcessTestDir("lando-uninstall-reused-vm-");
  try {
    const data = join(root, "data");
    await writeOwnedMachine(data, false);
    const purge: ProviderPurgeHook = () =>
      Effect.succeed({
        kind: "reachable" as const,
        endpoint: "fixture-vm",
        counts: { container: 1, network: 1, volume: 1, image: 0 },
        apps: [],
        syncPresent: false,
        sweep: () =>
          Effect.succeed({
            endpoint: "fixture-vm",
            removed: [],
            retained: [],
            failed: [],
            [outcome]: [resource],
            outsideScope: 0,
          }),
      });
    const prepared = await makePrepareUninstallCleanup(
      [{ providerId: "lando", purge }],
      missingRuntime,
      "darwin",
      {
        hostEnv: {},
      },
    )(data, join(root, "cache"));
    const failure = await prepared.cleanup().then(
      () => new Error("expected the leftover resource to block"),
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
    if (!(failure instanceof UninstallResourceCleanupError)) throw failure;
    expect(failure.message).toContain(`${label}: ${resource}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("provider cleanup summary bounds kept and failed lists", async () => {
  const retained = Array.from({ length: 7 }, (_, index) => `volume vol-${index + 1}: ownership unverified`);
  const failed = Array.from({ length: 7 }, (_, index) => `container c-${index + 1}: removal failed`);
  const purge: ProviderPurgeHook = () =>
    Effect.succeed({
      kind: "reachable" as const,
      endpoint: "fixture.sock",
      counts: { container: 0, network: 0, volume: 0, image: 0 },
      apps: [],
      syncPresent: false,
      sweep: () =>
        Effect.succeed({
          endpoint: "fixture.sock",
          removed: [],
          retained,
          failed,
          outsideScope: 0,
        }),
    });
  const prepared = await makePrepareUninstallCleanup(
    [{ providerId: "docker", purge }],
    missingRuntime,
    "linux",
  )("/uninstall-test-data", "/uninstall-test-cache");
  const failure = await prepared.cleanup().then(
    () => new Error("expected provider cleanup to fail"),
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
  if (!(failure instanceof UninstallResourceCleanupError)) throw failure;
  expect(failure.retained).toHaveLength(7);
  expect(failure.failed).toHaveLength(7);
  expect(failure.message).toContain("Kept: volume vol-1: ownership unverified;");
  expect(failure.message).toContain("volume vol-5: ownership unverified; and 2 more.");
  expect(failure.message).not.toContain("vol-6");
  expect(failure.message).toContain("Failed: container c-1: removal failed;");
  expect(failure.message).toContain("container c-5: removal failed; and 2 more.");
  expect(failure.message).not.toContain("c-6");
  expect(failure.remediation).toContain("Lando kept the managed runtime and its state");
  expect(prepared.engines?.()).toEqual([
    {
      provider: "docker",
      endpoint: "fixture.sock",
      scope: "data-root",
      inspection: { status: "reachable", counts: { container: 0, network: 0, volume: 0, image: 0 } },
      result: { action: "swept", removed: [], retained, failed },
    },
  ]);
});

test("plan-time inventory failure reports uninspected and cleanup resets then fails closed", async () => {
  const root = makeProcessTestDir("lando-uninstall-inspect-failure-");
  try {
    const data = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot: data }).runtimeDir;
    await mkdir(join(runtimeDir, "bin"), { recursive: true });
    await mkdir(join(runtimeDir, "storage"), { recursive: true });
    await writeFile(join(runtimeDir, "bin", "podman"), "fixture");
    await writeFile(join(runtimeDir, "storage", "storage.lock"), "");
    const calls: string[][] = [];
    const exec = async (_file: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args.includes("--version")) return { stdout: "podman" };
      if (args.includes("ps") && !args.includes("pod")) throw new Error("runtime inspection failed");
      return { stdout: "" };
    };
    const prepared = await makePrepareUninstallCleanup([], exec, "linux", {
      prepareRuntimeDir: () => Effect.succeed(join(root, "private-xdg")),
    })(data, join(root, "cache"));
    expect(prepared.detail).not.toContain("could not be counted");
    expect(prepared.detail).not.toContain("managed runtime is not running");
    expect(calls).toEqual([]);
    const inspectEntries = prepared.engines?.() ?? [];
    expect(inspectEntries).toHaveLength(1);
    expect(inspectEntries[0]).toMatchObject({
      provider: "lando",
      placement: "linux-runtime",
      endpoint: makeLandoPaths({ userDataRoot: data }).providerSocketPath,
      inspection: { status: "uninspected" },
      scope: "private-storage",
    });
    const beforeInspection = inspectEntries[0]?.inspection;
    expect(beforeInspection?.status === "uninspected" ? beforeInspection.reason : "").toContain(
      "managed runtime is not running",
    );
    const failure = await prepared.cleanup().then(
      () => new Error("expected cleanup to fail"),
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
    if (!(failure instanceof UninstallResourceCleanupError)) throw failure;
    expect(failure.message).toContain("Could not empty Lando's managed runtime storage.");
    expect(failure.message).toContain("runtime inspection failed");
    expect(calls.some((args) => args.includes("pod") && args.includes("rm"))).toBe(true);
    expect(calls.some((args) => args.includes("rm") && !args.includes("pod"))).toBe(true);
    const failedEntries = prepared.engines?.() ?? [];
    expect(failedEntries).toHaveLength(1);
    expect(failedEntries[0]).toMatchObject({
      provider: "lando",
      placement: "linux-runtime",
      endpoint: makeLandoPaths({ userDataRoot: data }).providerSocketPath,
      inspection: { status: "uninspected" },
      scope: "private-storage",
      result: { action: "reset", removed: [], retained: [], failed: ["runtime inspection failed"] },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Linux private runtime reset records the containers it removed on its engine entry", async () => {
  const root = makeProcessTestDir("lando-uninstall-reset-entry-");
  try {
    const data = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot: data }).runtimeDir;
    await mkdir(join(runtimeDir, "bin"), { recursive: true });
    await mkdir(join(runtimeDir, "storage"), { recursive: true });
    await writeFile(join(runtimeDir, "bin", "podman"), "fixture");
    await writeFile(join(runtimeDir, "storage", "storage.lock"), "");
    let containers = ["c1", "c2"];
    const exec = async (_file: string, args: readonly string[]) => {
      if (args.includes("--version")) return { stdout: "podman" };
      if (args.includes("ps") && !args.includes("pod") && !args.includes("rm"))
        return { stdout: `${containers.join("\n")}\n` };
      if (args.includes("rm") && args.includes("--all") && !args.includes("pod")) {
        containers = [];
        return { stdout: "" };
      }
      return { stdout: "" };
    };
    const prepared = await makePrepareUninstallCleanup([], exec, "linux", {
      prepareRuntimeDir: () => Effect.succeed(join(root, "private-xdg")),
    })(data, join(root, "cache"));
    expect(prepared.detail).not.toContain("containers");
    expect(await prepared.cleanup()).not.toContain("container");
    const entries = prepared.engines?.() ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: "lando",
      placement: "linux-runtime",
      endpoint: makeLandoPaths({ userDataRoot: data }).providerSocketPath,
      inspection: { status: "uninspected" },
      scope: "private-storage",
      result: {
        action: "reset",
        removed: ["container c1", "container c2"],
        retained: [],
        failed: [],
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("plan-time engines list shared endpoints without results and cleanup fills the swept result", async () => {
  const removed = Array.from({ length: 7 }, (_, index) => `container c-${index + 1}`);
  const reachable: ProviderPurgeHook = () =>
    Effect.succeed({
      kind: "reachable" as const,
      endpoint: "unix:///docker.sock",
      counts: { container: 2, network: 1, volume: 1, image: 3 },
      apps: [],
      syncPresent: false,
      sweep: () =>
        Effect.succeed({
          endpoint: "unix:///docker.sock",
          removed,
          retained: [],
          failed: [],
          outsideScope: 4,
        }),
    });
  const skipped: ProviderPurgeHook = () =>
    Effect.succeed({
      kind: "skipped" as const,
      endpoint: "unix:///podman.sock",
      reason: "no engine answered",
    });
  const prepared = await makePrepareUninstallCleanup(
    [
      { providerId: "docker", purge: reachable },
      { providerId: "podman", purge: skipped },
    ],
    missingRuntime,
    "linux",
  )("/uninstall-test-data", "/uninstall-test-cache");
  expect(prepared.detail).not.toContain("containers");
  expect(prepared.engines?.()).toEqual([
    {
      provider: "docker",
      endpoint: "unix:///docker.sock",
      scope: "data-root",
      inspection: { status: "reachable", counts: { container: 2, network: 1, volume: 1, image: 3 } },
    },
    {
      provider: "podman",
      endpoint: "unix:///podman.sock",
      scope: "data-root",
      inspection: { status: "skipped", reason: "no engine answered" },
    },
  ]);
  const cleanupDetail = await prepared.cleanup();
  expect(cleanupDetail).not.toContain("removed");
  expect(cleanupDetail).not.toContain("outside scope");
  expect(prepared.engines?.()).toEqual([
    {
      provider: "docker",
      endpoint: "unix:///docker.sock",
      scope: "data-root",
      inspection: { status: "reachable", counts: { container: 2, network: 1, volume: 1, image: 3 } },
      outsideScope: 4,
      result: { action: "swept", removed, retained: [], failed: [] },
    },
    {
      provider: "podman",
      endpoint: "unix:///podman.sock",
      scope: "data-root",
      inspection: { status: "skipped", reason: "no engine answered" },
    },
  ]);
});

test("dry-run plan building with the service down makes zero direct-mode spawns and zero runtime-dir preparations", async () => {
  const root = makeProcessTestDir("lando-uninstall-service-down-");
  try {
    const data = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot: data }).runtimeDir;
    await mkdir(join(runtimeDir, "bin"), { recursive: true });
    await mkdir(join(runtimeDir, "storage"), { recursive: true });
    await writeFile(join(runtimeDir, "bin", "podman"), "fixture");
    await writeFile(join(runtimeDir, "storage", "storage.lock"), "");
    const execCalls: string[][] = [];
    const prepareCalls: string[] = [];
    const prepared = await makePrepareUninstallCleanup(
      [],
      async (_file, args) => {
        execCalls.push([...args]);
        throw new Error("dry-run plan must not spawn the managed runtime");
      },
      "linux",
      {
        prepareRuntimeDir: (dir) => {
          prepareCalls.push(dir);
          return Effect.succeed(join(root, "private-xdg"));
        },
      },
    )(data, join(root, "cache"));
    expect(prepared.detail).not.toContain("private managed runtime at");
    expect(prepared.detail).not.toContain("managed runtime is not running");
    const entries = prepared.engines?.() ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: "lando",
      placement: "linux-runtime",
      inspection: {
        status: "uninspected",
        reason: "the managed runtime is not running, so its resources were not counted",
      },
      scope: "private-storage",
    });
    expect(execCalls).toEqual([]);
    expect(prepareCalls).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["regular file", "unreadable directory"] as const)(
  "an unresolved Linux managed storage placement (%s) reports why it could not be inspected",
  async (problem) => {
    const root = makeProcessTestDir("lando-uninstall-unresolved-placement-");
    const data = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot: data }).runtimeDir;
    const storageDir = join(runtimeDir, "storage");
    try {
      await mkdir(runtimeDir, { recursive: true });
      if (problem === "regular file") await writeFile(storageDir, "not a directory");
      else await chmod(runtimeDir, 0o000);
      const prepared = await makePrepareUninstallCleanup(
        [],
        missingRuntime,
        "linux",
      )(data, join(root, "cache"));
      expect(prepared.detail).not.toContain("could not inspect its runtime storage");
      const entries = prepared.engines?.() ?? [];
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        provider: "lando",
        placement: "linux-runtime",
        scope: "private-storage",
        inspection: { status: "uninspected" },
      });
      const reason = entries[0]?.inspection.status === "uninspected" ? entries[0].inspection.reason : "";
      expect(reason).toMatch(
        problem === "regular file"
          ? /runtime storage at .+ is not a directory/u
          : /runtime storage at .+ could not be read \(.*(?:permission denied|EACCES).*\)/u,
      );
    } finally {
      if (problem === "unreadable directory") await chmod(runtimeDir, 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a data root with no runtime tree makes no runtime calls and skips the private scope", async () => {
  const root = makeProcessTestDir("lando-uninstall-no-runtime-");
  try {
    const data = join(root, "data");
    await mkdir(data, { recursive: true });
    const calls: string[][] = [];
    const prepared = await makePrepareUninstallCleanup(
      [],
      async (_file, args) => {
        calls.push([...args]);
        throw new Error("no runtime tree must not be spawned");
      },
      "linux",
    )(data, join(root, "cache"));
    expect(prepared.detail).not.toContain("private managed runtime");
    expect(prepared.detail).toContain("Resources from other Lando installations stay in place.");
    expect(prepared.engines?.()).toEqual([]);
    expect(await prepared.cleanup()).not.toContain("private managed runtime");
    expect(calls).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed sweep records a failed engine result and keeps another engine's swept result", async () => {
  const failing: ProviderPurgeHook = () =>
    Effect.succeed({
      kind: "reachable" as const,
      endpoint: "unix:///docker.sock",
      counts: { container: 1, network: 0, volume: 0, image: 0 },
      apps: [],
      syncPresent: false,
      sweep: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "docker",
            operation: "uninstall.purge",
            message: "engine went away",
            remediation: "Start the engine and retry.",
            details: { endpoint: "unix:///user:secret@host.sock" },
          }),
        ),
    });
  const succeeding: ProviderPurgeHook = () =>
    Effect.succeed({
      kind: "reachable" as const,
      endpoint: "unix:///podman.sock",
      counts: { container: 1, network: 0, volume: 0, image: 0 },
      apps: [],
      syncPresent: false,
      sweep: () =>
        Effect.succeed({
          endpoint: "unix:///podman.sock",
          removed: ["container p1"],
          retained: [],
          failed: [],
          outsideScope: 0,
        }),
    });
  const prepared = await makePrepareUninstallCleanup(
    [
      { providerId: "docker", purge: failing },
      { providerId: "podman", purge: succeeding },
    ],
    missingRuntime,
    "linux",
  )("/uninstall-test-data", "/uninstall-test-cache");
  await expect(prepared.cleanup()).rejects.toBeInstanceOf(UninstallResourceCleanupError);
  expect(prepared.engines?.()).toEqual([
    {
      provider: "docker",
      endpoint: "unix:///docker.sock",
      scope: "data-root",
      inspection: { status: "reachable", counts: { container: 1, network: 0, volume: 0, image: 0 } },
      result: { action: "failed", attempted: "sweep", error: "engine went away" },
    },
    {
      provider: "podman",
      endpoint: "unix:///podman.sock",
      scope: "data-root",
      inspection: { status: "reachable", counts: { container: 1, network: 0, volume: 0, image: 0 } },
      result: { action: "swept", removed: ["container p1"], retained: [], failed: [] },
    },
  ]);
});

test("a reset that throws a non-cleanup error records a failed reset result", async () => {
  const root = makeProcessTestDir("lando-uninstall-reset-failure-");
  try {
    const data = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot: data }).runtimeDir;
    const storageDir = join(runtimeDir, "storage");
    const relocated = join(root, "relocated");
    await mkdir(join(runtimeDir, "bin"), { recursive: true });
    await mkdir(storageDir, { recursive: true });
    await mkdir(relocated, { recursive: true });
    await writeFile(join(runtimeDir, "bin", "podman"), "fixture");
    await writeFile(join(storageDir, "storage.lock"), "");
    const exec = async (_file: string, args: readonly string[]) => {
      if (args.includes("--version")) {
        await rm(storageDir, { recursive: true, force: true });
        await symlink(relocated, storageDir);
        return { stdout: "podman" };
      }
      return { stdout: "" };
    };
    const prepared = await makePrepareUninstallCleanup([], exec, "linux", {
      prepareRuntimeDir: () => Effect.succeed(join(root, "private-xdg")),
    })(data, join(root, "cache"));
    await expect(prepared.cleanup()).rejects.toBeInstanceOf(UninstallRelocatedStorageError);
    expect(prepared.engines?.()).toMatchObject([
      {
        provider: "lando",
        placement: "linux-runtime",
        scope: "private-storage",
        inspection: { status: "uninspected" },
        result: {
          action: "failed",
          attempted: "reset",
          error: expect.stringContaining("symbolic link"),
        },
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
