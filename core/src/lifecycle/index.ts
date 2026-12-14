/**
 * `@lando/core/events` — re-exported from `dist/lifecycle/index.js`
 * (this is the entry point that backs the `./events` export).
 *
 * Re-exports:
 *   - `EventService` tag (from `@lando/sdk/services`).
 *   - Every event payload schema (from `@lando/sdk/events` via `./schema.ts`).
 *   - Subscriber priority bands and types (from `@lando/sdk/events`).
 */

import * as SubscriberRuntimeLayer from "@lando/engine/lifecycle/subscribers";
import { canonicalSubscriberCommandIds as canonicalEngineSubscriberCommandIds } from "@lando/engine/lifecycle/subscribers";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { PluginManifest } from "@lando/sdk/schema";
import type { RegisteredCommand } from "@lando/sdk/services";
import { BUILT_IN_COMMAND_IDS } from "../cli/built-in-command-meta";
import { BUNDLED_PLUGIN_MODULES } from "../plugins/generated/bundled";

export * from "@lando/engine/lifecycle/schema";
export * from "@lando/engine/lifecycle/subscribers";
export { EventService } from "@lando/sdk/services";

export const canonicalSubscriberCommandIds = (
  manifests: ReadonlyArray<PluginManifest>,
  commands: ReadonlyArray<RegisteredCommand> = [],
  builtIns: ReadonlyArray<string> = BUILT_IN_COMMAND_IDS,
): ReadonlyArray<string> => canonicalEngineSubscriberCommandIds(manifests, commands, builtIns);

export const layer = (
  modules: ReadonlyArray<LandoPluginModule> = BUNDLED_PLUGIN_MODULES,
  builtIns: ReadonlyArray<string> = BUILT_IN_COMMAND_IDS,
) => SubscriberRuntimeLayer.layerWithPrivateFileAccess(modules, builtIns);
