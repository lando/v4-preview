import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appliedPlanPath, makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { AbsolutePath, AppId, ServiceName } from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";

test("reads the process users that a persisted v21 plan actually ran with", async () => {
  const appId = AppId.make("legacy-process-user");
  const metadata = { resolvedAt: "2026-01-01T00:00:00Z", source: "test", runtime: 4 };
  const service = {
    type: "lando.app",
    provider: "docker",
    artifact: { kind: "ref", ref: "node:22" },
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata,
    extensions: {},
  };
  const envelope = JSON.stringify({
    version: 21,
    data: {
      id: appId,
      name: appId,
      slug: appId,
      root: "/srv/apps/legacy-process-user",
      provider: "docker",
      primaryService: "web",
      services: {
        web: { ...service, name: "web", user: "node" },
        worker: { ...service, name: "worker" },
        renumbered: {
          ...service,
          name: "renumbered",
          user: "root",
          projectUser: { name: "1200", uid: 1200, gid: 1300 },
          extensions: { "@lando/core/project-user-mapping": "image-renumber" },
        },
      },
      routes: [],
      stores: [],
      fileSync: [],
      metadata,
      extensions: {},
    },
  });
  const root = await mkdtemp(join(tmpdir(), "lando-state-v21-"));
  try {
    const path = appliedPlanPath(root, { id: appId, kind: "user" });
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, envelope);
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(root),
      access,
    );
    const store = makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });

    const plan = await Effect.runPromise(store.loadAppliedPlanStrict(state, { id: appId, kind: "user" }));

    expect(plan?.services[ServiceName.make("web")]?.processUser).toEqual({ source: "user", user: "node" });
    expect(plan?.services[ServiceName.make("worker")]?.processUser).toEqual({ source: "image" });
    expect(plan?.services[ServiceName.make("renumbered")]?.processUser).toEqual({
      source: "project-user",
      user: "1200:1300",
    });
    expect(await readFile(path, "utf8")).toBe(envelope);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
