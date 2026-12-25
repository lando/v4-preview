import { expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  type LandofileLayer,
  appIdentityKey,
  normalizeAppSlug,
} from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import type { DesiredAppTarget } from "../../src/landofile/app-resolution.ts";
import { startApp } from "../../src/operations/start.ts";
import { recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import { landofileNamed } from "./landofile-name-support.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

let folders = 0;
const workspace = () => {
  const base = makeProcessTestDir(`lando-renamed-folder-${++folders}-`);
  const store = DiskStateStore.layerAt(makeLandoPaths({ userDataRoot: join(base, "data"), env: {} }).roots);
  const folder = (...parts: string[]) => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return AbsolutePath.make(path);
  };
  /** An app that started in `root` under `name`, whose folder is then removed. */
  const gone = async (root: AbsolutePath, name = basename(root)) => {
    await Effect.runPromise(
      recordAppDataIdentity({ appRoot: root, ownerKey: appIdentityKey("owner", root) }, name).pipe(
        Effect.provide(store),
      ),
    );
    rmSync(root, { recursive: true });
  };
  /** Starts the app in `root` and returns the folder warnings it publishes. */
  const start = async (root: AbsolutePath, name?: string) => {
    const appName = name ?? basename(root);
    const app = {
      ...plan,
      id: AppId.make(normalizeAppSlug(appName, root)),
      name: appName,
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: appName },
    };
    const warnings: LandoEvent[] = [];
    const harness = makeHarness({
      plannedApp: app,
      resolveAppliedPlan: () => Effect.succeed(undefined),
      onPublish: (event) =>
        Effect.sync(() => {
          if ("code" in event && event.code === "LANDO_APP_FOLDER_RENAMED") warnings.push(event);
        }),
    });
    const target: DesiredAppTarget = {
      plan: app,
      root,
      app: { kind: "user", id: app.id, root },
      landofile: landofileNamed(root, name, "canonical" satisfies LandofileLayer, ".lando.yml"),
    };
    await Effect.runPromise(startApp({}, target).pipe(Effect.provide(store), Effect.provide(harness.layer)));
    return warnings;
  };
  return { folder, gone, start };
};

test("the first start of a folder-named app names a missing folder beside it", async () => {
  const { folder, gone, start } = workspace();
  const before = folder("apps", "shop");
  await gone(before);
  const after = folder("apps", "store");

  expect(await start(after)).toEqual([
    expect.objectContaining({
      body: expect.stringContaining(before),
      context: { app: "store", missingRoots: before },
    }),
  ]);
  // The folder has data of its own from now on.
  expect(await start(after)).toEqual([]);
});

test.each([
  { reason: "the app sets its own name", name: "store" },
  { reason: "the missing folder's app had its own name", goneName: "legacy-shop" },
  { reason: "the missing folder was somewhere else", goneParent: "other" },
  { reason: "the other folder still exists", exists: true },
])("a first start says nothing when $reason", async ({ name, goneName, goneParent, exists }) => {
  const { folder, gone, start } = workspace();
  const before = folder(goneParent ?? "apps", "shop");
  await gone(before, goneName);
  if (exists === true) folder("apps", "shop");

  expect(await start(folder("apps", "store"), name)).toEqual([]);
});
