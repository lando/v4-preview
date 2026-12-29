import { existsSync } from "node:fs";
import { join } from "node:path";

export const DERIVED_CODEGEN_SENTINELS = [
  "core/src/plugins/generated/bundled.ts",
  "core/src/cli/generated/setup-plugin-flags.ts",
  "core/src/cli/generated/compiled-decoders.mjs",
  "core/src/cli/generated/config-key-candidates.ts",
  "scaffold/src/generated/bundled-recipes.ts",
  "scaffold/src/generated/catalog.ts",
  "mcp/src/generated/mcp-allowlist.ts",
  "engine/src/deprecation/generated/schema-deprecations.ts",
  "engine/src/update/generated/sigstore-trusted-root.ts",
  "container-runtime/src/generated/provider-images.ts",
  "plugins/service-lando/src/services/generated/node-releases.ts",
] as const;

export const missingDerivedCodegen = (repoRoot: string): string[] =>
  DERIVED_CODEGEN_SENTINELS.filter((relative) => !existsSync(join(repoRoot, relative)));

export const derivedCodegenMessage = (missing: string[]): string =>
  `Generated modules are missing (${missing.length} of ${DERIVED_CODEGEN_SENTINELS.length}): ${missing.join(", ")}. Run \`bun run codegen\` from the repo root, then retry.`;

/** Bun module-resolve failures (no path-shape heuristic; callers gate on missing sentinels). */
export const isModuleResolveError = (error: unknown): boolean =>
  error instanceof Error && /Cannot find module/.test(error.message);

/**
 * A resolve failure whose importer lives under a `generated/` directory: every
 * sentinel exists, but a generated module imports a file that moved, so the
 * fix is still to regenerate (#2240).
 */
export const isStaleGeneratedModuleError = (error: unknown): boolean =>
  isModuleResolveError(error) && /imported from [^\n]*[\\/]generated[\\/]/u.test((error as Error).message);

export const staleGeneratedCodegenMessage = (error?: unknown): string =>
  `A generated module imports a file that no longer exists, so the generated output is stale. Run \`bun run codegen\` from the repo root, then retry.${
    error instanceof Error ? ` Original error: ${error.message.split("\n")[0]}` : ""
  }`;

export const assertDerivedCodegen = (repoRoot: string): void => {
  const missing = missingDerivedCodegen(repoRoot);
  if (missing.length > 0) {
    throw new Error(derivedCodegenMessage(missing));
  }
};
