import { expect, test } from "bun:test";
import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { AbsolutePath, PluginManifest, PluginName } from "@lando/sdk/schema";
import { Context, Effect, Schema } from "effect";
import { createAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { checkpointStores, sqlParticipant } from "../../src/operations/checkpoint-stores.ts";
import {
  type LoadedPluginContribution,
  PluginContributionGraph,
} from "../../src/plugins/contribution-graph.ts";
import { makePluginCapabilityIndex } from "../../src/plugins/module-set.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, checkpointPlan, storeA, storeB } from "./checkpoint-plan-fixture.ts";

const manifest = (id: string, enabled = true) =>
  Schema.decodeSync(PluginManifest)({
    name: `@example/${id}`,
    version: "1.0.0",
    api: 4,
    enabled,
    contributes: { snapshotParticipants: [{ id }] },
  });

const withPlugins = (plugins: readonly LoadedPluginContribution[]) =>
  Effect.provideService(PluginContributionGraph, {
    plugins,
    globalPlugins: [],
    commands: [],
    certificateAuthorities: [],
    hostContext: Context.empty(),
  });

const inventory = (
  plugins: readonly LoadedPluginContribution[],
  layout: "postgres" | "sqlite-on-volume" | "volumes" = "postgres",
) =>
  Effect.runPromise(
    checkpointStores(checkpointPlan(AbsolutePath.make("/tmp/checkpoint-registration"), layout)).pipe(
      withPlugins(plugins),
      Effect.result,
    ),
  );

const conflict = {
  _tag: "Failure",
  failure: { _tag: "AppCheckpointConflictError", reason: "snapshot-participant" },
};

test.each(["postgres", "sqlite-on-volume"] as const)(
  "%s cannot silently reacquire a disabled bundled participant",
  async (layout) => {
    expect(await inventory([], layout)).toMatchObject(conflict);
  },
);

test("participant descriptors and lazy loader ids must agree at registration", () => {
  const declared = manifest("first");
  const result = makePluginCapabilityIndex([{ name: declared.name, manifest: declared }]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "PluginDescriptorMismatchError",
      kind: "snapshotParticipants",
      declared: ["first"],
      provided: [],
    },
  });
});

test("the capability index keeps lazy loaders and rejects duplicate participant ids", () => {
  const loader = async () => {
    throw new Error("registration must not load a participant");
  };
  const registration = (name: string) => ({
    name,
    manifest: { ...manifest("database"), name: PluginName.make(name) },
    snapshotParticipants: new Map([["database", loader]]),
  });
  const first = registration("@example/first");
  const index = makePluginCapabilityIndex([first]);
  expect(index._tag === "Success" && index.success.snapshotParticipants.get("database")).toBe(loader);
  expect(makePluginCapabilityIndex([first, registration("@example/second")])).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "PluginDescriptorMismatchError", kind: "snapshotParticipants" },
  });
});

test("a replacement participant is shared by inventory and capture but not across operations", () =>
  withApp(async ({ provide, applied }) => {
    const participant = await Effect.runPromise(sqlParticipant());
    const replacement = manifest("alternative");
    let loaded = 0;
    const load = async () => {
      loaded++;
      return participant;
    };
    const entry = {
      name: replacement.name,
      manifest: replacement,
      snapshotParticipants: new Map([["alternative", load]]),
    };
    const graph = PluginContributionGraph.layer<never>({
      cwd: applied.root,
      layers: [],
      manifests: [{ manifest: replacement, entry }],
      discovery: { bundled: false, system: false, user: false, app: false, disable: [] },
      externalImports: false,
    });
    const capture = provide(createAppCheckpoint().pipe(Effect.provide(graph)));
    await Effect.runPromise(capture);
    expect(loaded).toBe(1);
    await Effect.runPromise(capture);
    expect(loaded).toBe(2);
  }, "postgres"));

test("ambiguity is independent of source and discovery order and fails before either loader runs", async () => {
  const loads: string[] = [];
  const candidate = (id: string, source: LoadedPluginContribution["source"]): LoadedPluginContribution => {
    const load = async () => {
      loads.push(id);
      throw new Error("ambiguous participant ran");
    };
    return { source, manifest: manifest(id), module: { snapshotParticipants: new Map([[id, load]]) } };
  };
  const first = candidate("first", "user");
  const second = candidate("second", "bundled");
  const forward = await inventory([first, second]);
  const reverse = await inventory([second, first]);
  expect(forward).toMatchObject(conflict);
  expect(reverse).toMatchObject(conflict);
  if (forward._tag === "Failure" && reverse._tag === "Failure") {
    expect(forward.failure.message).toContain("first");
    expect(forward.failure.message).toContain("second");
    expect(reverse.failure.message).toBe(forward.failure.message);
  }
  expect(loads).toEqual([]);
});

test("only a database plan loads the sole enabled participant from the selected plugin", async () => {
  const failure = new Error("participant import failed");
  const loads: string[] = [];
  const plugin = (id: string, enabled: boolean): LoadedPluginContribution => {
    const load = async () => {
      loads.push(id);
      throw failure;
    };
    return {
      source: "app",
      manifest: manifest(id, enabled),
      module: { plugin: { snapshotParticipants: new Map([[id, load]]) } },
    };
  };
  const plugins = [plugin("first", false), plugin("alternative", true)];
  const generic = await inventory(plugins, "volumes");
  expect(generic).toMatchObject({ _tag: "Success", success: [{ store: storeA }, { store: storeB }] });
  expect(loads).toEqual([]);
  expect(await inventory(plugins)).toMatchObject({
    ...conflict,
    failure: { ...conflict.failure, cause: failure },
  });
  expect(loads).toEqual(["alternative"]);
});

test("malformed or mismatched installed maps fail registration before loading", async () => {
  const descriptor = manifest("database");
  for (const snapshotParticipants of [
    undefined,
    {},
    new Map([["database", 42]]),
    new Map([["other", async () => ({})]]),
  ]) {
    expect(
      await inventory([{ source: "user", manifest: descriptor, module: { snapshotParticipants } }]),
    ).toMatchObject({
      ...conflict,
      failure: { ...conflict.failure, cause: { _tag: "PluginDescriptorMismatchError" } },
    });
  }
});

test("a selected implementation must support the complete checkpoint protocol", async () => {
  for (const load of [
    () => undefined,
    async () => ({ stores: () => Effect.die("incomplete participant ran") }),
  ]) {
    const module = { snapshotParticipants: new Map([["database", load]]) };
    expect(await inventory([{ source: "user", manifest: manifest("database"), module }])).toMatchObject(
      conflict,
    );
  }
});

test("omitting a SQLite file or its backing store cannot expose the volume as generic data", async () => {
  const participant = await Effect.runPromise(sqlParticipant());
  const file = { service: alpha, kind: "sqlite", store: sqliteSnapshotStore("data/example.sqlite") } as const;
  for (const stores of [[], [file]]) {
    const load = async () => ({ ...participant, stores: () => Effect.succeed(stores) });
    const plugin: LoadedPluginContribution = {
      source: "user",
      manifest: manifest("incomplete"),
      module: { snapshotParticipants: new Map([["incomplete", load]]) },
    };
    expect(await inventory([plugin], "sqlite-on-volume")).toMatchObject(conflict);
  }
});
