/**
 * Effective renderer-mode resolution for the CLI boundary.
 *
 * Resolves the renderer mode from the flag/env precedence in
 * `renderer-selection`, falling back to persisted `config.renderer` /
 * `config.logLevel` (read in `config-cli-globals`) when neither a flag nor env
 * selected a mode, so the pure selection logic stays IO-free.
 */
import { readConfigCliGlobals } from "./config-cli-globals";
import type { RendererMode, ResolveRendererModeResult } from "./renderer-selection";
import { resolveRendererMode } from "./renderer-selection";

export type ApplyDebugRendererFlipInput = {
  readonly verbose: boolean;
  readonly renderer: ResolveRendererModeResult;
};

export const applyDebugRendererFlip = (input: ApplyDebugRendererFlipInput): RendererMode =>
  input.verbose && input.renderer.source === "default" ? "verbose" : input.renderer.mode;

export interface ResolveCliRendererModeOptions {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly loadConfigRenderer?: () => Promise<string | undefined>;
}

export const resolveCliRendererMode = async (
  options: ResolveCliRendererModeOptions,
): Promise<ResolveRendererModeResult> => {
  const initial = resolveRendererMode({ argv: options.argv, env: options.env });
  if (initial.source === "flag" || initial.source === "env") return initial;
  const loadRenderer =
    options.loadConfigRenderer ?? (async () => (await readConfigCliGlobals(options.env)).renderer);
  const configValue = await loadRenderer();
  if (configValue !== undefined && configValue !== "") {
    return resolveRendererMode({ argv: options.argv, env: options.env, configValue });
  }
  return initial;
};
