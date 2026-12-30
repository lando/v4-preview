import { describe, expect, test } from "bun:test";

import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { AbsolutePath, PluginManifest, PortablePath, ServiceName } from "@lando/sdk/schema";
import {
  makeAppPlanFixture,
  makeServicePlanFixture,
  runPluginContract,
  runSnapshotParticipantContractSuite,
} from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import packageJson from "../package.json";
import { PLUGIN_NAME, manifest, plugin } from "../src/index.ts";

const contributionIds = (
  entries: ReadonlyArray<string | { readonly id: string }> | undefined,
): readonly string[] => (entries ?? []).map((entry) => (typeof entry === "string" ? entry : entry.id));

describe("@lando/sql plugin descriptor", () => {
  test("manifest metadata agrees across YAML, package and descriptor", async () => {
    const yaml = Bun.YAML.parse(await Bun.file(new URL("../plugin.yaml", import.meta.url)).text());
    expect(Schema.decodeUnknownSync(PluginManifest)(yaml)).toEqual(manifest);
    expect(Schema.decodeUnknownSync(PluginManifest)(packageJson.landoPlugin)).toEqual(manifest);
  });
  test("plugin.name matches manifest.name", () => {
    expect(plugin.name).toBe(manifest.name);
    expect(plugin.name).toBe(PLUGIN_NAME);
  });

  test("the manifest's participant inventories SQL and volume-backed SQLite, not generic volumes", async () => {
    await Effect.runPromise(runPluginContract(plugin));
    const [descriptor] = manifest.contributes?.snapshotParticipants ?? [];
    if (descriptor === undefined) throw new Error("Missing database snapshot participant.");
    const load = plugin.snapshotParticipants?.get(descriptor.id);
    if (load === undefined) throw new Error(`Missing participant loader for ${descriptor.id}.`);
    const service = ServiceName.make("database");
    const path = PortablePath.make("data/app.sqlite");
    const root = AbsolutePath.make("/tmp/checkpoint-inventory");
    const volume = (store: string, target: string) => ({
      type: "volume" as const,
      store,
      target: PortablePath.make(target),
      readOnly: false,
    });
    const plan = makeAppPlanFixture({
      root,
      services: {
        [service]: makeServicePlanFixture({
          name: service,
          type: "postgres:16",
          sqlite: { path },
          mounts: [
            {
              type: "bind",
              role: "app",
              source: root,
              target: PortablePath.make("/app"),
              readOnly: false,
              realization: "passthrough",
            },
            volume("postgres", "/var/lib/postgresql/data"),
            volume("files", "/app/data"),
            volume("uploads", "/app/uploads"),
          ],
        }),
      },
    });
    await Effect.runPromise(
      runSnapshotParticipantContractSuite({
        participant: await load(),
        plan,
        expectedStores: [
          { service, kind: "sql", store: "postgres" },
          { service, kind: "sqlite", store: sqliteSnapshotStore(path), backingStore: "files" },
        ],
      }),
    );
  });

  test("every manifest.contributes.commands id has a matching commands Map entry", () => {
    // Given
    const commandIds = contributionIds(manifest.contributes?.commands);

    // When / Then
    expect(commandIds.length).toBeGreaterThan(0);
    for (const id of commandIds) {
      expect(plugin.commands?.has(id)).toBe(true);
    }
  });

  test("each command loader returns a db-namespace app-bootstrap spec with a resultSchema", async () => {
    // Given
    const commandIds = contributionIds(manifest.contributes?.commands);

    // When / Then
    for (const id of commandIds) {
      const loader = plugin.commands?.get(id);
      expect(typeof loader).toBe("function");
      if (typeof loader !== "function") throw new Error(`expected command loader for ${id}`);
      const spec = await loader();
      expect(spec.id).toBe(id);
      expect(spec.namespace).toBe("db");
      expect(spec.bootstrap).toBe("app");
      expect(spec.resultSchema).toBeDefined();
      if (id === "db:export") {
        expect(spec.flags?.["compression-level"]).toMatchObject({ type: "number", valueType: "integer" });
      } else {
        expect(spec.flags).not.toHaveProperty("compression-level");
      }
    }
  });

  test("descriptor values are reference-identical to existing exports", () => {
    expect(plugin.manifest).toBe(manifest);
  });

  test("db:creds:apply is declared without mcpAllowed and matches the shared summary", async () => {
    const contribution = contributionIds(manifest.contributes?.commands);
    expect(contribution).toContain("db:creds:apply");
    const entry = (manifest.contributes?.commands ?? []).find(
      (command) => (typeof command === "string" ? command : command.id) === "db:creds:apply",
    );
    expect(entry).toMatchObject({
      id: "db:creds:apply",
      summary: "Preview or repair credentials for a running database service.",
    });
    expect(entry).not.toHaveProperty("mcpAllowed");
    expect(plugin.commands?.has("db:creds:apply")).toBe(true);

    const loader = plugin.commands?.get("db:creds:apply");
    expect(typeof loader).toBe("function");
    if (typeof loader !== "function") throw new Error("expected db:creds:apply loader");
    const spec = await loader();
    expect(spec).toMatchObject({
      id: "db:creds:apply",
      namespace: "db",
      bootstrap: "app",
      summary: "Preview or repair credentials for a running database service.",
    });
    expect(spec.flags).toMatchObject({
      service: { type: "string" },
      yes: { type: "boolean", default: false },
      "admin-user": { type: "string" },
    });
    expect(spec.args).toMatchObject({
      adminPasswordSource: { type: "string", options: ["-"], stdio: "stdin" },
    });
    expect(spec.resultSchema).toBeDefined();
  });
});
