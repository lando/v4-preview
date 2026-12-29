import { definePlugin } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import { Schema } from "effect";
import packageJson from "../package.json";

export const PLUGIN_NAME = "@lando/sql" as const;

export const manifest = Schema.decodeSync(PluginManifest)({
  name: PLUGIN_NAME,
  version: packageJson.version,
  api: 4,
  requires: { "@lando/core": "^4.0.0" },
  description: "Bundled database import, export, snapshot, restore, and reset commands.",
  enabled: true,
  entry: "./src/index.ts",
  contributes: {
    snapshotParticipants: [{ id: "sql" }],
    commands: [
      { id: "db:import", summary: "Import a database dump into a service.", destructive: "when-needed" },
      { id: "db:export", summary: "Export a database dump from a service.", destructive: "when-needed" },
      { id: "db:snapshot", summary: "Create a named snapshot of a database service." },
      { id: "db:snapshots", summary: "List database snapshots and recovery points.", mcpAllowed: true },
      {
        id: "db:snapshots:prune",
        summary: "Preview or apply database snapshot retention.",
        destructive: "when-needed",
      },
      {
        id: "db:restore",
        summary: "Restore a database service from a snapshot.",
        destructive: "when-needed",
      },
      { id: "db:reset", summary: "Reset a database service to an empty state.", destructive: "when-needed" },
      {
        id: "db:creds:apply",
        summary: "Preview or repair credentials for a running database service.",
        destructive: { acknowledgeWith: "yes" },
      },
      { id: "db:seed", summary: "Seed a fresh database from a dump, snapshot, or running app." },
    ],
  },
});

export const plugin = definePlugin({
  name: manifest.name,
  manifest,
  snapshotParticipants: new Map([
    ["sql", () => import("./snapshot-participant.ts").then((module) => module.snapshotParticipant)],
  ]),
  commands: new Map([
    ["db:import", () => import("./commands/import.ts").then((module) => module.spec)],
    ["db:export", () => import("./commands/export.ts").then((module) => module.spec)],
    ["db:snapshot", () => import("./commands/snapshot.ts").then((module) => module.spec)],
    ["db:snapshots", () => import("./commands/snapshots.ts").then((module) => module.spec)],
    ["db:snapshots:prune", () => import("./commands/prune.ts").then((module) => module.spec)],
    ["db:restore", () => import("./commands/restore.ts").then((module) => module.spec)],
    ["db:reset", () => import("./commands/reset.ts").then((module) => module.spec)],
    ["db:creds:apply", () => import("./commands/creds-apply.ts").then((module) => module.spec)],
    ["db:seed", () => import("./commands/seed.ts").then((module) => module.spec)],
  ]),
});
