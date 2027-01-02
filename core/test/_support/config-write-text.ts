import { Schema } from "effect";
import { renderConfigPresentation } from "../../src/cli/commands/config-text.ts";
import {
  type ConfigWriteRenderInput,
  presentConfigWriteResult,
} from "../../src/cli/commands/config-write-render.ts";
import type { RenderContext } from "../../src/cli/renderer-boundary.ts";

/** The text a config write prints for its receipt. */
export const renderConfigWriteResult = (
  input: ConfigWriteRenderInput,
  ctx?: RenderContext,
): string | undefined => {
  const presented = presentConfigWriteResult(input);
  return presented === undefined
    ? undefined
    : renderConfigPresentation(presented, Schema.Unknown, {}, ctx, []);
};
