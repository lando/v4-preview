import { expect, test } from "bun:test";
import type { EngineHttpRequest, EngineHttpResponse } from "@lando/container-runtime/engine-api";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { ReclaimableStorageItem } from "@lando/sdk/schema";
import { Effect } from "effect";
import { parseJsonOrUndefined } from "../src/engine-json.ts";
import {
  inspectPodmanReclaimableStorage,
  removePodmanReclaimableStorage,
} from "../src/podman/reclaimable-storage.ts";

const ctx = { providerId: "lando", remediation: "Run uninstall --purge.", env: {} };

interface FakeImage {
  readonly Id: string;
  readonly ParentId?: string;
  readonly RepoTags?: readonly string[] | null;
  readonly Labels?: Readonly<Record<string, string>>;
  readonly manifestListed?: boolean;
}

interface FakeVolume {
  readonly Name: string;
  readonly Anonymous: boolean;
  readonly Labels?: Readonly<Record<string, string>>;
  inUse?: boolean;
}

const makeEngine = (
  options: {
    readonly images?: ReadonlyArray<FakeImage>;
    readonly volumes?: ReadonlyArray<FakeVolume>;
    readonly sizes?: {
      readonly images?: ReadonlyArray<{ readonly ImageID: string; readonly UniqueSize: number }>;
      readonly volumes?: ReadonlyArray<{ readonly VolumeName: string; readonly Size: number }>;
    };
    readonly inspectTags?: Readonly<Record<string, readonly string[]>>;
    readonly inUseImages?: ReadonlySet<string>;
    readonly failImageDeletes?: ReadonlySet<string>;
    readonly failVolumeDelete?: string;
  } = {},
) => {
  const images = new Map((options.images ?? []).map((image) => [image.Id.replace(/^sha256:/u, ""), image]));
  const volumes = new Map((options.volumes ?? []).map((volume) => [volume.Name, volume]));
  const inUseImages = new Set(options.inUseImages ?? []);
  const requests: EngineHttpRequest[] = [];
  const bare = (id: string) => id.replace(/^sha256:/u, "");
  const childrenOf = (id: string) =>
    [...images.keys()].filter((child) => {
      const parent = images.get(child)?.ParentId;
      return parent !== undefined && bare(parent) === id;
    });
  const dangling = (id: string) => {
    const image = images.get(id);
    if (image === undefined || image.manifestListed === true) return false;
    const tags = (image.RepoTags ?? []).filter((tag) => tag !== "<none>:<none>");
    return tags.length === 0 && childrenOf(id).length === 0;
  };
  const row = (id: string) => {
    const image = images.get(id);
    if (image === undefined) throw new Error(`Missing image ${id}`);
    return {
      Id: image.Id,
      ParentId: image.ParentId ?? "",
      RepoTags: image.RepoTags ?? [],
      ...(image.Labels === undefined ? {} : { Labels: image.Labels }),
      ...(dangling(id) ? { Dangling: true } : {}),
    };
  };
  const json = (status: number, value: unknown): EngineHttpResponse => ({
    status,
    body: JSON.stringify(value),
  });
  const api = {
    request: (input: EngineHttpRequest): Effect.Effect<EngineHttpResponse, never> => {
      requests.push(input);
      const url = new URL(input.path, "http://fake-engine");
      if (input.method === "GET" && url.pathname === "/libpod/volumes/json") {
        return Effect.succeed(json(200, [...volumes.values()]));
      }
      if (
        input.method === "GET" &&
        url.pathname.startsWith("/libpod/volumes/") &&
        url.pathname.endsWith("/json")
      ) {
        const name = decodeURIComponent(url.pathname.slice("/libpod/volumes/".length, -"/json".length));
        const volume = volumes.get(name);
        return Effect.succeed(
          volume === undefined
            ? json(404, { message: "no such volume" })
            : json(200, { Name: volume.Name, Anonymous: volume.Anonymous, Labels: volume.Labels ?? {} }),
        );
      }
      if (input.method === "DELETE" && url.pathname.startsWith("/libpod/volumes/")) {
        const name = decodeURIComponent(url.pathname.slice("/libpod/volumes/".length));
        const volume = volumes.get(name);
        if (volume === undefined) return Effect.succeed(json(404, { message: "no such volume" }));
        if (name === options.failVolumeDelete) {
          return Effect.succeed(json(500, { message: `forced volume delete failure for ${name}` }));
        }
        if (volume.inUse === true) {
          return Effect.succeed(json(409, { message: `volume ${name} is being used` }));
        }
        volumes.delete(name);
        return Effect.succeed({ status: 204, body: "" });
      }
      if (input.method === "GET" && url.pathname === "/images/json") {
        const filters = parseJsonOrUndefined(url.searchParams.get("filters") ?? "{}");
        const danglingOnly =
          isPlainRecord(filters) && Array.isArray(filters.dangling) && filters.dangling.includes("true");
        const ids = [...images.keys()];
        return Effect.succeed(json(200, (danglingOnly ? ids.filter(dangling) : ids).map(row)));
      }
      if (input.method === "GET" && url.pathname.startsWith("/images/") && url.pathname.endsWith("/json")) {
        const id = decodeURIComponent(url.pathname.slice("/images/".length, -"/json".length));
        const image = images.get(bare(id));
        return Effect.succeed(
          image === undefined
            ? json(404, { message: "no such image" })
            : json(200, {
                RepoTags: options.inspectTags?.[id] ?? image.RepoTags ?? [],
                ...(image.Labels === undefined ? {} : { Labels: image.Labels }),
              }),
        );
      }
      if (input.method === "DELETE" && url.pathname.startsWith("/images/")) {
        const id = decodeURIComponent(url.pathname.slice("/images/".length));
        if (!images.has(bare(id))) return Effect.succeed(json(404, { message: "no such image" }));
        if (options.failImageDeletes?.has(bare(id)) === true) {
          return Effect.succeed(json(500, { message: `forced image delete failure for ${id}` }));
        }
        if (inUseImages.has(bare(id))) {
          return Effect.succeed(json(409, { message: `image ${id} is in use by container app-web` }));
        }
        images.delete(bare(id));
        return Effect.succeed(json(200, []));
      }
      if (input.method === "GET" && url.pathname === "/containers/json") {
        return Effect.succeed(json(200, [{ Names: ["/app-web"] }]));
      }
      if (input.method === "GET" && url.pathname === "/libpod/system/df") {
        return Effect.succeed(
          json(200, {
            Images: options.sizes?.images ?? [],
            Volumes: options.sizes?.volumes ?? [],
          }),
        );
      }
      return Effect.succeed(json(500, { message: `unhandled ${input.method} ${input.path}` }));
    },
  };
  return { api, requests, images, volumes };
};

const danglingQuery = (request: EngineHttpRequest) => {
  if (request.method !== "GET" || !request.path.startsWith("/images/json?")) return false;
  const url = new URL(request.path, "http://fake-engine");
  if (url.searchParams.has("all")) return false;
  const filters = parseJsonOrUndefined(url.searchParams.get("filters") ?? "{}");
  return isPlainRecord(filters) && Array.isArray(filters.dangling) && filters.dangling.includes("true");
};

test("summary lists dangling volumes and counts dangling images without item detail", async () => {
  const engine = makeEngine({
    volumes: [
      { Name: "anon", Anonymous: true },
      { Name: "legacy", Anonymous: false, Labels: { "dev.lando.app": "old" } },
      { Name: "owned", Anonymous: false, Labels: { "dev.lando.volume-owner": "/app" } },
    ],
    images: [
      { Id: "sha256:leaf", RepoTags: null },
      { Id: "sha256:tagged", RepoTags: ["example/test:latest"] },
    ],
  });
  const inventory = await Effect.runPromise(
    inspectPodmanReclaimableStorage(engine.api, ctx, { detail: "summary", sizes: false }),
  );
  expect(inventory).toEqual({
    counts: { anonymousVolume: 1, danglingImage: 1 },
    reportOnlyVolumes: ["legacy"],
  });
  const paths = engine.requests.map((request) => request.path);
  expect(paths.some((path) => path.startsWith("/libpod/volumes/json?filters="))).toBe(true);
  expect(engine.requests.some(danglingQuery)).toBe(true);
  expect(paths.some((path) => path === "/libpod/system/df")).toBe(false);
});

test("full inventory includes the untagged parent chain, excludes manifest-list members, and uses df sizes", async () => {
  const engine = makeEngine({
    volumes: [{ Name: "anon", Anonymous: true }],
    images: [
      { Id: "sha256:leaf", ParentId: "sha256:parent", RepoTags: ["<none>:<none>"] },
      { Id: "sha256:parent", RepoTags: null },
      { Id: "sha256:member", RepoTags: [], manifestListed: true },
    ],
    sizes: {
      volumes: [{ VolumeName: "anon", Size: 4096 }],
      images: [{ ImageID: "sha256:leaf", UniqueSize: 2048 }],
    },
  });
  const inventory = await Effect.runPromise(
    inspectPodmanReclaimableStorage(engine.api, ctx, { detail: "full", sizes: true }),
  );
  expect(inventory.counts).toEqual({ anonymousVolume: 1, danglingImage: 1 });
  expect(inventory.items).toEqual([
    { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 4096 },
    { kind: "untagged-image", id: "leaf", name: "leaf", parent: "parent", sizeBytes: 2048 },
    { kind: "untagged-image", id: "parent", name: "parent" },
  ]);
  expect(inventory.sizesPartial).toBe(true);
  expect(engine.requests.filter((request) => request.path === "/libpod/system/df")).toHaveLength(1);
});

test("full inventory omits size detail when sizes are not requested and never calls df", async () => {
  const engine = makeEngine({
    volumes: [{ Name: "anon", Anonymous: true }],
    images: [{ Id: "sha256:leaf", RepoTags: null }],
  });
  const inventory = await Effect.runPromise(
    inspectPodmanReclaimableStorage(engine.api, ctx, { detail: "full", sizes: false }),
  );
  expect(inventory.items).toEqual([
    { kind: "anonymous-volume", id: "anon", name: "anon" },
    { kind: "untagged-image", id: "leaf", name: "leaf" },
  ]);
  expect(inventory.sizesPartial).toBeUndefined();
  expect(engine.requests.some((request) => request.path === "/libpod/system/df")).toBe(false);
});

test("image deletion uses noprune, removes leaves before parents, and leaves unapproved parents listed", async () => {
  const engine = makeEngine({
    images: [
      { Id: "sha256:leaf", ParentId: "sha256:parent", RepoTags: null },
      { Id: "sha256:parent", RepoTags: null },
    ],
  });
  const leaf: ReclaimableStorageItem = { kind: "untagged-image", id: "leaf", name: "leaf", parent: "parent" };
  const parent: ReclaimableStorageItem = { kind: "untagged-image", id: "parent", name: "parent" };
  const outcomes = await Effect.runPromise(removePodmanReclaimableStorage(engine.api, ctx, [leaf]));
  expect(outcomes).toEqual([{ kind: "untagged-image", id: "leaf", outcome: "removed" }]);
  expect(engine.images.has("parent")).toBe(true);
  const deletes = engine.requests.filter((request) => request.method === "DELETE");
  expect(deletes).toEqual([{ method: "DELETE", path: "/images/leaf?noprune=true" }]);

  const engine2 = makeEngine({
    images: [
      { Id: "sha256:leaf", ParentId: "sha256:parent", RepoTags: null },
      { Id: "sha256:parent", RepoTags: null },
    ],
  });
  const both = await Effect.runPromise(removePodmanReclaimableStorage(engine2.api, ctx, [leaf, parent]));
  expect(both).toEqual([
    { kind: "untagged-image", id: "leaf", outcome: "removed" },
    { kind: "untagged-image", id: "parent", outcome: "removed" },
  ]);
  expect(engine2.requests.filter(danglingQuery)).toHaveLength(2);
  for (const request of engine2.requests.filter((entry) => entry.method === "DELETE")) {
    expect(request.path).toBe(
      request.path.includes("leaf") ? "/images/leaf?noprune=true" : "/images/parent?noprune=true",
    );
  }
});

test("an in-use leaf leaves its parent changed with no delete request for the parent", async () => {
  const engine = makeEngine({
    images: [
      { Id: "sha256:leaf", ParentId: "sha256:parent", RepoTags: null },
      { Id: "sha256:parent", RepoTags: null },
    ],
    inUseImages: new Set(["leaf"]),
  });
  const items: ReclaimableStorageItem[] = [
    { kind: "untagged-image", id: "leaf", name: "leaf", parent: "parent" },
    { kind: "untagged-image", id: "parent", name: "parent" },
  ];
  const outcomes = await Effect.runPromise(removePodmanReclaimableStorage(engine.api, ctx, items));
  expect(outcomes[0]).toMatchObject({ id: "leaf", outcome: "in-use" });
  expect(outcomes[1]).toMatchObject({
    id: "parent",
    outcome: "changed",
    reason: "The engine did not report the image as dangling.",
  });
  expect(engine.requests.filter((request) => request.method === "DELETE")).toHaveLength(1);
  expect(engine.images.has("parent")).toBe(true);
});

test("a manifest-list image that is also a parent ends changed without a delete request", async () => {
  const engine = makeEngine({
    images: [
      { Id: "sha256:leaf", ParentId: "sha256:member", RepoTags: null },
      { Id: "sha256:member", RepoTags: null, manifestListed: true },
    ],
  });
  const items: ReclaimableStorageItem[] = [
    { kind: "untagged-image", id: "leaf", name: "leaf", parent: "member" },
    { kind: "untagged-image", id: "member", name: "member" },
  ];
  const outcomes = await Effect.runPromise(removePodmanReclaimableStorage(engine.api, ctx, items));
  expect(outcomes).toEqual([
    { kind: "untagged-image", id: "leaf", outcome: "removed" },
    {
      kind: "untagged-image",
      id: "member",
      outcome: "changed",
      reason: "The engine did not report the image as dangling.",
    },
  ]);
  expect(engine.requests.filter((request) => request.method === "DELETE")).toEqual([
    { method: "DELETE", path: "/images/leaf?noprune=true" },
  ]);
  expect(engine.images.has("member")).toBe(true);
});

test("volume removal re-inspects and reports in-use or changed volumes without deleting", async () => {
  const inUse = makeEngine({
    volumes: [{ Name: "busy", Anonymous: true, inUse: true }],
  });
  const busy = await Effect.runPromise(
    removePodmanReclaimableStorage(inUse.api, ctx, [{ kind: "anonymous-volume", id: "busy", name: "busy" }]),
  );
  expect(busy[0]).toMatchObject({ kind: "anonymous-volume", id: "busy", outcome: "in-use" });
  expect(busy[0]?.reason).toContain("is being used");
  expect(inUse.volumes.has("busy")).toBe(true);

  const named = makeEngine({
    volumes: [{ Name: "named", Anonymous: false }],
  });
  const changed = await Effect.runPromise(
    removePodmanReclaimableStorage(named.api, ctx, [
      { kind: "anonymous-volume", id: "named", name: "named" },
    ]),
  );
  expect(changed[0]).toMatchObject({ kind: "anonymous-volume", id: "named", outcome: "changed" });
  expect(named.requests.some((request) => request.method === "DELETE")).toBe(false);
  expect(named.volumes.has("named")).toBe(true);

  const removed = makeEngine({
    volumes: [{ Name: "gone", Anonymous: true }],
  });
  const result = await Effect.runPromise(
    removePodmanReclaimableStorage(removed.api, ctx, [
      { kind: "anonymous-volume", id: "gone", name: "gone" },
    ]),
  );
  expect(result).toEqual([{ kind: "anonymous-volume", id: "gone", outcome: "removed" }]);
  expect(removed.volumes.has("gone")).toBe(false);
});

test("snapshot-labeled images are excluded from inventory and refused at removal", async () => {
  const engine = makeEngine({
    volumes: [{ Name: "anon", Anonymous: true }],
    images: [
      { Id: "sha256:snapshot", RepoTags: null, Labels: { "dev.lando.volume-snapshot": "TRUE" } },
      { Id: "sha256:plain", RepoTags: null },
    ],
  });
  const summary = await Effect.runPromise(
    inspectPodmanReclaimableStorage(engine.api, ctx, { detail: "summary", sizes: false }),
  );
  expect(summary.counts).toEqual({ anonymousVolume: 1, danglingImage: 1 });
  const full = await Effect.runPromise(
    inspectPodmanReclaimableStorage(engine.api, ctx, { detail: "full", sizes: false }),
  );
  expect(full.items).toEqual([
    { kind: "anonymous-volume", id: "anon", name: "anon" },
    { kind: "untagged-image", id: "plain", name: "plain" },
  ]);
  const outcomes = await Effect.runPromise(
    removePodmanReclaimableStorage(engine.api, ctx, [
      { kind: "untagged-image", id: "snapshot", name: "snapshot" },
      { kind: "untagged-image", id: "plain", name: "plain" },
    ]),
  );
  expect(outcomes).toEqual([
    {
      kind: "untagged-image",
      id: "snapshot",
      outcome: "changed",
      reason: "A volume snapshot owns this image.",
    },
    { kind: "untagged-image", id: "plain", outcome: "removed" },
  ]);
  expect(engine.images.has("snapshot")).toBe(true);
  expect(engine.images.has("plain")).toBe(false);
  expect(
    engine.requests.some(
      (request) => request.method === "DELETE" && request.path.includes("/images/snapshot"),
    ),
  ).toBe(false);
});

test("reserved storage identity metadata cannot be removed as an anonymous volume", async () => {
  const marker = "lando-storage-identity-v1";
  const { api, volumes } = makeEngine({
    volumes: [
      { Name: marker, Anonymous: true },
      { Name: "anonymous", Anonymous: true },
    ],
  });
  const outcomes = await Effect.runPromise(
    removePodmanReclaimableStorage(api, ctx, [
      { kind: "anonymous-volume", id: marker, name: marker },
      { kind: "anonymous-volume", id: "anonymous", name: "anonymous" },
    ]),
  );
  expect(outcomes.map(({ outcome }) => outcome)).toEqual(["changed", "removed"]);
  expect([...volumes.keys()]).toEqual([marker]);
});

test("a batch removal returns the volume outcome and the failed image outcome", async () => {
  const engine = makeEngine({
    volumes: [{ Name: "anon", Anonymous: true }],
    images: [{ Id: "sha256:leaf", RepoTags: null }],
    failImageDeletes: new Set(["leaf"]),
  });
  const outcomes = await Effect.runPromise(
    removePodmanReclaimableStorage(engine.api, ctx, [
      { kind: "anonymous-volume", id: "anon", name: "anon" },
      { kind: "untagged-image", id: "leaf", name: "leaf" },
    ]),
  );
  expect(outcomes).toEqual([
    { kind: "anonymous-volume", id: "anon", outcome: "removed" },
    {
      kind: "untagged-image",
      id: "leaf",
      outcome: "failed",
      reason: expect.stringContaining("HTTP 500"),
    },
  ]);
  expect(engine.volumes.has("anon")).toBe(false);
  expect(engine.images.has("leaf")).toBe(true);
});

test("a failed volume removal reports its exact id without withholding other volume removals", async () => {
  const engine = makeEngine({
    volumes: [
      { Name: "kept", Anonymous: true },
      { Name: "removed", Anonymous: true },
    ],
    failVolumeDelete: "kept",
  });
  const outcomes = await Effect.runPromise(
    removePodmanReclaimableStorage(engine.api, ctx, [
      { kind: "anonymous-volume", id: "kept", name: "kept" },
      { kind: "anonymous-volume", id: "removed", name: "removed" },
    ]),
  );
  expect(outcomes).toEqual([
    { kind: "anonymous-volume", id: "kept", outcome: "failed", reason: expect.stringContaining("HTTP 500") },
    { kind: "anonymous-volume", id: "removed", outcome: "removed" },
  ]);
  expect([...engine.volumes.keys()]).toEqual(["kept"]);
});
