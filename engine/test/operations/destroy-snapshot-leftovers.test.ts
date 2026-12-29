import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { DataTransferError, LandofileNotFoundError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, SnapshotInfo, appIdentityKey } from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { openJournal } from "../../src/operations/accelerated-start-journal.ts";
import {
  type DestroyAppOptions,
  destroyApp,
  destroyAppAtRoot,
  destroyAppForTarget,
} from "../../src/operations/destroy.ts";
import { planDestroy, previewDestroy } from "../../src/operations/destroy-preview.ts";
import { emptySnapshots } from "./data-mover-support.ts";
import { byTag, makeHarness, plan } from "./destroy-progress-topology-support.ts";

const abandonedId = "11111111-1111-4111-8111-111111111111";
const guardedId = "22222222-2222-4222-8222-222222222222";
const guarded = [`${guardedId}.json`, `${guardedId}.tar.zst`];

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const temporary = async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "lando-leftovers-")));
  folders.push(folder);
  return folder;
};

/** A volume store and a SQLite store, each holding an uncataloged archive beside a corrupt record. */
const setup = async (root: string) => {
  const harness = makeHarness();
  folders.push(harness.userDataRoot);
  const owner = join(harness.userDataRoot, "snapshots", appIdentityKey("owner", root));
  const stores = ["database", sqliteSnapshotStore("data/site.sqlite")].map((name) => join(owner, name));
  for (const store of stores) {
    await mkdir(store, { recursive: true });
    for (const name of [`${abandonedId}.tar`, `${abandonedId}.tar.tmp-${guardedId}`, ...guarded])
      await writeFile(join(store, name), "not a readable record");
  }
  return { ...harness, remaining: () => Promise.all(stores.map(async (s) => (await readdir(s)).sort())) };
};

const noLandofile = LandofileService.of({
  discover: Effect.fail(
    new LandofileNotFoundError({ message: "No Landofile", remediation: "Run in an app folder.", cwd: "/" }),
  ),
});

type Harness = Awaited<ReturnType<typeof setup>>;
const scenarios = {
  "an applied app": async () => ({
    root: String(plan.root),
    destroy: (harness: Harness, options: DestroyAppOptions) =>
      destroyAppForTarget(options, {
        plan,
        root: plan.root,
        app: { kind: "user", id: plan.id, root: plan.root },
      }).pipe(Effect.provide(harness.layer)),
  }),
  "a folder with no Landofile or applied state": async () => {
    const root = await temporary();
    return {
      root,
      destroy: (harness: Harness, options: DestroyAppOptions) =>
        withResolvedCwd(root, destroyApp(options)).pipe(
          Effect.provideService(LandofileService, noLandofile),
          Effect.provide(harness.layer),
        ),
    };
  },
  "a provider that holds nothing for the app": async () => {
    const root = await temporary();
    return {
      root,
      destroy: (harness: Harness, options: DestroyAppOptions) =>
        withResolvedCwd(root, destroyApp({ ...options, providerId: ProviderId.make("lando") })).pipe(
          Effect.provide(harness.layer),
        ),
    };
  },
  "an app folder that is gone": async () => {
    const root = join(await temporary(), "gone");
    return {
      root,
      destroy: (harness: Harness, options: DestroyAppOptions) =>
        destroyAppAtRoot(root, options).pipe(Effect.provide(harness.layer)),
    };
  },
} as const;

test.each(Object.keys(scenarios) as Array<keyof typeof scenarios>)(
  "a snapshot purge of %s deletes uncataloged archives and keeps ones with a record",
  async (name) => {
    const { root, destroy } = await scenarios[name]();
    const harness = await setup(root);
    const result = await Effect.runPromise(destroy(harness, { purgeSnapshots: true }));
    expect(result).toMatchObject({ outcome: "destroyed", snapshotsRemoved: 0 });
    expect(await harness.remaining()).toEqual([guarded, guarded]);
    // The deletion is one task inside the pre-destroy bracket.
    expect(byTag(harness.events, "pre-destroy").map(({ app }) => app.root)).toEqual([
      AbsolutePath.make(root),
    ]);
    expect(byTag(harness.events, "post-destroy")).toMatchObject([{ outcome: "destroyed" }]);
    expect(
      byTag(harness.events, "task.complete").filter(({ taskId }) => taskId.endsWith("snapshots")),
    ).toHaveLength(1);
  },
);

test.each([
  ["a purge", { purgeSnapshots: true }, { outcome: "destroyed", snapshotsRemoved: 1 }, ["owned"]],
  ["a plain destroy", {}, { outcome: "unchanged", snapshotsRemoved: 0 }, []],
] as const)(
  "%s through a provider that holds nothing for the app handles its cataloged snapshots",
  async (_name, options, expected, removals) => {
    const root = AbsolutePath.make(await temporary());
    const snapshot = Schema.decodeUnknownSync(SnapshotInfo)({
      id: "owned",
      owner: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
      store: { app: "shop", store: "database" },
      digest: "sha256:snapshot",
      sizeBytes: 1,
      createdAt: "2026-05-15T00:00:00Z",
      format: "tar.zst",
    });
    const removed: string[] = [];
    const harness = makeHarness({
      dataMover: {
        ...emptySnapshots,
        listSnapshots: (filter) =>
          Effect.succeed(filter.ownerKey === snapshot.owner.ownerKey ? [snapshot] : []),
        removeSnapshot: (handle) => Effect.sync(() => void removed.push(handle.id)),
      },
    });
    folders.push(harness.userDataRoot);
    const result = await Effect.runPromise(
      withResolvedCwd(root, destroyApp({ ...options, providerId: ProviderId.make("lando") })).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(result).toMatchObject(expected);
    expect(removed).toEqual([...removals]);
    expect(byTag(harness.events, "pre-destroy").map(({ evidence }) => evidence)).toEqual(
      removals.length === 0 ? [] : ["snapshots"],
    );
  },
);

test("destroy without a snapshot purge keeps uncataloged archives", async () => {
  const { root, destroy } = await scenarios["an applied app"]();
  const harness = await setup(root);
  await Effect.runPromise(destroy(harness, { volumes: true }));
  for (const names of await harness.remaining()) expect(names).toContain(`${abandonedId}.tar`);
});

test("a purge outside any app still reports the missing Landofile when nothing is left over", async () => {
  const root = await temporary();
  const harness = makeHarness();
  folders.push(harness.userDataRoot);
  const failure = await Effect.runPromise(
    withResolvedCwd(root, destroyApp({ purgeSnapshots: true })).pipe(
      Effect.provideService(LandofileService, noLandofile),
      Effect.provide(harness.layer),
      Effect.flip,
    ),
  );
  expect(failure._tag).toBe("LandofileNotFoundError");
});

test("only a purge can preview an uncataloged archive without a Landofile", async () => {
  const root = AbsolutePath.make(await temporary());
  const harness = await setup(root);
  const preview = (purgeSnapshots: boolean) =>
    withResolvedCwd(root, previewDestroy(planDestroy({ kind: "app" }, { purgeSnapshots }))).pipe(
      Effect.provide(harness.layer),
    );
  expect((await Effect.runPromise(Effect.flip(preview(false))))._tag).toBe("LandofileNotFoundError");
  expect((await Effect.runPromise(preview(true))).root).toBe(root);
  for (const names of await harness.remaining()) expect(names).toContain(`${abandonedId}.tar`);
});

test("retaining snapshots does not hide a failure unrelated to reading the catalog", async () => {
  const failure = new DataTransferError({
    operation: "provider",
    message: "Provider unavailable",
    remediation: "Check the provider.",
  });
  const harness = makeHarness({
    dataMover: { ...emptySnapshots, listSnapshots: () => Effect.fail(failure) },
  });
  folders.push(harness.userDataRoot);
  const path = AbsolutePath.make(join(await temporary(), "gone"));
  const preview = previewDestroy(planDestroy({ kind: "missing", path }, {}));
  expect(await Effect.runPromise(preview.pipe(Effect.provide(harness.layer), Effect.flip))).toBe(failure);
});

test("a provider-scoped purge leaves another provider's unfinished start alone", async () => {
  const { root, destroy } = await scenarios["a provider that holds nothing for the app"]();
  const harness = await setup(root);
  const app = { kind: "user" as const, id: AppId.make("shop"), root: AbsolutePath.make(root) };
  const unfinished = {
    attemptId: "unfinished",
    appId: "shop",
    appRoot: root,
    providerId: "docker",
    engineId: "mutagen",
    mountPlanDigest: "sha256:mounts",
    phase: "preparing" as const,
    targets: [],
    sessions: [],
  };
  const journal = openJournal(app).pipe(Effect.provide(harness.layer));
  await Effect.runPromise(journal.pipe(Effect.flatMap((bucket) => bucket.set(unfinished))));
  const result = await Effect.runPromise(destroy(harness, { purgeSnapshots: true }));
  expect(result.outcome).toBe("destroyed");
  expect(await harness.remaining()).toEqual([guarded, guarded]);
  expect(await Effect.runPromise(journal.pipe(Effect.flatMap((bucket) => bucket.get)))).toEqual(unfinished);
});

test("a purge that finds its only leftover already gone reports nothing destroyed", async () => {
  const { root, destroy } = await scenarios["a provider that holds nothing for the app"]();
  const harness = await setup(root);
  const unlink = fs.unlink;
  // Another process deletes each file just before this one does.
  const raced = spyOn(fs, "unlink").mockImplementation(async (path) => {
    await unlink(path);
    return unlink(path);
  });
  try {
    const result = await Effect.runPromise(destroy(harness, { purgeSnapshots: true }));
    expect(result).toMatchObject({ outcome: "unchanged", snapshotsRemoved: 0 });
    expect(
      byTag(harness.events, "task.start").map(({ taskId }) => taskId.endsWith("host-proxy")),
    ).not.toContain(true);
  } finally {
    raced.mockRestore();
  }
  expect(await harness.remaining()).toEqual([guarded, guarded]);
});

test("a leftover that cannot be deleted fails the purge and its snapshots task", async () => {
  const { root, destroy } = await scenarios["a provider that holds nothing for the app"]();
  const harness = await setup(root);
  const refused = spyOn(fs, "unlink").mockImplementation(async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  });
  try {
    const failure = await Effect.runPromise(destroy(harness, { purgeSnapshots: true }).pipe(Effect.flip));
    expect(failure._tag).toBe("DataTransferError");
  } finally {
    refused.mockRestore();
  }
  expect(byTag(harness.events, "task.fail").some(({ taskId }) => taskId.endsWith("snapshots"))).toBe(true);
  expect(byTag(harness.events, "post-destroy")).toEqual([]);
});
