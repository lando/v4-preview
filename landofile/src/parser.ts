import { LandofileParseError } from "@lando/sdk/errors";
import type { LandofileLayer } from "@lando/sdk/schema";

// Canonical Landofile YAML parser (`!load`/`!import`) lives in `@lando/sdk/landofile`.
// Re-export for existing in-tree callers.
export {
  type ImportRef,
  type LandofileTag,
  type LandofileTagOccurrence,
  type LoadHint,
  type ParseOptions,
  detectLandofileTags,
  parseLandofile,
} from "@lando/sdk/landofile";

export const withLandofileParseLayer = (error: LandofileParseError, layer: LandofileLayer) =>
  new LandofileParseError({
    ...error,
    message: error.message,
    line: error.line,
    column: error.column,
    layer,
  });
