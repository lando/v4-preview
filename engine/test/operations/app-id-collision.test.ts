import { expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { APP_ROOT_LABEL } from "@lando/container-runtime/labels";
import { appStorageActivationMember } from "@lando/container-runtime/provider-assembly";
import { reservedAppNameError } from "@lando/landofile/app-resolution";
import { loadLandofileLayers } from "@lando/landofile/service";
import { AppIdCollisionError } from "@lando/sdk/errors";
import {
  APP_SLUG_MAX_LENGTH,
  AbsolutePath,
  AppId,
  type AppPlan,
  type EngineIdentity,
  LANDO_DATA_ROOT_LABEL,
  type LandofileLayer,
  PortablePath,
  appIdentityKey,
  appliedPlanRecord,
  normalizeAppSlug,
  planAppIdentity,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import type { DesiredAppTarget } from "../../src/landofile/app-resolution.ts";
import { ForeignVolumeError } from "../../src/lifecycle/volume-location.ts";
import { withIdCollisionAdvice } from "../../src/operations/app-id-collision.ts";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { previewAppChanges } from "../../src/operations/preview-changes.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { haltAppRuntime } from "../../src/operations/stop.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { readAppDataIdentity, recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import { approvedTypeScriptFixture } from "../_support/project-typescript-approval.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { unstamped, versionedPlan } from "./data-version-support.ts";
import { landofileNamed } from "./landofile-name-support.ts";
import { changedPlan, rotationHarness, targetFor } from "./start-file-sync-rotation-support.ts";
import { harnessCapabilities, makeHarness, plan, web } from "./start-progress-topology-support.ts";
import { resetProvider } from "./storage-reset-app-support.ts";

const base = makeProcessTestDir("lando-id-collision-");
const directory = (...parts: string[]): AbsolutePath => {
  const path = join(base, ...parts);
  mkdirSync(path, { recursive: true });
  return AbsolutePath.make(path);
};
const dataRoot = directory("data");
let folders = 0;
/** A fresh parent folder, so each test's apps have their own roots. */
const workspace = () => `w${++folders}`;

const appPlan = (options: {
  readonly root: AbsolutePath;
  readonly name?: string;
  readonly dataName?: string;
  readonly dataRoot?: AbsolutePath | null;
  readonly store?: string;
}): AppPlan => {
  const name = options.name ?? "shop";
  const id = AppId.make(normalizeAppSlug(name, options.root));
  const store = options.store ?? `lando-${options.dataName ?? id}_data`;
  return makeAppPlanFixture({
    ...plan,
    id,
    name,
    slug: String(id),
    root: options.root,
    identity: {
      appRoot: options.root,
      ownerKey: appIdentityKey("owner", options.root),
      dataName: options.dataName ?? name,
      ...(options.dataRoot === null ? {} : { dataRoot: options.dataRoot ?? dataRoot }),
    },
    services: {
      [web.name]: makeServicePlanFixture({
        ...web,
        mounts: [
          {
            type: "volume",
            store,
            target: PortablePath.make("/data"),
            readOnly: false,
            origin: "service",
          },
        ],
      }),
    },
    stores: [{ name: store, kind: "data", scope: "service" }],
    primaryService: plan.primaryService,
  });
};

interface Named {
  readonly name: string | undefined;
  readonly layer?: LandofileLayer;
  readonly file?: string;
  readonly reset?: boolean;
}

const seedApp = (provider: ReturnType<typeof resetProvider>, owner: AppPlan) =>
  Effect.runPromise(Effect.scoped(provider.apply(owner, { reconcile: false })));

/** One engine that already holds `owner`, and a second app that runs an operation against it. */
const collide = async (options: {
  readonly mine: AppPlan;
  readonly owner: AppPlan;
  readonly evidence?: "containers" | "volumes";
  readonly named?: Named;
  readonly landofile?: DesiredAppTarget["landofile"];
  readonly applied?: readonly (AppPlan & { readonly engineIdentity?: EngineIdentity })[];
  readonly recordedName?: string;
  readonly source?: DesiredAppTarget["source"];
  readonly runtime?: "idle";
  readonly storageMarker?: EngineIdentity;
  readonly provider?: ReturnType<typeof resetProvider>;
}) => {
  const { mine, owner } = options;
  const provider = options.provider ?? resetProvider();
  await seedApp(provider, owner);
  if (options.evidence === "volumes")
    await Effect.runPromise(
      Effect.scoped(
        provider.bringDown(
          { app: owner.id, plan: appliedPlanRecord(owner) },
          { containers: "remove", volumes: false, purgeCaches: false, removeState: false },
        ),
      ),
    );
  const engineState = () =>
    Effect.runPromise(Effect.all([provider.list({ includeUnplanned: true }), provider.listVolumes({})]));
  const before = await engineState();
  const mutations: string[] = [];
  let listsBeforeFirstEvent = 0;
  const harness = makeHarness({
    plannedApp: mine,
    appliedPlans: (options.applied ?? []).map((entry) => appliedPlanRecord(entry)),
    resolveAppliedPlan: () => Effect.succeed(options.applied?.map((entry) => appliedPlanRecord(entry))[0]),
    apply: (wanted, applyOptions) => {
      mutations.push(`apply ${wanted.id}`);
      return provider.apply(wanted, applyOptions);
    },
    inspect: provider.inspect,
    locateVolume: provider.locateVolume,
    listVolumes: provider.listVolumes,
    onBuild: () => mutations.push("build"),
    onBuildApp: () => mutations.push("build app"),
    onStop: () => mutations.push("stop"),
    onDestroy: (target) => mutations.push(`destroy ${target.app}`),
    onRemoveRoutes: () => mutations.push("remove routes"),
    onPublish: (event) => Effect.sync(() => void mutations.push(event._tag)),
    providerOverrides: {
      ...(options.runtime === undefined ? {} : { getStatus: Effect.succeed({ state: options.runtime }) }),
      ...(options.storageMarker === undefined
        ? {}
        : {
            readEngineIdentity: Effect.succeed(options.storageMarker),
            ...appStorageActivationMember((_plan, body) =>
              Effect.sync(() => mutations.push("initialize storage")).pipe(Effect.andThen(body)),
            ),
          }),
      list: (filter) => {
        if (mutations.length === 0) listsBeforeFirstEvent += 1;
        return provider.list(filter);
      },
      capabilities: { ...harnessCapabilities, artifactPull: true },
      pullArtifact: (spec) => {
        if (spec.policy !== "never") mutations.push(`pull ${spec.ref}`);
        return provider.pullArtifact(spec);
      },
    },
  });
  const run = <A, E>(
    effect: Effect.Effect<A, E, import("effect").Layer.Success<(typeof harness)["layer"]>>,
  ): Promise<A> => Effect.runPromise(effect.pipe(Effect.provide(harness.layer)));
  if (options.recordedName !== undefined)
    await run(recordAppDataIdentity(planAppIdentity(mine), options.recordedName));
  const landofile =
    options.landofile ??
    (options.named === undefined
      ? undefined
      : landofileNamed(
          mine.root,
          options.named.name,
          options.named.layer ?? "canonical",
          options.named.file ?? ".lando.yml",
          options.named.reset,
        ));
  const target: DesiredAppTarget = {
    plan: mine,
    root: mine.root,
    app: { kind: "user", id: mine.id, root: mine.root },
    ...(landofile === undefined ? {} : { landofile }),
    ...(options.source === undefined ? {} : { source: options.source }),
  };
  return {
    target,
    run,
    mutations,
    listsBeforeFirstEvent: () => listsBeforeFirstEvent,
    before,
    engineState,
    refuse: async () => {
      const error = await run(Effect.flip(startApp({}, target)));
      if (!(error instanceof AppIdCollisionError)) throw error;
      return error;
    },
    dataIdentity: () => run(readAppDataIdentity(planAppIdentity(mine))),
  };
};

const operations = {
  start: (target: DesiredAppTarget) => startApp({}, target),
  "start --service": (target: DesiredAppTarget) => startApp({ services: [web.name] }, target),
  restart: (target: DesiredAppTarget) => restartApp({}, target),
  "restart --service": (target: DesiredAppTarget) => restartApp({ services: [web.name] }, target),
  rebuild: (target: DesiredAppTarget) => rebuildApp({}, target),
  "rebuild --service": (target: DesiredAppTarget) => rebuildApp({ services: [web.name] }, target),
};
type Operation = keyof typeof operations;

test.each(
  (Object.keys(operations) as Operation[]).flatMap((operation) =>
    (["containers", "volumes"] as const).map((evidence) => ({ operation, evidence })),
  ),
)("$operation refuses a name another app's $evidence hold and changes nothing", async (row) => {
  const parent = workspace();
  const owner = appPlan({ root: directory(parent, "shop") });
  const mine = appPlan({ root: directory(parent, "shop-feature") });
  const app = await collide({ mine, owner, evidence: row.evidence, named: { name: "shop" } });

  const error = await app.run(Effect.flip(operations[row.operation](app.target)));

  expect(error).toBeInstanceOf(AppIdCollisionError);
  expect(error).toMatchObject({
    appId: "shop",
    appRoot: mine.root,
    ownerRoot: owner.root,
    resource: row.evidence === "containers" ? "container" : "volume",
    suggested: "shop-feature",
  });
  expect(error).not.toHaveProperty("ownerDataRoot");
  expect(app.mutations).toEqual([]);
  expect(await app.engineState()).toEqual(app.before);
  expect(await app.dataIdentity()).toBeNull();
});

test.each(Object.keys(operations) as Operation[])(
  "%s refuses a taken name before it downloads a database image",
  async (operation) => {
    const parent = workspace();
    const owner = appPlan({ root: directory(parent, "shop") });
    const mine = appPlan({ root: directory(parent, "shop-feature") });
    const database = unstamped(versionedPlan(mine, web, "11.8"));
    const app = await collide({ mine: database, owner, named: { name: "shop" } });

    const error = await app.run(Effect.flip(operations[operation](app.target)));

    expect(error).toBeInstanceOf(AppIdCollisionError);
    expect(app.mutations).toEqual([]);
  },
);

test.each(
  (["start", "restart", "rebuild"] as const).flatMap((operation) =>
    (["containers", "volumes"] as const).flatMap((evidence) =>
      [false, true].map((scoped) => ({ operation, evidence, scoped })),
    ),
  ),
)(
  "a dry run of $operation gives the refusal of the real command for $evidence (one service: $scoped)",
  async ({ operation, evidence, scoped }) => {
    const parent = workspace();
    const owner = appPlan({ root: directory(parent, "shop") });
    const mine = appPlan({ root: directory(parent, "shop-feature") });
    const app = await collide({ mine, owner, evidence, named: { name: "shop" } });
    const services = scoped ? { services: [web.name] } : {};

    const previewed = await app.run(Effect.flip(previewAppChanges({ operation, ...services }, app.target)));

    expect(previewed).toBeInstanceOf(AppIdCollisionError);
    expect(app.mutations).toEqual([]);
    expect(await app.dataIdentity()).toBeNull();
    const real = await app.run(
      Effect.flip(operations[scoped ? (`${operation} --service` as const) : operation](app.target)),
    );
    expect(previewed).toEqual(real as typeof previewed);
  },
);

test("a dry run without a running runtime refuses a name Lando recorded for another folder", async () => {
  const parent = workspace();
  const owner = appPlan({ root: directory(parent, "shop") });
  const app = await collide({
    owner,
    mine: appPlan({ root: directory(parent, "shop-feature") }),
    applied: [owner],
    named: { name: "shop" },
    runtime: "idle",
  });

  const error = await app.run(Effect.flip(previewAppChanges({ operation: "start" }, app.target)));

  expect(error).toMatchObject({
    _tag: "AppIdCollisionError",
    ownerRoot: owner.root,
    suggested: "shop-feature",
  });
  // A dry run never asks an idle runtime for its containers, because that can start it.
  expect(app.listsBeforeFirstEvent()).toBe(0);
});

test("a storage reset of a taken name is refused before anything is removed", async () => {
  const parent = workspace();
  const app = await collide({
    owner: appPlan({ root: directory(parent, "shop") }),
    mine: appPlan({ root: directory(parent, "shop-feature") }),
  });

  const error = await app.run(
    Effect.flip(resetAppStorage({ services: [web.name], scope: { kind: "service" } }, app.target)),
  );

  expect(error).toBeInstanceOf(AppIdCollisionError);
  expect(app.mutations).toEqual([]);
  expect(await app.engineState()).toEqual(app.before);
});

const recoveryCommands = ({ remediation }: AppIdCollisionError) =>
  [...remediation.matchAll(/`(lando [^`]+)`/gu)].map(([, command]) => command);

const setLocalName = (name: string) => `lando app:config set name ${name} --local`;

test("the error identifies the owner and gives a command that sets the checkout's name", async () => {
  const parent = workspace();
  const owner = appPlan({ root: directory(parent, "shop") });
  const mine = appPlan({ root: directory(parent, "shop-feature") });

  const containers = await (await collide({ mine, owner, named: { name: "shop" } })).refuse();
  expect(containers.message).toBe(`The app name "shop" is already used by the app in ${owner.root}.`);
  expect(recoveryCommands(containers)).toEqual([setLocalName("shop-feature"), "lando start"]);

  const volumes = await (
    await collide({ mine, owner, evidence: "volumes", named: { name: "shop" } })
  ).refuse();
  expect(volumes.message).toBe(
    `The app in ${owner.root} already keeps its data under the name "shop", which this app would use too.`,
  );
  expect(recoveryCommands(volumes)).toEqual([setLocalName("shop-feature"), "lando start"]);
});

test("a canonical TypeScript source does not prevent changing the checkout's local YAML name", async () => {
  const parent = workspace();
  const mine = appPlan({ root: directory(parent, "shop-feature") });
  writeFileSync(join(mine.root, ".lando.ts"), 'export default { name: "shop" };\n');
  const app = await collide({
    mine,
    owner: appPlan({ root: directory(parent, "shop") }),
    named: { name: "shop", file: ".lando.ts" },
  });

  expect(recoveryCommands(await app.refuse())).toEqual([setLocalName("shop-feature"), "lando start"]);
});

test("an unnamed app is told its name came from its folder", async () => {
  const parent = workspace();
  const app = await collide({
    owner: appPlan({ root: directory(parent, "one", "shop") }),
    mine: appPlan({ root: directory(parent, "two", "shop") }),
    named: { name: undefined },
  });

  const error = await app.refuse();

  expect(error.message).toEndWith("This app has no `name:`, so it uses its folder's name.");
  expect(error.suggested).toBe("two-shop");
});

test.each([
  { name: "shop", layer: "user", file: ".lando.user.yml", line: "name: shop-feature" },
  { name: "shop", layer: "local", file: ".lando.local.ts", line: 'name: "shop-feature",' },
  // A `name: !reset` leaves the app unnamed but keeps the key, and a second key would not load.
  { name: undefined, reset: true, layer: "user", file: ".lando.user.yml", line: "name: shop-feature" },
  {
    name: undefined,
    reset: true,
    layer: "canonical",
    file: "ci.yml",
    passed: true,
    line: "name: shop-feature",
  },
  { name: "shop", layer: "canonical", file: "stdin", passed: "inline", line: "name: shop-feature" },
] as const)(
  "a `name:` key in $file is changed there (authored: $name)",
  async ({ line, name, layer, file, ...row }) => {
    const parent = workspace();
    const app = await collide({
      owner: appPlan({ root: directory(parent, "shop") }),
      mine: appPlan({ root: directory(parent, "shop-feature") }),
      named: { name, layer, file, reset: "reset" in row },
      ...("passed" in row
        ? { source: row.passed === "inline" ? { kind: "inline" } : { kind: "file", name: file } }
        : {}),
    });

    const error = await app.refuse();
    expect(recoveryCommands(error)).toEqual("passed" in row ? [] : ["lando start"]);
    expect(error.suggested).toBe("shop-feature");
    const target = layer === "user" ? join(app.target.root, file) : file;
    expect(error.recovery).toEqual({
      kind: "rename",
      rename: { kind: "manual", file: file === "stdin" ? null : target, line },
    });
    expect(error.remediation).toContain(file);
    expect(error.remediation.split("\n").at(-1)).toBe(line);
  },
);

test.each([
  { scenario: "existing name", content: "name: shop\n", localCommand: true },
  { scenario: "missing owner", content: "name: shop\n", localCommand: true, missingOwner: true },
  { scenario: "name reset", content: "name: !reset null\n", localCommand: false },
  { scenario: "name override", content: "name: !override shop\n", localCommand: false },
  { scenario: "anchored name", content: "name: &shop shop\n", localCommand: false },
  { scenario: "template", content: "template: lando\nname: shop\n", localCommand: false },
])("local YAML ($scenario) offers local command: $localCommand", async (row) => {
  const parent = workspace();
  // Both folders normalize to shop, including when the local layer resets name to the folder.
  const mine = appPlan({ root: directory(parent, "feature", "shop") });
  const canonical = join(mine.root, ".lando.yml");
  const local = join(mine.root, ".lando.local.yml");
  writeFileSync(canonical, "name: shop\n");
  writeFileSync(local, row.content);
  const landofile = await Effect.runPromise(loadLandofileLayers(mine.root, canonical));
  const ownerRoot = row.missingOwner
    ? AbsolutePath.make(join(base, parent, "shop"))
    : directory(parent, "shop");
  const owner = appPlan({ root: ownerRoot });
  const app = await collide({ owner, mine, landofile });

  const error = await app.refuse();
  expect(error.suggested).toBe(row.missingOwner ? undefined : "feature-shop");
  const rename = row.localCommand
    ? {
        kind: "command",
        cwd: mine.root,
        argv: ["lando", "app:config", "set", "name", "feature-shop", "--local"],
      }
    : { kind: "manual", file: ".lando.local.yml", line: "name: feature-shop" };
  expect(error.recovery).toMatchObject(
    row.missingOwner ? { kind: "restore-folder", renameIfDifferentApp: rename } : { kind: "rename", rename },
  );
  expect(recoveryCommands(error)).toEqual([
    ...(row.localCommand ? [setLocalName("feature-shop")] : []),
    "lando start",
    ...(row.missingOwner ? [`lando destroy --root ${owner.root} --volumes`, "lando start"] : []),
  ]);
  if (!row.localCommand) {
    expect(error.remediation).toContain(".lando.local.yml");
    expect(error.remediation.split("\n").at(-1)).toBe("name: feature-shop");
  }
});

test.each([".lando.local.yml", ".lando.user.yml"])(
  "an unnamed app whose only layer is %s gets the local YAML command",
  async (file) => {
    const parent = workspace();
    const mine = appPlan({ root: directory(parent, "feature", "shop") });
    const path = join(mine.root, file);
    writeFileSync(path, "services: {}\n");
    const landofile = await Effect.runPromise(loadLandofileLayers(mine.root, path));
    const app = await collide({ mine, owner: appPlan({ root: directory(parent, "shop") }), landofile });

    const error = await app.refuse();
    expect(error.suggested).toBe("feature-shop");
    expect(recoveryCommands(error)).toEqual([setLocalName("feature-shop"), "lando start"]);
  },
);

test("an unnamed app whose only layer is local TypeScript gets a TypeScript edit", async () => {
  const parent = workspace();
  const mine = appPlan({ root: directory(parent, "feature", "shop") });
  const file = ".lando.local.ts";
  writeFileSync(join(mine.root, file), "export default { services: {} };\n");
  const app = await collide({
    mine,
    owner: appPlan({ root: directory(parent, "shop") }),
    named: { name: undefined, layer: "local", file },
  });

  const error = await app.refuse();
  expect(error.suggested).toBe("feature-shop");
  expect(recoveryCommands(error)).toEqual(["lando start"]);
  expect(error.remediation).toContain(file);
  expect(error.remediation.split("\n").at(-1)).toBe('name: "feature-shop",');
});

test.each([
  { ext: "ts", content: 'export default { name: "shop" };\n', line: 'name: "shop-feature",' },
  { ext: "yml", content: "name: shop\n", line: "name: shop-feature" },
])("a loaded .$ext local Landofile symlink gets a manual name edit", async ({ ext, content, line }) => {
  const parent = workspace();
  const mine = appPlan({ root: directory(parent, "shop-feature") });
  const canonical = join(mine.root, ".lando.yml");
  const file = `.lando.local.${ext}`;
  const linked = join(mine.root, `shared.${ext}`);
  writeFileSync(canonical, "name: not-shop\n");
  writeFileSync(linked, content);
  symlinkSync(linked, join(mine.root, file));
  const landofile = await Effect.runPromise(
    loadLandofileLayers(mine.root, canonical).pipe(Effect.provide(approvedTypeScriptFixture(mine.root))),
  );
  expect(landofile.document.name).toBe("shop");
  const app = await collide({ owner: appPlan({ root: directory(parent, "shop") }), mine, landofile });

  const error = await app.refuse();
  expect(recoveryCommands(error)).toEqual(["lando start"]);
  expect(error.recovery).toEqual({ kind: "rename", rename: { kind: "manual", file, line } });
  expect(error.remediation.split("\n").at(-1)).toBe(line);
});

test.each(["ts", "yml"])("a dangling .$ext local Landofile symlink gets no edit", async (ext) => {
  const parent = workspace();
  const mine = appPlan({ root: directory(parent, "shop-feature") });
  const canonical = join(mine.root, ".lando.yml");
  writeFileSync(canonical, "name: shop\n");
  const file = `.lando.local.${ext}`;
  symlinkSync(`gone.${ext}`, join(mine.root, file));
  const landofile = await Effect.runPromise(loadLandofileLayers(mine.root, canonical));
  const app = await collide({
    owner: appPlan({ root: directory(parent, "shop") }),
    mine,
    landofile,
  });

  const error = await app.refuse();
  expect(recoveryCommands(error)).toEqual(["lando start"]);
  expect(error.recovery).toEqual({
    kind: "rename",
    rename: { kind: "check-file", file, reason: "symlink", name: "shop-feature" },
  });
  expect(error.remediation).not.toContain("\nname:");
});

test.each([
  { removed: "target", reason: "symlink" },
  { removed: "link", reason: "inaccessible" },
])("removing the $removed after loading local TypeScript gets no edit", async ({ removed, reason }) => {
  const parent = workspace();
  const mine = appPlan({ root: directory(parent, "shop-feature") });
  const canonical = join(mine.root, ".lando.yml");
  const file = ".lando.local.ts";
  const local = join(mine.root, file);
  const linked = join(mine.root, "shared.ts");
  writeFileSync(canonical, "name: not-shop\n");
  writeFileSync(linked, 'export default { name: "shop" };\n');
  symlinkSync(linked, local);
  const landofile = await Effect.runPromise(
    loadLandofileLayers(mine.root, canonical).pipe(Effect.provide(approvedTypeScriptFixture(mine.root))),
  );
  rmSync(removed === "target" ? linked : local);
  const app = await collide({ owner: appPlan({ root: directory(parent, "shop") }), mine, landofile });

  const error = await app.refuse();
  expect(recoveryCommands(error)).toEqual(["lando start"]);
  expect(error.recovery).toEqual({
    kind: "rename",
    rename: { kind: "check-file", file, reason, name: "shop-feature" },
  });
});

test("a store two differently named apps share gets advice about the store only", async () => {
  const parent = workspace();
  const owner = appPlan({ root: directory(parent, "shop"), store: "shared" });
  const mine = appPlan({ root: directory(parent, "blog"), name: "blog", store: "shared" });
  const provider = resetProvider();
  const app = await collide({
    mine,
    owner,
    evidence: "volumes",
    // An authored store name is the engine's volume name, whichever app asks for it.
    provider: { ...provider, locateVolume: (ref) => provider.locateVolume({ ...ref, app: owner.id }) },
  });

  const error = await app.run(Effect.flip(startApp({}, app.target)));

  expect(error).toMatchObject({
    _tag: "VolumeOperationError",
    store: "shared",
    message: `Volume shared belongs to the app at ${owner.root}, not ${mine.root}.`,
    remediation:
      "Give that volume a different `store:` in this app's Landofile, then run `lando start` again.",
  });
  expect(app.mutations).toEqual([]);
});

test.each(["containers", "volumes"] as const)(
  "another data root's %s are named with that data root while it exists",
  async (evidence) => {
    const parent = workspace();
    const other = directory(parent, "other-data");
    const owner = appPlan({ root: directory(parent, "shop"), dataRoot: other });
    const mine = appPlan({ root: directory(parent, "shop-feature") });

    const reachable = await (await collide({ mine, owner, evidence })).refuse();
    expect(reachable).toMatchObject({ ownerRoot: owner.root, ownerDataRoot: other });
    expect(reachable.recovery).toMatchObject({ kind: "rename", manageOwnerWithDataRoot: other });
    expect(reachable.message).toEndWith(
      `That app belongs to another Lando installation, with data root ${other}.`,
    );
    expect(recoveryCommands(reachable)).toEqual([setLocalName("shop-feature"), "lando start"]);
    expect(reachable.remediation).toContain(`LANDO_USER_DATA_ROOT=${other}`);

    rmSync(other, { recursive: true });
    const gone = await (await collide({ mine, owner, evidence })).refuse();
    expect(gone.ownerDataRoot).toBe(other);
    expect(gone.recovery).not.toHaveProperty("manageOwnerWithDataRoot");
    expect(recoveryCommands(gone)).toEqual([setLocalName("shop-feature"), "lando start"]);
    expect(gone.remediation).not.toContain(`LANDO_USER_DATA_ROOT=${other}`);
  },
);

test.each(["containers", "volumes"] as const)(
  "the same folder started from another data root says so for its %s",
  async (evidence) => {
    const parent = workspace();
    const other = directory(parent, "other-data");
    const root = directory(parent, "shop");
    const app = await collide({
      owner: appPlan({ root, dataRoot: other }),
      mine: appPlan({ root }),
      evidence,
    });

    const error = await app.refuse();

    expect(error).toMatchObject({ appRoot: root, ownerRoot: root, ownerDataRoot: other });
    expect(error.recovery).toEqual({
      kind: "other-installation",
      requiresChoice: true,
      cleanup: { kind: "destroy-app", root, dataRoot: other, dataLoss: true },
    });
    expect(error.message).toBe(
      `This folder's app "shop" already has ${evidence} from another Lando installation, with data root ${other}.`,
    );
    // Both installations read this folder's Landofile, so a new name would only move the collision.
    expect(error).not.toHaveProperty("suggested");
    expect(error.remediation).toBe(
      `To use that installation, run \`lando start\` with LANDO_USER_DATA_ROOT=${other} set.\nTo run this folder's app here instead, first run \`lando destroy\` with LANDO_USER_DATA_ROOT=${other} set, which deletes its data. Then run \`lando start\` again.`,
    );

    rmSync(other, { recursive: true });
    expect(await app.refuse()).toMatchObject({ suggested: `${parent}-shop` });
  },
);

test("a missing owner folder offers moving it back, then a new name, then deleting its leftovers", async () => {
  const parent = workspace();
  const other = directory(parent, "other-data");
  const ownerRoot = directory(parent, "old shop");
  const mine = appPlan({ root: directory(parent, "shop") });
  rmSync(ownerRoot, { recursive: true });
  const commands = [
    setLocalName(`${parent}-shop`),
    "lando start",
    `lando destroy --root '${ownerRoot}' --volumes`,
    "lando start",
  ];

  const here = await (await collide({ mine, owner: appPlan({ root: ownerRoot }) })).refuse();
  expect(recoveryCommands(here)).toEqual(commands);
  expect(here.remediation).toStartWith(
    "That folder no longer exists. If you moved or renamed this app's folder, or its drive is not mounted, put it back to keep its data.",
  );
  expect(here.remediation).toContain("including its data");
  // A new name is wrong for an app that moved, so no caller should apply one without choosing.
  expect(here).not.toHaveProperty("suggested");

  const elsewhere = await (
    await collide({ mine, owner: appPlan({ root: ownerRoot, dataRoot: other }) })
  ).refuse();
  expect(recoveryCommands(elsewhere)).toEqual(commands);
  expect(elsewhere.remediation).toContain(`LANDO_USER_DATA_ROOT=${other}`);
  expect(elsewhere.remediation).toContain("including its data");
  expect(elsewhere).not.toHaveProperty("suggested");
  expect(elsewhere.recovery).toMatchObject({
    kind: "restore-folder",
    cleanup: { kind: "destroy-missing-app", root: ownerRoot, dataRoot: other, dataLoss: true },
  });

  // Nothing can reach that app's records any more, so only a new name is left.
  rmSync(other, { recursive: true });
  const unreachable = await (
    await collide({ mine, owner: appPlan({ root: ownerRoot, dataRoot: other }) })
  ).refuse();
  expect(recoveryCommands(unreachable)).toEqual([setLocalName(`${parent}-shop`), "lando start"]);
  expect(unreachable.recovery).toMatchObject({ kind: "rename" });
});

test("an app folder that moved and left a link behind is not a different app", async () => {
  const parent = workspace();
  const before = directory(parent, "old");
  const after = directory(parent, "shop");
  rmSync(before, { recursive: true });
  symlinkSync(after, before);

  const error = await (
    await collide({ owner: appPlan({ root: before }), mine: appPlan({ root: after }) })
  ).refuse();

  expect(error).not.toHaveProperty("suggested");
  expect(error.recovery).toMatchObject({ kind: "restore-folder", resolvesTo: after, requiresChoice: true });
  expect(recoveryCommands(error)).toEqual([
    setLocalName(`${parent}-shop`),
    "lando start",
    `lando destroy --root ${before} --volumes`,
    "lando start",
  ]);
  expect(error.remediation).toStartWith(
    `That path now leads to ${after}. If you moved or renamed this app's folder, put it back, in place of any link you left there, to keep its data.`,
  );
  expect(error.remediation).toContain("including its data");
});

test("a missing owner does not offer even a conditional rename for pinned data", async () => {
  const parent = workspace();
  const root = AbsolutePath.make(join(base, parent, "missing"));
  const app = await collide({
    owner: appPlan({ root }),
    mine: appPlan({ root: directory(parent, "shop") }),
    evidence: "volumes",
    recordedName: "shop",
  });

  const error = await app.refuse();
  expect(error).not.toHaveProperty("suggested");
  expect(error.recovery).toEqual({
    kind: "restore-folder",
    requiresChoice: true,
    cleanup: { kind: "destroy-missing-app", root, dataLoss: true },
  });
});

test("a folder whose data keeps the taken name is told that renaming cannot help", async () => {
  const parent = workspace();
  const owner = appPlan({ root: directory(parent, "shop") });
  const root = directory(parent, "blog");
  const cannotHelp =
    "Renaming this app can't help, because this folder's data keeps the name \"shop\". Run `lando destroy --volumes` in this folder, which deletes this app's data and forgets that name. ";

  const renamed = await collide({
    owner,
    mine: appPlan({ root, name: "blog", dataName: "shop" }),
    evidence: "volumes",
    recordedName: "shop",
  });
  const error = await renamed.refuse();
  expect(error).toMatchObject({ appId: "shop", resource: "volume" });
  expect(error).not.toHaveProperty("suggested");
  expect(error.recovery).toEqual({
    kind: "pinned-data",
    requiresChoice: true,
    cleanup: { kind: "destroy-volumes", root, dataLoss: true },
  });
  expect(error.remediation).toBe(`${cannotHelp}Then run \`lando start\` again.`);

  const same = await collide({
    owner,
    mine: appPlan({ root }),
    evidence: "volumes",
    recordedName: "shop",
  });
  const sameError = await same.refuse();
  expect(sameError).not.toHaveProperty("suggested");
  expect(sameError.recovery).toEqual({
    kind: "pinned-data",
    requiresChoice: true,
    cleanup: {
      kind: "destroy-volumes",
      root,
      dataLoss: true,
      thenRename: {
        kind: "command",
        cwd: root,
        argv: ["lando", "app:config", "set", "name", "blog", "--local"],
      },
    },
  });
  expect(sameError.remediation).toStartWith(cannotHelp);
  expect(recoveryCommands(sameError)).toEqual([
    "lando destroy --volumes",
    setLocalName("blog"),
    "lando start",
  ]);
});

test("destroying with --volumes forgets the pinned name and leaves the other app's volume", async () => {
  const parent = workspace();
  const app = await collide({
    owner: appPlan({ root: directory(parent, "shop") }),
    mine: appPlan({ root: directory(parent, "blog"), name: "blog", dataName: "shop" }),
    evidence: "volumes",
    recordedName: "shop",
    named: { name: "blog" },
  });

  await app.run(destroyAppForTarget({ volumes: true, yes: true }, app.target));

  expect(await app.dataIdentity()).toBeNull();
  expect(await app.engineState()).toEqual(app.before);
});

test("a pinned name held from another data root is resolved there or by removing the volume", async () => {
  const parent = workspace();
  const other = directory(parent, "other-data");
  const root = directory(parent, "shop");
  const row = {
    owner: appPlan({ root, dataRoot: other }),
    mine: appPlan({ root }),
    evidence: "volumes",
    recordedName: "shop",
  } as const;

  const reachable = await (await collide(row)).refuse();
  expect(reachable).not.toHaveProperty("suggested");
  expect(reachable.remediation).toBe(
    `To use that installation, run \`lando start\` with LANDO_USER_DATA_ROOT=${other} set.\nTo run this folder's app here instead, first run \`lando destroy\` with LANDO_USER_DATA_ROOT=${other} set, which deletes its data. Then run \`lando start\` again.`,
  );

  rmSync(other, { recursive: true });
  const gone = await (await collide(row)).refuse();
  expect(gone.recovery).toEqual({
    kind: "pinned-data",
    requiresChoice: true,
    cleanup: { kind: "remove-volume", volume: "lando-shop_data", dataLoss: true },
  });
  expect(gone.remediation).toEndWith(
    "Remove the volume lando-shop_data with your container engine, which deletes its data. Then run `lando start` again.",
  );
});

test.each([APP_ROOT_LABEL, LANDO_DATA_ROOT_LABEL])(
  "a container without its %s label does not count as another app's",
  async (missing) => {
    const parent = workspace();
    const root = directory(parent, "shop");
    // Without the app root nothing proves another folder; without the data root nothing proves another installation.
    const owner = appPlan({ root: missing === APP_ROOT_LABEL ? directory(parent, "other") : root });
    const provider = resetProvider();
    const app = await collide({
      owner,
      mine: appPlan({ root }),
      provider: {
        ...provider,
        list: (filter) =>
          provider.list(filter).pipe(
            Effect.map((rows) =>
              rows.map(({ labels, ...row }) => ({
                ...row,
                labels: Object.fromEntries(
                  Object.entries(labels ?? {}).filter(([label]) => label !== missing),
                ),
              })),
            ),
          ),
        locateVolume: (ref) => provider.locateVolume({ ...ref, store: "free" }),
      },
    });

    await app.run(startApp({}, app.target));

    expect(app.mutations).toContain("apply shop");
  },
);

test("a volume without a data-root label keeps the plain ownership refusal", async () => {
  const parent = workspace();
  const root = directory(parent, "shop");
  const app = await collide({
    owner: appPlan({ root, dataRoot: null }),
    mine: appPlan({ root }),
    evidence: "volumes",
  });

  const error = await app.run(Effect.flip(startApp({}, app.target)));

  expect(error).toMatchObject({
    _tag: "VolumeOperationError",
    message: "Cannot verify which Lando installation owns volume lando-shop_data.",
  });
});

test("a start with this app's own record asks the engine for no extra container list", async () => {
  const mine = appPlan({ root: directory(workspace(), "shop") });
  const warm = await collide({ mine, owner: mine, applied: [mine] });
  const cold = await collide({ mine, owner: mine });

  await warm.run(startApp({}, warm.target));
  await cold.run(startApp({}, cold.target));

  expect(warm.mutations).toContain("apply shop");
  expect(warm.listsBeforeFirstEvent()).toBe(0);
  expect(cold.listsBeforeFirstEvent()).toBe(1);
});

test.each(["ordinary", "marker-reading"] as const)(
  "an app keeps its recorded name after its containers are gone on a %s provider",
  async (providerKind) => {
    const parent = workspace();
    const owner = appPlan({ root: directory(parent, "shop"), store: "elsewhere" });
    const provider = resetProvider();
    const storageMarker =
      providerKind === "marker-reading" ? podmanStorage("unix:///podman.sock").identity : undefined;
    const recorded = storageMarker === undefined ? owner : { ...owner, engineIdentity: storageMarker };
    const app = await collide({
      owner,
      mine: appPlan({ root: directory(parent, "shop-feature") }),
      applied: [recorded],
      provider: { ...provider, list: () => Effect.succeed([]) },
      ...(storageMarker === undefined ? {} : { storageMarker }),
    });

    const error = await app.run(Effect.flip(startApp({}, app.target)));

    expect(error).toMatchObject({
      _tag: "AppIdCollisionError",
      ownerRoot: owner.root,
      resource: "container",
      suggested: "shop-feature",
    });
    expect(app.mutations).toEqual([]);
    expect(await app.engineState()).toEqual(app.before);
    expect(await app.dataIdentity()).toBeNull();
  },
);

test("a container that is removed while Lando looks does not hold the name", async () => {
  const parent = workspace();
  const provider = resetProvider();
  const app = await collide({
    owner: appPlan({ root: directory(parent, "shop"), store: "elsewhere" }),
    mine: appPlan({ root: directory(parent, "shop-feature") }),
    provider: {
      ...provider,
      list: (filter) =>
        provider
          .list(filter)
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ ...row, publications: { status: "missing" as const } })),
            ),
          ),
    },
  });

  await app.run(startApp({}, app.target));

  expect(app.mutations).toContain("apply shop");
});

const longFolder = "a".repeat(70);
const suffixOf = (root: string) => appIdentityKey("owner", root).slice(0, 8);
test.each([
  { mine: ["Shop Feature"], taken: "shop", expected: () => "shop-feature" },
  { mine: ["two", "shop"], taken: "shop", expected: () => "two-shop" },
  { mine: ["2024"], taken: "shop", expected: () => "2024" },
  { mine: ["global"], taken: "shop", expected: (root: string) => `global-${suffixOf(root)}` },
  {
    mine: ["scratch-shop-abc123"],
    taken: "shop",
    expected: (root: string) => `scratch-shop-abc123-${suffixOf(root)}`,
  },
  {
    mine: [longFolder],
    taken: "shop",
    expected: (root: string) => `${"a".repeat(48)}-${suffixOf(root)}`,
  },
  {
    mine: ["b", longFolder],
    taken: longFolder,
    expected: (root: string) => `b-${"a".repeat(46)}-${suffixOf(root)}`,
  },
])("folder $mine is offered a usable name when $taken is taken", async ({ mine, taken, expected }) => {
  const parent = workspace();
  const root = directory(parent, ...mine);
  const app = await collide({
    owner: appPlan({ root: directory(parent, "owner"), name: taken }),
    mine: appPlan({ root, name: taken }),
  });

  const error = await app.refuse();

  expect(error.suggested).toBe(expected(root));
  expect(recoveryCommands(error)).toEqual([setLocalName(expected(root)), "lando start"]);
  const { suggested } = error;
  if (suggested === undefined) throw new Error(`No name suggested for ${basename(root)}`);
  // A name that Lando normalizes would not be the app id the person then sees.
  expect(normalizeAppSlug(suggested, root)).toBe(suggested);
  expect(suggested.length).toBeLessThanOrEqual(57);
});

test.each(["containers", "volumes"] as const)(
  "the suggested name is not one that a third app's %s hold",
  async (evidence) => {
    const parent = workspace();
    const provider = resetProvider();
    const third = appPlan({ root: directory(parent, "other", "feature"), name: "feature" });
    await seedApp(provider, third);
    if (evidence === "volumes")
      await Effect.runPromise(
        Effect.scoped(
          provider.bringDown(
            { app: third.id, plan: appliedPlanRecord(third) },
            { containers: "remove", volumes: false, purgeCaches: false, removeState: false },
          ),
        ),
      );
    const app = await collide({
      provider,
      owner: appPlan({ root: directory(parent, "shop") }),
      mine: appPlan({ root: directory(parent, "mine", "feature") }),
      named: { name: "shop" },
    });

    expect((await app.refuse()).suggested).toBe("mine-feature");
  },
);

test.each([
  { folder: "global", stem: "global" },
  { folder: longFolder, stem: "a".repeat(48) },
])("a taken root-suffixed name for $folder is not offered", async ({ folder, stem }) => {
  const parent = workspace();
  const root = directory(parent, folder);
  const occupied = `${stem}-${suffixOf(root)}`;
  const provider = resetProvider();
  await seedApp(provider, appPlan({ root: directory(parent, "other"), name: occupied }));
  const next = `${occupied}-2`;
  if (folder === "global") await seedApp(provider, appPlan({ root: directory(parent, "next"), name: next }));
  const app = await collide({
    provider,
    owner: appPlan({ root: directory(parent, "shop") }),
    mine: appPlan({ root }),
  });

  const error = await app.refuse();

  const { suggested } = error;
  if (suggested === undefined) throw new Error(`No name suggested for ${folder}`);
  expect(suggested).not.toBe(occupied);
  if (folder === "global") expect(suggested).not.toBe(next);
  expect(suggested).not.toBe("shop");
  expect(suggested.length).toBeLessThanOrEqual(APP_SLUG_MAX_LENGTH);
  expect(normalizeAppSlug(suggested, root)).toBe(suggested);
  expect(reservedAppNameError(suggested)).toBeUndefined();
  expect(error).toMatchObject({
    _tag: "AppIdCollisionError",
    recovery: {
      kind: "rename",
      rename: {
        kind: "command",
        cwd: root,
        argv: ["lando", "app:config", "set", "name", suggested, "--local"],
      },
    },
  });
  expect(recoveryCommands(error)).toEqual([setLocalName(suggested), "lando start"]);
  expect((await app.refuse()).suggested).toBe(suggested);
});

test.each([
  { recorded: "another folder's app", folder: ["other", "feature"], suggested: "mine-feature" },
  { recorded: "this folder's own app", folder: ["mine", "feature"], suggested: "feature" },
])("a name recorded for $recorded without containers gives $suggested", async ({ folder, suggested }) => {
  const parent = workspace();
  const other = resetProvider();
  const recordedRoot = directory(parent, ...folder);
  await seedApp(other, appPlan({ root: recordedRoot, name: "feature" }));
  const rows = (await Effect.runPromise(other.list({ includeUnplanned: true }))).map(
    ({ containerId: _containerId, labels: _labels, ...row }) => ({
      ...row,
      appRoot: recordedRoot,
      publications: { status: "missing" as const },
    }),
  );
  const provider = resetProvider();
  const app = await collide({
    provider: {
      ...provider,
      list: (filter) =>
        provider
          .list(filter)
          .pipe(Effect.map((live) => (filter.app === undefined ? [...live, ...rows] : live))),
    },
    owner: appPlan({ root: directory(parent, "shop") }),
    mine: appPlan({ root: directory(parent, "mine", "feature") }),
    named: { name: "shop" },
  });

  expect((await app.refuse()).suggested).toBe(suggested);
});

test.each(["start", "restart", "rebuild"] as const)(
  "%s under a new name that is taken keeps this app's old containers",
  async (operation) => {
    const parent = workspace();
    const root = directory(parent, "blog");
    const provider = resetProvider();
    const previous = appPlan({ root, name: "blog" });
    await seedApp(provider, previous);
    const app = await collide({
      provider,
      owner: appPlan({ root: directory(parent, "shop") }),
      mine: appPlan({ root, name: "shop", dataName: "blog" }),
      applied: [previous],
      named: { name: "shop" },
    });

    const error = await app.run(Effect.flip(operations[operation](app.target)));

    expect(error).toMatchObject({ _tag: "AppIdCollisionError", resource: "container", suggested: "blog" });
    expect(app.mutations).toEqual([]);
    expect(await app.engineState()).toEqual(app.before);
  },
);

test("a rename refuses a taken data name before it retires the old containers", async () => {
  const parent = workspace();
  const root = directory(parent, "blog");
  const app = await collide({
    owner: appPlan({ root: directory(parent, "shop") }),
    mine: appPlan({ root, name: "blog", dataName: "shop" }),
    applied: [appPlan({ root, name: "notes", dataName: "shop" })],
    evidence: "volumes",
  });

  const error = await app.refuse();

  expect(error).toMatchObject({ appId: "shop", resource: "volume" });
  expect(error.remediation).toStartWith("Renaming this app can't help");
  expect(app.mutations).toEqual([]);
});

test("a new volume that collides is refused before changed file sync settings replace this app", async () => {
  const owner = appPlan({ root: directory(workspace(), "shop") });
  const store = `lando-${changedPlan.id}_data`;
  const provider = resetProvider();
  await seedApp(provider, {
    ...owner,
    id: changedPlan.id,
    name: changedPlan.name,
    identity: {
      ...planAppIdentity(owner),
      dataName: changedPlan.name,
    },
    stores: [{ name: store, kind: "data", scope: "service" }],
    services: {},
  });
  const desired = makeAppPlanFixture({
    ...changedPlan,
    stores: [{ name: store, kind: "data", scope: "service" }],
    primaryService: changedPlan.primaryService,
  });
  const harness = await Effect.runPromise(rotationHarness({ desired, locateVolume: provider.locateVolume }));

  const error = await Effect.runPromise(
    Effect.flip(startApp({}, targetFor(desired))).pipe(Effect.provide(harness.layer)),
  );

  expect(error).toMatchObject({ _tag: "AppIdCollisionError", resource: "volume", ownerRoot: owner.root });
  expect(harness.calls).toEqual([]);
});

test.each(["stop", "destroy"] as const)("%s keeps its own volume refusal", async (operation) => {
  const parent = workspace();
  const owner = appPlan({ root: directory(parent, "shop") });
  const mine = appPlan({ root: directory(parent, "shop-feature") });
  const app = await collide({ mine, owner, evidence: "volumes", applied: [mine] });

  const error: object =
    operation === "stop"
      ? await app.run(Effect.flip(haltAppRuntime(app.target)))
      : await app.run(Effect.flip(destroyAppForTarget({ volumes: true, yes: true }, app.target)));

  expect(error).toMatchObject({
    _tag: "VolumeOperationError",
    message: `Volume lando-shop_data belongs to the app at ${owner.root}, not ${mine.root}.`,
  });
  expect(Object.keys(error)).not.toContain("owner");
  expect(await app.engineState()).toEqual(app.before);
});

test("a refused volume of the global services a start brings up keeps its own error", async () => {
  const mine = appPlan({ root: directory(workspace(), "shop") });
  const refused = new ForeignVolumeError(
    { providerId: "test", operation: "coordinateVolume", message: "refused", remediation: "advice" },
    {
      refusedRoot: directory("global"),
      nativeName: "lando-shop_data",
      dataId: "shop",
      root: directory("elsewhere"),
    },
  );
  const target: DesiredAppTarget = {
    plan: mine,
    root: mine.root,
    app: { kind: "user", id: mine.id, root: mine.root },
  };

  const error = await Effect.runPromise(
    Effect.flip(Effect.fail(refused).pipe(withIdCollisionAdvice(target, resetProvider()))).pipe(
      Effect.provide(makeHarness({ plannedApp: mine }).layer),
    ),
  );

  expect(error).toBe(refused);
});
