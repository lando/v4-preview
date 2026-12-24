import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { LANDO_DATA_ROOT_LABEL, landoSharedCrossAppNetworkName } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { LiveDataRootCleanupError, allocateFreePort, withLiveDataRoot } from "./support/live-data-root.ts";

interface FakeEngineResource {
  readonly kind: "container" | "network" | "volume";
  readonly id: string;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

interface FakeEngineOptions {
  readonly failDeleteIds?: ReadonlySet<string>;
}

const makeFakeEngine = (resources: readonly FakeEngineResource[], options: FakeEngineOptions = {}) => {
  const present = new Map(resources.map((resource) => [`${resource.kind}:${resource.id}`, resource]));
  const deleted: string[] = [];

  const api: Pick<EngineHttpApi, "request"> = {
    request: (input: EngineHttpRequest): Effect.Effect<EngineHttpResponse> =>
      Effect.sync(() => {
        if (input.method === "GET" && input.path.startsWith("/containers/json")) {
          const rows = [...present.values()]
            .filter((row) => row.kind === "container")
            .map((row) => ({ Id: row.id, Names: [`/${row.name}`], State: "running", Labels: row.labels }));
          return { status: 200, body: JSON.stringify(rows) };
        }
        if (input.method === "GET" && input.path.startsWith("/networks?")) {
          const rows = [...present.values()]
            .filter((row) => row.kind === "network")
            .map((row) => ({ Id: row.id, Name: row.name, Labels: row.labels }));
          return { status: 200, body: JSON.stringify(rows) };
        }
        if (input.method === "GET" && input.path.startsWith("/volumes?")) {
          const rows = [...present.values()]
            .filter((row) => row.kind === "volume")
            .map((row) => ({ Name: row.name, Labels: row.labels }));
          return { status: 200, body: JSON.stringify({ Volumes: rows }) };
        }
        const inspectContainer = /^\/containers\/([^/]+)\/json$/u.exec(input.path);
        if (input.method === "GET" && inspectContainer?.[1] !== undefined) {
          const row = present.get(`container:${decodeURIComponent(inspectContainer[1])}`);
          if (row === undefined) return { status: 404, body: "" };
          return {
            status: 200,
            body: JSON.stringify({ Id: row.id, Name: `/${row.name}`, Config: { Labels: row.labels } }),
          };
        }
        const inspectNetwork = /^\/networks\/([^/?]+)$/u.exec(input.path);
        if (input.method === "GET" && inspectNetwork?.[1] !== undefined) {
          const row = present.get(`network:${decodeURIComponent(inspectNetwork[1])}`);
          if (row === undefined) return { status: 404, body: "" };
          return {
            status: 200,
            body: JSON.stringify({ Id: row.id, Name: row.name, Labels: row.labels }),
          };
        }
        const inspectVolume = /^\/volumes\/([^/?]+)$/u.exec(input.path);
        if (input.method === "GET" && inspectVolume?.[1] !== undefined) {
          const row = present.get(`volume:${decodeURIComponent(inspectVolume[1])}`);
          if (row === undefined) return { status: 404, body: "" };
          return {
            status: 200,
            body: JSON.stringify({ Name: row.name, Labels: row.labels }),
          };
        }
        const stopContainer = /^\/containers\/([^/]+)\/stop/u.exec(input.path);
        if (input.method === "POST" && stopContainer?.[1] !== undefined) {
          return { status: 204, body: "" };
        }
        const deleteContainer = /^\/containers\/([^/?]+)/u.exec(input.path);
        if (input.method === "DELETE" && deleteContainer?.[1] !== undefined) {
          const id = decodeURIComponent(deleteContainer[1]);
          if (options.failDeleteIds?.has(id)) return { status: 500, body: "container busy" };
          present.delete(`container:${id}`);
          deleted.push(`container:${id}`);
          return { status: 204, body: "" };
        }
        const deleteNetwork = /^\/networks\/([^/?]+)/u.exec(input.path);
        if (input.method === "DELETE" && deleteNetwork?.[1] !== undefined) {
          const id = decodeURIComponent(deleteNetwork[1]);
          if (options.failDeleteIds?.has(id)) return { status: 500, body: "network busy" };
          present.delete(`network:${id}`);
          deleted.push(`network:${id}`);
          return { status: 204, body: "" };
        }
        const deleteVolume = /^\/volumes\/([^/?]+)/u.exec(input.path);
        if (input.method === "DELETE" && deleteVolume?.[1] !== undefined) {
          const id = decodeURIComponent(deleteVolume[1]);
          if (options.failDeleteIds?.has(id)) return { status: 500, body: "volume busy" };
          present.delete(`volume:${id}`);
          deleted.push(`volume:${id}`);
          return { status: 204, body: "" };
        }
        return { status: 404, body: "" };
      }),
  };

  return { api, present, deleted };
};

describe("live-data-root", () => {
  test("removes only resources labeled with this data root in dependency order and deletes the temp directory", async () => {
    const resources: FakeEngineResource[] = [
      {
        kind: "container",
        id: "foreign-c",
        name: "foreign-c",
        labels: { [LANDO_DATA_ROOT_LABEL]: "/other" },
      },
      { kind: "network", id: "unlabeled-n", name: "unlabeled-n", labels: {} },
    ];
    let createdDirectory = "";
    let sharedName = "";
    const engine = makeFakeEngine(resources);

    await withLiveDataRoot({ api: engine.api, prefix: "lando-live-root-test-" }, async (root) => {
      createdDirectory = root.directory;
      sharedName = landoSharedCrossAppNetworkName(root.dataRoot);
      const owned: FakeEngineResource[] = [
        { kind: "volume", id: "own-v", name: "own-v", labels: root.labels },
        { kind: "network", id: "shared-n", name: sharedName, labels: root.labels },
        { kind: "network", id: "app-n", name: "lando-app", labels: root.labels },
        { kind: "container", id: "own-c", name: "lando-app--web", labels: root.labels },
      ];
      for (const item of owned) engine.present.set(`${item.kind}:${item.id}`, item);
      expect(existsSync(createdDirectory)).toBe(true);
    });

    expect(engine.deleted).toEqual(["container:own-c", "network:app-n", "network:shared-n", "volume:own-v"]);
    expect([...engine.present.keys()].sort()).toEqual(["container:foreign-c", "network:unlabeled-n"]);
    expect(existsSync(createdDirectory)).toBe(false);
  });

  test("preserves the primary error when both the test body and cleanup fail", async () => {
    const engine = makeFakeEngine([], { failDeleteIds: new Set(["stuck-v"]) });
    const observedCleanupFailures: unknown[] = [];
    let createdDirectory = "";

    await expect(
      withLiveDataRoot(
        {
          api: engine.api,
          prefix: "lando-live-root-err-",
          onCleanupFailure: (error) => observedCleanupFailures.push(error),
        },
        async (root) => {
          createdDirectory = root.directory;
          engine.present.set("volume:stuck-v", {
            kind: "volume",
            id: "stuck-v",
            name: "stuck-v",
            labels: root.labels,
          });
          engine.present.set("container:own-c", {
            kind: "container",
            id: "own-c",
            name: "lando-app--web",
            labels: root.labels,
          });
          throw new Error("primary test failure");
        },
      ),
    ).rejects.toThrow("primary test failure");

    expect(engine.deleted).toEqual(["container:own-c"]);
    expect(observedCleanupFailures).toHaveLength(1);
    expect(String(observedCleanupFailures[0])).toContain("stuck-v");
    expect(existsSync(createdDirectory)).toBe(false);
  });

  test("fails a passing test when cleanup cannot remove an owned resource", async () => {
    const engine = makeFakeEngine([], { failDeleteIds: new Set(["stuck-n"]) });

    await expect(
      withLiveDataRoot({ api: engine.api, prefix: "lando-live-root-pass-fail-" }, async (root) => {
        engine.present.set("network:stuck-n", {
          kind: "network",
          id: "stuck-n",
          name: "lando-app",
          labels: root.labels,
        });
      }),
    ).rejects.toBeInstanceOf(LiveDataRootCleanupError);
  });

  test("allocateFreePort returns a valid ephemeral TCP port on 127.0.0.1", async () => {
    const port = await allocateFreePort();
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65_535);
  });
});
