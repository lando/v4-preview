/**
 * `lando version` — print the Lando version; machine output adds Bun and platform.
 *
 * Bootstrap level: `minimal`.
 *
 * Performance budget: `lando --version` must complete in < 80ms cold,
 * < 50ms hot.
 */

import { displayVersion } from "@lando/engine/version";
import { Effect, Schema } from "effect";

export const VersionResultSchema = Schema.Struct({
  core: Schema.String,
  bun: Schema.String,
  platform: Schema.String,
});
export type VersionResult = typeof VersionResultSchema.Type;

export const version: Effect.Effect<VersionResult, never, never> = Effect.sync(() => ({
  core: displayVersion(),
  bun: Bun.version,
  platform: process.platform,
}));
