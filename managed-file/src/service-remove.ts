import { sha256Hex } from "@lando/sdk/digest";
import type { ManagedFileError } from "@lando/sdk/errors";
import type { FileFormat, ManagedFileResult } from "@lando/sdk/schema";
import type { ManagedFileSelector } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  commentPrefix,
  findBlock,
  normalizeBlockText,
  parseBlockMeta,
  parseFileMarker,
  removeBlock,
} from "./marker.ts";
import { type ManagedFileBackend, failManaged } from "./service-types.ts";

const formatFromPath = (path: string): FileFormat => {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "typescript";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "yaml";
  if (lower.endsWith(".env") || lower.includes(".env.")) return "env";
  return "text";
};

/**
 * Remove owned managed files or fenced blocks. Reads strictly as UTF-8,
 * requires positive ownership + digest proof, and guards both unlink and
 * block-strip rewrites against concurrent edits.
 */
export const removeManagedFiles = Effect.fn("ManagedFileService.remove")(function* (input: {
  readonly backend: ManagedFileBackend;
  readonly selector: ManagedFileSelector;
  readonly defaultBase?: string;
}): Effect.fn.Return<ManagedFileResult, ManagedFileError> {
  const { backend, selector, defaultBase } = input;
  const targetPaths = selector.paths ?? (selector.path !== undefined ? [selector.path] : []);
  if (targetPaths.length === 0) return { entries: [] };
  const base = yield* backend.resolveBase(selector.base ?? defaultBase, "remove");
  const removed: Array<ManagedFileResult["entries"][number]> = [];

  for (const relPath of targetPaths) {
    const abs = yield* backend.resolveTarget(base, relPath, "remove");
    const disk = yield* backend.readRawMaybe(abs, "remove");
    if (disk === null) continue;
    const guard = { base, relPath, observed: disk };
    const format = formatFromPath(relPath);
    const fileMarker = parseFileMarker(format, disk);
    if (fileMarker.kind === "found") {
      if (
        selector.owner !== undefined &&
        fileMarker.owner !== undefined &&
        fileMarker.owner !== selector.owner
      ) {
        return yield* failManaged("conflict", "remove", {
          path: relPath,
          remediation: `Managed file "${relPath}" is owned by "${fileMarker.owner}", not "${selector.owner}".`,
        });
      }
      if (fileMarker.owner === undefined || fileMarker.sha256 === undefined) continue;
      if (selector.marker !== undefined && fileMarker.marker !== selector.marker) continue;
      if (sha256Hex(normalizeBlockText(fileMarker.bodyWithoutMarker)) !== fileMarker.sha256) {
        removed.push({ id: selector.id ?? fileMarker.marker, path: relPath, action: "conflict" });
        continue;
      }
      const outcome = yield* backend.removeFile({ abs, operation: "remove", guard });
      removed.push({
        id: selector.id ?? fileMarker.marker,
        path: relPath,
        action: outcome === "removed" ? "update" : "conflict",
      });
      continue;
    }

    const prefix = commentPrefix(format);
    if (prefix !== null && selector.marker !== undefined) {
      const loc = findBlock(prefix, selector.marker, disk);
      if (!loc.found) continue;
      const { meta, innerBody } = parseBlockMeta(loc.slice);
      if (selector.owner !== undefined && meta?.owner !== undefined && meta.owner !== selector.owner) {
        return yield* failManaged("conflict", "remove", {
          path: relPath,
          remediation: `Managed block "${selector.marker}" in "${relPath}" is owned by "${meta.owner}", not "${selector.owner}".`,
        });
      }
      if (meta?.owner === undefined || meta.sha256 === undefined) continue;
      if (sha256Hex(normalizeBlockText(innerBody)) !== meta.sha256) {
        removed.push({ id: selector.id ?? selector.marker, path: relPath, action: "conflict" });
        continue;
      }
      const next = removeBlock(loc);
      const outcome =
        next === ""
          ? yield* backend.removeFile({ abs, operation: "remove", guard })
          : yield* backend.writeAtomic({ abs, content: next, operation: "remove", guard });
      removed.push({
        id: selector.id ?? selector.marker,
        path: relPath,
        action: outcome === "stale" ? "conflict" : "update",
      });
    }
  }
  return { entries: removed };
});
