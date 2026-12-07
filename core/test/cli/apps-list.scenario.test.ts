import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { ConfigService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Layer, Schema } from "effect";

import {
  AppsListResultSchema,
  appliedPlansDirectory,
  listServices,
  renderAppsListResult,
} from "../../src/cli/commands/list.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

let userDataRoot: string;
let isolatedCacheRoot: string;

const fakeConfigService = (dataRoot: string) =>
  Layer.succeed(
    ConfigService,
    ConfigService.of({
      load: Effect.succeed({} as never),
      get: <K extends string>(key: K) =>
        Effect.succeed(key === "userDataRoot" ? (dataRoot as never) : (undefined as never)),
    } as never),
  );

const registryForUserData = (dataRoot: string) => {
  const paths = makeLandoPaths({ userDataRoot: dataRoot });
  const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess });
  const landoState = makePluginStateStore(
    store,
    AbsolutePath.make(paths.pluginStateDir("@lando/provider-lando")),
    ownerOnlyFileAccess,
  );
  const appliedPlans = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });
  return Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      appliedStateInventory: () =>
        appliedPlans.listAppliedPlans(landoState, paths.pluginStateDir("@lando/provider-lando")),
      observeRuntime: Effect.succeed([
        {
          providerId: ProviderId.make("lando"),
          runtimeObservation: { state: "unobserved" },
          appliedPlans: [],
          services: [],
          volumes: [],
        },
      ]),
    }),
  );
};

const makeAppliedPlanEnvelope = (id: string, name: string, root: string, services: string[]) => ({
  version: 1,
  data: {
    id,
    name,
    slug: id,
    root,
    provider: "lando",
    services: Object.fromEntries(
      services.map((s) => [
        s,
        {
          name: s,
          type: "lando.app",
          provider: "lando",
          primary: false,
          artifact: { kind: "ref", ref: "nginx:alpine" },
          environment: {},
          mounts: [],
          endpoints: [],
          routes: [],
          dependsOn: [],
          hostAliases: [],
          metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "apps-list.scenario.test", runtime: 4 },
          extensions: {},
        },
      ]),
    ),
    routes: [],
    stores: [],
    fileSync: [],
    metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "apps-list.scenario.test", runtime: 4 },
    extensions: {},
  },
});

const writeAppliedPlan = async (
  dataRoot: string,
  id: string,
  name: string,
  root: string,
  services: string[],
): Promise<void> => {
  const dir = appliedPlansDirectory(dataRoot);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${id}.json`),
    `${JSON.stringify(makeAppliedPlanEnvelope(id, name, root, services), null, 2)}\n`,
  );
};

beforeAll(async () => {
  userDataRoot = await mkdtemp(join(tmpdir(), "lando-apps-list-"));
  isolatedCacheRoot = await mkdtemp(join(tmpdir(), "lando-apps-list-isolated-cache-"));
  await writeAppliedPlan(userDataRoot, "alpha", "alpha", "/srv/alpha", ["appserver"]);
  await writeAppliedPlan(userDataRoot, "bravo", "bravo", "/srv/bravo", ["db", "web"]);
  await writeAppliedPlan(userDataRoot, "global", "global", join(userDataRoot, "global"), [
    "traefik",
    "mailpit",
  ]);
});

afterAll(async () => {
  if (userDataRoot !== undefined) await rm(userDataRoot, { recursive: true, force: true });
  if (isolatedCacheRoot !== undefined) await rm(isolatedCacheRoot, { recursive: true, force: true });
});

describe("apps:list command", () => {
  test("returns an empty list when no provider state exists", async () => {
    const emptyRoot = await mkdtemp(join(tmpdir(), "lando-apps-list-empty-"));
    try {
      const result = await Effect.runPromise(
        listServices({
          userDataRoot: emptyRoot,
          userCacheRoot: isolatedCacheRoot,
        }).pipe(Effect.provide(Layer.merge(fakeConfigService(emptyRoot), registryForUserData(emptyRoot)))),
      );
      expect(result.apps).toEqual([]);
      expect(renderAppsListResult(result)).toContain("No Lando apps applied");
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  });

  test("discovers applied apps from the provider-lando applied-plans plugin state", async () => {
    const result = await Effect.runPromise(
      listServices({ userDataRoot, userCacheRoot: isolatedCacheRoot }).pipe(
        Effect.provide(Layer.merge(fakeConfigService(userDataRoot), registryForUserData(userDataRoot))),
      ),
    );
    const names = result.apps.map((a) => a.appName);
    expect(names).toContain("alpha");
    expect(names).toContain("bravo");
    expect(names).toContain("global");
    const bravo = result.apps.find((a) => a.appName === "bravo");
    expect(bravo?.services).toEqual(["db", "web"]);
    expect(bravo?.providerId).toBe("lando");
    expect(bravo?.appRoot).toBe("/srv/bravo");
    const global = result.apps.find((a) => a.appId === "global");
    expect(global?.services).toEqual(["mailpit", "traefik"]);
    expect(global?.appRoot).toBe(join(userDataRoot, "global"));
  });

  test("discovers multiple persisted apps from provider applied-plans state", async () => {
    const isolated = await mkdtemp(join(tmpdir(), "lando-apps-list-real-path-"));
    try {
      await writeAppliedPlan(isolated, "cms", "cms", "/srv/cms", ["appserver", "database"]);
      await writeAppliedPlan(isolated, "api", "api", "/srv/api", ["web"]);
      const result = await Effect.runPromise(
        listServices({
          userDataRoot: isolated,
          userCacheRoot: isolatedCacheRoot,
        }).pipe(Effect.provide(Layer.merge(fakeConfigService(isolated), registryForUserData(isolated)))),
      );
      expect(result.apps.map((app) => app.appId).sort()).toEqual(["api", "cms"]);
      expect(result.apps.find((app) => app.appId === "cms")?.appRoot).toBe("/srv/cms");
    } finally {
      await rm(isolated, { recursive: true, force: true });
    }
  });

  test("encodes a JSON payload with the command result schema", async () => {
    const result = await Effect.runPromise(
      listServices({ userDataRoot, userCacheRoot: isolatedCacheRoot }).pipe(
        Effect.provide(Layer.merge(fakeConfigService(userDataRoot), registryForUserData(userDataRoot))),
      ),
    );
    const encoded = Schema.encodeSync(AppsListResultSchema)(result);
    expect(encoded.apps.length).toBe(3);
    expect(encoded).toEqual(result);
  });
});
