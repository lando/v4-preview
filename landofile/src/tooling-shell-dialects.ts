import type { ShellDialect } from "@lando/sdk/landofile/execution-sites";

/**
 * Dialects to check for a shell site. An unknown dialect means the effective service target is
 * still a template, so both known dialects apply: refuse only when both refuse.
 */
export const shellDialectsFor = (dialect: ShellDialect | undefined): readonly ShellDialect[] =>
  dialect === undefined ? ["posix", "bun"] : [dialect];
