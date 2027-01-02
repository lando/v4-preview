import { expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  type LandofileLayer,
  ServiceName,
  appIdentityKey,
  normalizeAppSlug,
} from "@lando/sdk/schema";
import { type LandoEvent, StateStore } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Exit, Layer } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import type { DesiredAppTarget } from "../../src/landofile/app-resolution.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { targetStateFor } from "../workspaces/local-fixture.ts";
import { worktreePin } from "../workspaces/target-fixture.ts";
import { landofileNamed } from "./landofile-name-support.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const web = plan.services[plan.primaryService ?? ServiceName.make("web")];
if (web === undefined) throw new Error("The plan fixture has no primary service.");

const operations = {
  start: (target: DesiredAppTarget) => startApp({}, target).pipe(Effect.asVoid),
  restart: (target: DesiredAppTarget) => restartApp({}, target).pipe(Effect.asVoid),
  rebuild: (target: DesiredAppTarget) => rebuildApp({}, target).pipe(Effect.asVoid),
};
type Launch = (typeof operations)[keyof typeof operations];

let folders = 0;
const workspace = () => {
  const base = makeProcessTestDir(`lando-renamed-folder-${++folders}-`);
  const ledger = join(base, "data", "workspaces", "target.json");
  const opened: string[] = [];
  const store = Layer.effect(
    StateStore,
    Effect.map(StateStore, (disk) => ({
      ...disk,
      open: (spec) => {
        opened.push(spec.key);
        return disk.open(spec);
      },
    })),
  ).pipe(
    Layer.provide(
      DiskStateStore.layerAt(makeLandoPaths({ userDataRoot: join(base, "data"), env: {} }).roots),
    ),
  );
  const ledgerReads = () => opened.filter((key) => key === "target.json").length;
  /** This installation created a workspace in `root`. */
  const record = async (root: string) => {
    const { state, workspace } = targetStateFor(base, { state: "stopped" });
    await Effect.runPromise(
      openWorkspaceTarget.pipe(
        Effect.flatMap((target) =>
          target.set({ ...state, workspaces: [{ ...workspace, checkout: worktreePin(root) }] }),
        ),
        Effect.provide(store),
      ),
    );
    opened.length = 0;
  };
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
  /** Runs a launch of the app in `root` and returns the folder warnings it publishes. */
  const launch = async (
    root: AbsolutePath,
    options: { readonly name?: string | undefined; readonly run?: Launch; readonly fails?: boolean } = {},
  ) => {
    const { name, run = operations.start, fails = false } = options;
    const appName = name ?? basename(root);
    const app = {
      ...plan,
      id: AppId.make(normalizeAppSlug(appName, root)),
      name: appName,
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: appName },
      // This harness has no managed-file service, so an app that writes a dotenv file fails early.
      ...(fails
        ? { services: { [web.name]: { ...web, dotenv: { file: ".env", values: { A: "1" } } } } }
        : {}),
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
    const exit = await Effect.runPromiseExit(
      run(target).pipe(Effect.provide(store), Effect.provide(harness.layer)),
    );
    expect(Exit.isFailure(exit)).toBe(fails);
    return warnings;
  };
  return { folder, gone, launch, ledger, ledgerReads, record };
};

test("the first start of a folder-named app names a missing folder beside it", async () => {
  const { folder, gone, launch } = workspace();
  const before = folder("apps", "shop");
  await gone(before);
  const after = folder("apps", "store");

  expect(await launch(after)).toEqual([
    expect.objectContaining({
      body: expect.stringContaining(`${before}.`),
      context: { app: "store", missingRoots: before, missingRootCount: "1" },
    }),
  ]);
  // The folder has data of its own from now on.
  expect(await launch(after)).toEqual([]);
});

test("a missing workspace of the project beside it was not renamed", async () => {
  const { folder, gone, launch, record } = workspace();
  const missing = folder("apps", "shop.fix-cart-3f2a9c1e");
  await gone(missing, "shop-fix-cart-3f2a9c1e");
  await record(missing);

  expect(await launch(folder("apps", "store"))).toEqual([]);
});

test("a missing folder that only has a name like a workspace's is still named", async () => {
  const { folder, gone, launch, ledger, ledgerReads, record } = workspace();
  const backup = folder("apps", "shop.backup-20261231");
  const shop = folder("apps", "shop.fix-cart-3f2a9c1e");
  await gone(backup, "shop-backup-20261231");
  await gone(shop, "shop-fix-cart-3f2a9c1e");
  await record(shop);

  const named = (missingRoots: string) => [
    expect.objectContaining({ context: expect.objectContaining({ missingRoots }) }),
  ];
  expect(await launch(folder("apps", "store"))).toEqual(named(backup));
  expect(ledgerReads()).toBe(1);

  writeFileSync(ledger, "{");
  const [warning] = await launch(folder("apps", "market"));
  expect(warning).toMatchObject({ context: { missingRootCount: "2" } });
});

test("a missing folder with an ordinary name leaves the workspace record unread", async () => {
  const { folder, gone, launch, ledgerReads } = workspace();
  await gone(folder("apps", "shop"));

  expect(await launch(folder("apps", "store"))).toHaveLength(1);
  expect(ledgerReads()).toBe(0);
});

test.each(["restart", "rebuild"] as const)("a %s that starts the app first warns too", async (operation) => {
  const { folder, gone, launch } = workspace();
  await gone(folder("apps", "shop"));

  expect(await launch(folder("apps", "store"), { run: operations[operation] })).toHaveLength(1);
});

test("a first start that fails has warned already, because the next one is no longer the first", async () => {
  const { folder, gone, launch } = workspace();
  await gone(folder("apps", "shop"));
  const after = folder("apps", "store");

  expect(await launch(after, { fails: true })).toHaveLength(1);
  expect(await launch(after)).toEqual([]);
});

test("a link left at the old path counts as a missing folder", async () => {
  const { folder, gone, launch } = workspace();
  const before = folder("apps", "shop");
  await gone(before);
  const after = folder("apps", "store");
  symlinkSync(after, before);

  expect(await launch(after)).toEqual([
    expect.objectContaining({ context: expect.objectContaining({ missingRoots: before }) }),
  ]);
});

test("many missing folders are counted, not listed", async () => {
  const { folder, gone, launch } = workspace();
  for (const name of ["a", "b", "c", "d", "e"]) await gone(folder("apps", name));

  const [warning] = await launch(folder("apps", "store"));

  expect(warning).toMatchObject({
    body: expect.stringContaining(", and 2 more."),
    context: { missingRootCount: "5" },
  });
});

test.each([
  { reason: "the app sets its own name", name: "store" },
  { reason: "the missing folder's app had its own name", goneName: "legacy-shop" },
  { reason: "the missing folder was somewhere else", goneParent: "other" },
  { reason: "the other folder still exists", exists: true },
])("a first start says nothing when $reason", async ({ name, goneName, goneParent, exists }) => {
  const { folder, gone, launch } = workspace();
  const before = folder(goneParent ?? "apps", "shop");
  await gone(before, goneName);
  if (exists === true) folder("apps", "shop");

  expect(await launch(folder("apps", "store"), { name })).toEqual([]);
});
