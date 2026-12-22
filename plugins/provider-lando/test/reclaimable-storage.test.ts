import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import { parseJsonOrUndefined } from "@lando/container-runtime/engine-json";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { ReclaimableStorageItem } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeRuntimeProvider as factory } from "./provider-fixture.ts";

const makeRuntimeProvider = (options: Omit<Parameters<typeof factory>[0], "sanitizeAppliedPlan">) =>
  factory({ sanitizeAppliedPlan: (plan) => plan, ...options });

const makeFakeApi = (info: unknown, options: { readonly failImageDelete?: boolean } = {}) => {
  const requests: EngineHttpRequest[] = [];
  const images = [{ Id: "sha256:leaf", ParentId: "", RepoTags: [], Dangling: true }];
  const volumes = new Map<string, string>([
    ["anon", JSON.stringify({ Name: "anon", Anonymous: true, Labels: {} })],
    ["legacy", JSON.stringify({ Name: "legacy", Anonymous: false, Labels: {} })],
  ]);
  const api: PodmanApiClient = {
    info: Effect.succeed(info),
    ping: Effect.void,
    request: (input: EngineHttpRequest) =>
      Effect.sync((): EngineHttpResponse => {
        requests.push(input);
        const url = new URL(input.path, "http://fake-engine");
        if (
          input.method === "GET" &&
          url.pathname !== "/libpod/volumes/json" &&
          url.pathname.startsWith("/libpod/volumes/") &&
          url.pathname.endsWith("/json")
        ) {
          const name = decodeURIComponent(url.pathname.slice("/libpod/volumes/".length, -"/json".length));
          const volume = volumes.get(name);
          return volume === undefined
            ? { status: 404, body: JSON.stringify({ message: "no such volume" }) }
            : { status: 200, body: volume };
        }
        if (input.method === "DELETE" && url.pathname.startsWith("/libpod/volumes/")) {
          const name = decodeURIComponent(url.pathname.slice("/libpod/volumes/".length));
          return volumes.delete(name)
            ? { status: 204, body: "" }
            : { status: 404, body: JSON.stringify({ message: "no such volume" }) };
        }
        if (input.method === "GET" && url.pathname === "/libpod/volumes/json") {
          return {
            status: 200,
            body: JSON.stringify([
              { Name: "anon", Anonymous: true, Labels: {} },
              { Name: "legacy", Anonymous: false, Labels: {} },
            ]),
          };
        }
        if (input.method === "GET" && url.pathname === "/images/json") {
          const filters = parseJsonOrUndefined(url.searchParams.get("filters") ?? "{}");
          const dangling =
            isPlainRecord(filters) && Array.isArray(filters.dangling) && filters.dangling.includes("true");
          if (url.searchParams.has("all") || dangling) {
            return { status: 200, body: JSON.stringify(images) };
          }
          return { status: 200, body: "[]" };
        }
        if (input.method === "GET" && url.pathname === "/libpod/system/df") {
          return {
            status: 200,
            body: JSON.stringify({
              Images: [{ ImageID: "sha256:leaf", UniqueSize: 2048 }],
              Volumes: [{ VolumeName: "anon", Size: 1024 }],
            }),
          };
        }
        if (input.method === "GET" && url.pathname.startsWith("/images/") && url.pathname.endsWith("/json")) {
          return { status: 200, body: JSON.stringify({ RepoTags: [] }) };
        }
        if (input.method === "DELETE" && url.pathname.startsWith("/images/")) {
          return options.failImageDelete === true
            ? { status: 500, body: JSON.stringify({ message: "forced image deletion failure" }) }
            : { status: 200, body: "[]" };
        }
        return { status: 500, body: JSON.stringify({ message: `unhandled ${input.method} ${input.path}` }) };
      }),
  };
  return { api, requests };
};

const withRuntimeLayout = async <A>(
  body: (layout: {
    readonly dataRoot: string;
    readonly runtimeDir: string;
    readonly storageDir: string;
    readonly socketPath: string;
  }) => Promise<A>,
): Promise<A> => {
  const base = await mkdtemp(join(tmpdir(), "lando-private-runtime-"));
  const dataRoot = join(base, "data");
  const runtimeDir = join(dataRoot, "runtime");
  const storageDir = join(runtimeDir, "storage");
  const socketPath = join(runtimeDir, "run", "podman.sock");
  try {
    await mkdir(storageDir, { recursive: true });
    return await body({ dataRoot, runtimeDir, storageDir, socketPath });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
};

const engineInfo = (graphRoot: string) => ({
  host: { hostname: "linux-host" },
  store: { graphRoot },
});

test("an external socket declares no private storage capability or members", async () => {
  const info = engineInfo("/graph/root");
  const fake = makeFakeApi(info);
  const provider = await Effect.runPromise(
    makeRuntimeProvider({
      platform: "linux",
      socketPath: "/tmp/external-podman.sock",
      podmanApi: fake.api,
    }),
  );
  expect(provider.capabilities.privateStorageReclaim).toBeUndefined();
  expect(provider.inspectReclaimableStorage).toBeUndefined();
  expect(provider.removeReclaimableStorage).toBeUndefined();
});

test("macOS and Windows managed sockets do not declare private Linux storage reclaim", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const fake = makeFakeApi(engineInfo("/graph/root"));
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform,
        providerSocketPath: "/tmp/managed.sock",
        podmanApi: fake.api,
      }),
    );
    expect(provider.capabilities.privateStorageReclaim).toBeUndefined();
    expect(provider.inspectReclaimableStorage).toBeUndefined();
    expect(provider.removeReclaimableStorage).toBeUndefined();
  }
});

test("a verified Linux managed runtime lists items and sizes through its own probe", async () => {
  await withRuntimeLayout(async ({ runtimeDir, storageDir, socketPath }) => {
    const info = engineInfo(await realpath(storageDir));
    const fake = makeFakeApi(info);
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        providerSocketPath: socketPath,
        runtimeStorageDir: storageDir,
        runtimeRunDir: join(runtimeDir, "run"),
        runtimeConfigDir: join(runtimeDir, "config"),
        providerPidPath: join(runtimeDir, "run", "podman.pid"),
        podmanApi: fake.api,
      }),
    );
    expect(provider.capabilities.privateStorageReclaim).toBe(true);
    expect(provider.inspectReclaimableStorage).toBeDefined();
    const inventory = await Effect.runPromise(
      provider.inspectReclaimableStorage?.({ detail: "full", sizes: true }) ?? Effect.die("missing member"),
    );
    expect(inventory).toMatchObject({
      placement: "verified",
      engine: podmanEngineIdentity(info, socketPath),
      counts: { anonymousVolume: 1, danglingImage: 1 },
      reportOnlyVolumes: ["legacy"],
      items: [
        { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
        { kind: "untagged-image", id: "leaf", name: "leaf", sizeBytes: 2048 },
      ],
    });
    expect(fake.requests.some((request) => request.path.startsWith("/images/json?"))).toBe(true);
  });
});

test("a managed provider without a construction-time engine identity still probes and returns identity", async () => {
  await withRuntimeLayout(async ({ runtimeDir, storageDir, socketPath }) => {
    const info = engineInfo(await realpath(storageDir));
    const fake = makeFakeApi(info);
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        providerSocketPath: socketPath,
        runtimeStorageDir: storageDir,
        runtimeRunDir: join(runtimeDir, "run"),
        runtimeConfigDir: join(runtimeDir, "config"),
        providerPidPath: join(runtimeDir, "run", "podman.pid"),
        podmanApiFactory: () => fake.api,
      }),
    );
    expect(provider.engineIdentity).toBeUndefined();
    expect(provider.capabilities.privateStorageReclaim).toBe(true);
    const inventory = await Effect.runPromise(
      provider.inspectReclaimableStorage?.({ detail: "summary", sizes: false }) ??
        Effect.die("missing member"),
    );
    expect(inventory).toMatchObject({
      placement: "verified",
      engine: podmanEngineIdentity(info, socketPath),
      counts: { anonymousVolume: 1, danglingImage: 1 },
    });
  });
});

test.each(["runtime", "storage"] as const)(
  "a symlink at %s is unverified and is not listed or deleted",
  async (entry) => {
    await withRuntimeLayout(async ({ dataRoot, runtimeDir, storageDir, socketPath }) => {
      const target = join(dataRoot, "relocated-storage");
      await mkdir(target, { recursive: true });
      await rm(entry === "runtime" ? runtimeDir : storageDir, { recursive: true });
      if (entry === "runtime") await symlink(target, runtimeDir);
      else await symlink(target, storageDir);
      const info = engineInfo(await realpath(target));
      const fake = makeFakeApi(info);
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          platform: "linux",
          providerSocketPath: socketPath,
          runtimeStorageDir: storageDir,
          runtimeRunDir: join(runtimeDir, "run"),
          runtimeConfigDir: join(runtimeDir, "config"),
          providerPidPath: join(runtimeDir, "run", "podman.pid"),
          podmanApi: fake.api,
        }),
      );
      const before = fake.requests.length;
      const inventory = await Effect.runPromise(
        provider.inspectReclaimableStorage?.({ detail: "full", sizes: true }) ?? Effect.die("missing member"),
      );
      expect(inventory).toMatchObject({
        placement: "unverified",
        reason: "storage-not-contained",
        detail: expect.stringContaining("symbolic link"),
      });
      expect(fake.requests).toHaveLength(before);
      const expectedEngine = podmanEngineIdentity(info, socketPath);
      if (expectedEngine === undefined) throw new Error("Expected an engine identity");
      const removal = await Effect.runPromise(
        provider.removeReclaimableStorage?.(
          [{ kind: "anonymous-volume", id: "anon", name: "anon" }],
          expectedEngine,
        ) ?? Effect.die("missing member"),
      );
      expect(removal).toMatchObject({
        placement: "unverified",
        reason: "storage-not-contained",
      });
      expect(fake.requests).toHaveLength(before);
    });
  },
);

test("a different engine graph root is unverified with no list or delete request", async () => {
  await withRuntimeLayout(async ({ runtimeDir, storageDir, socketPath }) => {
    const info = engineInfo(join(runtimeDir, "other-storage"));
    const fake = makeFakeApi(info);
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        providerSocketPath: socketPath,
        runtimeStorageDir: storageDir,
        runtimeRunDir: join(runtimeDir, "run"),
        runtimeConfigDir: join(runtimeDir, "config"),
        providerPidPath: join(runtimeDir, "run", "podman.pid"),
        podmanApi: fake.api,
      }),
    );
    const before = fake.requests.length;
    const inventory = await Effect.runPromise(
      provider.inspectReclaimableStorage?.({ detail: "full", sizes: true }) ?? Effect.die("missing member"),
    );
    expect(inventory).toMatchObject({ placement: "unverified", reason: "graph-root-mismatch" });
    expect(fake.requests).toHaveLength(before);
  });
});

test("an unreadable engine identity is unverified with no list request", async () => {
  await withRuntimeLayout(async ({ runtimeDir, storageDir, socketPath }) => {
    const fake = makeFakeApi({});
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        providerSocketPath: socketPath,
        runtimeStorageDir: storageDir,
        runtimeRunDir: join(runtimeDir, "run"),
        runtimeConfigDir: join(runtimeDir, "config"),
        providerPidPath: join(runtimeDir, "run", "podman.pid"),
        podmanApi: fake.api,
      }),
    );
    const before = fake.requests.length;
    const inventory = await Effect.runPromise(
      provider.inspectReclaimableStorage?.({ detail: "full", sizes: true }) ?? Effect.die("missing member"),
    );
    expect(inventory).toMatchObject({ placement: "unverified", reason: "identity-unreadable" });
    expect(fake.requests).toHaveLength(before);
  });
});

test("removal requires the approved engine fingerprint and fails closed without delete requests", async () => {
  await withRuntimeLayout(async ({ runtimeDir, storageDir, socketPath }) => {
    const info = engineInfo(await realpath(storageDir));
    const fake = makeFakeApi(info);
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        providerSocketPath: socketPath,
        runtimeStorageDir: storageDir,
        runtimeRunDir: join(runtimeDir, "run"),
        runtimeConfigDir: join(runtimeDir, "config"),
        providerPidPath: join(runtimeDir, "run", "podman.pid"),
        podmanApi: fake.api,
      }),
    );
    const items: ReadonlyArray<ReclaimableStorageItem> = [
      { kind: "anonymous-volume", id: "anon", name: "anon" },
    ];
    const before = fake.requests.length;
    const result = await Effect.runPromise(
      provider.removeReclaimableStorage?.(items, {
        fingerprint: "different-engine",
        endpoint: "unix:///managed.sock",
      }) ?? Effect.die("missing member"),
    );
    expect(result).toMatchObject({ placement: "unverified", reason: "engine-changed" });
    expect(fake.requests).toHaveLength(before);
  });
});

test("a direct batch removal returns the completed volume outcome and failed image outcome", async () => {
  await withRuntimeLayout(async ({ runtimeDir, storageDir, socketPath }) => {
    const info = engineInfo(await realpath(storageDir));
    const fake = makeFakeApi(info, { failImageDelete: true });
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        providerSocketPath: socketPath,
        runtimeStorageDir: storageDir,
        runtimeRunDir: join(runtimeDir, "run"),
        runtimeConfigDir: join(runtimeDir, "config"),
        providerPidPath: join(runtimeDir, "run", "podman.pid"),
        podmanApi: fake.api,
      }),
    );
    const expectedEngine = podmanEngineIdentity(info, socketPath);
    if (expectedEngine === undefined) throw new Error("Expected engine identity");
    const result = await Effect.runPromise(
      provider.removeReclaimableStorage?.(
        [
          { kind: "anonymous-volume", id: "anon", name: "anon" },
          { kind: "untagged-image", id: "leaf", name: "leaf" },
        ],
        expectedEngine,
      ) ?? Effect.die("missing member"),
    );
    expect(result).toMatchObject({
      placement: "verified",
      outcomes: [
        { kind: "anonymous-volume", id: "anon", outcome: "removed" },
        {
          kind: "untagged-image",
          id: "leaf",
          outcome: "failed",
          reason: expect.stringContaining("HTTP 500"),
        },
      ],
    });
  });
});
