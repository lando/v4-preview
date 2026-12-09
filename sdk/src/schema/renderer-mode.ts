export const RENDERER_MODES = ["lando", "json", "plain", "verbose"] as const;

/**
 * Lando's color selection. `auto` follows each stream's terminal, `always`
 * styles and colors pipes like a terminal, and `never` drops color everywhere.
 */
export const COLOR_MODES = ["auto", "always", "never"] as const;
export type ColorMode = (typeof COLOR_MODES)[number];
