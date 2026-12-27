import { provenanceOf } from "@lando/landofile/provenance";
import {
  isPlainRecord,
  keyValueEntryPath,
  landofileLayerRank,
  landofilePolicyPath,
} from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Result } from "effect";
import type { AppConfigTarget } from "../config-write/app-config-file.ts";
import { getAtPath } from "../config-write/dot-path.ts";
import type { AppConfigSetEffective, AppConfigUnsetEffective } from "./app-config-result.ts";
import type { AppConfigCandidate } from "./app-config-write-document.ts";

const samePath = (authored: ValidationIssuePath, path: ValidationIssuePath) =>
  authored.length === path.length && authored.every((part, index) => part === path[index]);

/** An ancestor's location is useful for diagnostics but can't identify a key's winner. */
const effectiveAt = (decoded: AppConfigCandidate, path: ValidationIssuePath) => {
  if (Result.isFailure(decoded) || decoded.success === undefined) return undefined;
  if (path[0] === "variants" || path[0] === "includes") return undefined;
  // The displayed range's origin does not describe the accumulated version constraints.
  if (path.length === 1 && path[0] === "lando") return undefined;
  const { document } = decoded.success;
  const provenance = provenanceOf(decoded.success);
  if (provenance === undefined) return undefined;
  let node = provenance.origins;
  let replacedAncestor = false;
  for (const [index, key] of path.entries()) {
    if (typeof key !== "string") return undefined;
    replacedAncestor ||= node.replaced === true;
    const child = node.children.get(key);
    if (child === undefined) {
      // Only a missing leaf in an intact mapping proves absence. A decoded map can come from a list.
      if (index !== path.length - 1 || replacedAncestor || node.children.has(0)) return undefined;
      const parentPath = path.slice(0, -1);
      // A variant can contribute the parent mapping without supplying the leaf.
      if (!samePath(landofilePolicyPath(node.source.path), parentPath)) return undefined;
      const parent = getAtPath(document, parentPath);
      return isPlainRecord(parent) && !Object.hasOwn(parent, key) ? { kind: "absent" as const } : undefined;
    }
    node = child;
  }
  const { layer, file, path: authored } = node.source;
  // A name reset leaves a folder-derived name with the resetting file but no authored value path.
  if (path.length === 1 && path[0] === "name" && authored.length === 0)
    return node.replaced ? { kind: "reset" as const, layer, file } : undefined;
  // The named child above proves the assignment. Its source keeps the original list index.
  const namedAssignment =
    !node.deleted &&
    path[0] === "services" &&
    typeof authored.at(-1) === "number" &&
    samePath(authored.slice(0, -1), path.slice(0, -1)) &&
    keyValueEntryPath(authored);
  if (!samePath(authored, path) && !namedAssignment) return undefined;
  if (node.deleted) return { kind: "reset" as const, layer, file };
  const value = getAtPath(document, path);
  if (value === undefined || (typeof value === "object" && value !== null)) return undefined;
  return { kind: "present" as const, layer, file };
};

export const setOutcome =
  (target: AppConfigTarget) =>
  (
    decoded: AppConfigCandidate,
    path: ValidationIssuePath,
  ): { effective?: typeof AppConfigSetEffective.Type } => {
    const source = effectiveAt(decoded, path);
    if (
      !source ||
      source.kind === "absent" ||
      landofileLayerRank(source.layer) <= landofileLayerRank(target.layer)
    )
      return {};
    return { effective: { ...source, kind: source.kind === "reset" ? "reset" : "shadowed" } };
  };

export const unsetOutcome =
  (target: AppConfigTarget) =>
  (
    decoded: AppConfigCandidate,
    path: ValidationIssuePath,
  ): { effective?: typeof AppConfigUnsetEffective.Type } => {
    const source = effectiveAt(decoded, path);
    if (!source) return {};
    if (source.kind === "absent") return { effective: source };
    if (source.layer === target.layer) return {};
    if (source.kind === "reset") return { effective: source };
    const higher = landofileLayerRank(source.layer) > landofileLayerRank(target.layer);
    return { effective: { ...source, kind: higher ? "still-present" : "inherited" } };
  };
