import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { canonicalIdFromRelativePath } from "@lando/landofile/bun-sh-source";
import { evaluateVersionConstraints, isVersionConstraintSkipped } from "@lando/landofile/version-constraint";
import { sha256Hex } from "@lando/sdk/digest";
import type { ToolingCommandUnavailableError } from "@lando/sdk/errors";
import { CORE_VERSION } from "../version.ts";
import {
  type AppCommandIndexPayload,
  commandEnvironmentHash,
  decodeAppCommandIndex,
} from "./command-index.ts";
import { type AppCommandCacheSource, isMissingFile, sourceContentHash } from "./command-index-source.ts";
import { commandProjectFilesFresh } from "./command-project-file-freshness.ts";
import { type ScriptFreshnessPolicy, verifyIndexedScripts } from "./command-script-observations.ts";
import { appToolingCompilationCachePath } from "./paths.ts";

type StaleReason = NonNullable<ToolingCommandUnavailableError["staleReason"]>;

export const readIndexedCommands = async (
  cacheRoot: string,
  appRoot: string,
): Promise<
  | { readonly status: "decoded"; readonly payload: AppCommandIndexPayload }
  | { readonly status: "missing" | "invalid" }
> => {
  const bytes = await readFile(appToolingCompilationCachePath(cacheRoot, appRoot)).catch((cause: unknown) => {
    if (isMissingFile(cause)) return null;
    throw cause;
  });
  if (bytes === null) return { status: "missing" };
  const payload = decodeAppCommandIndex(bytes);
  return payload === null ? { status: "invalid" } : { status: "decoded", payload };
};

export const verifyAppCommandIndex = async (input: {
  readonly payload: AppCommandIndexPayload;
  readonly source: AppCommandCacheSource;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly scripts: ScriptFreshnessPolicy;
}): Promise<
  | { readonly status: "fresh"; readonly payload: AppCommandIndexPayload }
  | { readonly status: "stale"; readonly staleReason: StaleReason }
> => {
  const { payload, source, env, scripts } = input;
  const appRoot = dirname(source.filePath);
  const stale = (staleReason: StaleReason) => ({ status: "stale", staleReason }) as const;
  if (payload.landoVersion !== CORE_VERSION) return stale("lando-version");
  if (payload.sourceEnvironment.hash !== commandEnvironmentHash(payload.sourceEnvironment, env))
    return stale("environment");
  if (payload.sourceFile !== source.filePath || payload.sourceLocalIncludePaths === undefined)
    return stale("source");
  if (
    payload.sourceProjectFiles.length > 0 &&
    !(await commandProjectFilesFresh(appRoot, payload.sourceProjectFiles))
  )
    return stale("referenced-file");
  if (payload.sourceReferencedFiles === undefined) return stale("referenced-file");
  for (const file of payload.sourceReferencedFiles) {
    const referenced = await readFile(file.absolutePath).catch((cause: unknown) => {
      if (isMissingFile(cause)) return null;
      throw cause;
    });
    if (referenced === null || referenced.byteLength !== file.size || sha256Hex(referenced) !== file.sha256)
      return stale("referenced-file");
  }
  const dropped = await verifyIndexedScripts(appRoot, payload.sourceScripts, scripts);
  if (dropped === null)
    return stale(scripts.inventory === undefined ? "script-metadata" : "script-inventory");
  if (
    payload.sourceContentHash !==
      (await sourceContentHash(source, payload.appName, payload.sourceLocalIncludePaths, true)) ||
    payload.sourceMtimeMs !== source.stats.mtimeMs ||
    payload.sourceSize !== source.stats.size
  )
    return stale("source");
  if (payload.versionConstraints === undefined) return stale("version-constraint");
  const evaluation = evaluateVersionConstraints(payload.versionConstraints, CORE_VERSION);
  if (
    evaluation.invalid.length > 0 ||
    (evaluation.unsatisfied.length > 0 && !isVersionConstraintSkipped(env))
  )
    return stale("version-constraint");
  if (dropped.length === 0) return { status: "fresh", payload };
  // Both tooling precedence and script collision diagnostics are scoped to a canonical id.
  const ids = new Set(dropped.map((path) => canonicalIdFromRelativePath(path)?.id));
  return {
    status: "fresh",
    payload: { ...payload, entries: payload.entries.filter(({ id }) => !ids.has(id)) },
  };
};
