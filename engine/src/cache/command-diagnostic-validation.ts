import type { ConfigLintRuleId, ValidationIssueSource } from "@lando/sdk/schema";
import type { CommandLoadError } from "./command-index.ts";

// Cold start cannot load `ConfigLintRule` from the SDK, so the type alone checks this id.
const TOOLING_RULE = "landofile.tooling" satisfies ConfigLintRuleId;

export const cacheMapping = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
export const exactCacheKeys = (value: Readonly<Record<string, unknown>>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

export const denseArray = (value: unknown): value is readonly unknown[] => {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
};
const path = (value: unknown): boolean =>
  denseArray(value) &&
  value.every((part) => typeof part === "string" || (typeof part === "number" && Number.isFinite(part)));
const optionalText = (value: Readonly<Record<string, unknown>>, key: string) =>
  !Object.hasOwn(value, key) || typeof value[key] === "string";
const optionalCoordinate = (value: Readonly<Record<string, unknown>>, key: "line" | "column") => {
  const coordinate = value[key];
  return (
    !Object.hasOwn(value, key) ||
    (typeof coordinate === "number" && Number.isSafeInteger(coordinate) && coordinate > 0)
  );
};
const file = { required: ["file"], optional: [] } as const;
const bare = { required: [], optional: [] } as const;
// Text fields each source arm carries besides `layer` and `path`; the type keeps every arm listed.
const SOURCE_TEXT_FIELDS = new Map<
  string,
  { readonly required: readonly string[]; readonly optional: readonly string[] }
>(
  Object.entries({
    base: file,
    dist: file,
    upstream: file,
    canonical: file,
    local: file,
    user: file,
    "config-file": file,
    "config-drop-in": file,
    script: file,
    "project-file": file,
    recipe: { required: ["recipe"], optional: ["file"] },
    env: { required: ["variable"], optional: [] },
    host: bare,
    default: bare,
  } satisfies Record<ValidationIssueSource["layer"], unknown>),
);
const source = (value: unknown): boolean => {
  if (!cacheMapping(value) || !path(value.path) || typeof value.layer !== "string") return false;
  const fields = SOURCE_TEXT_FIELDS.get(value.layer);
  return (
    fields !== undefined &&
    exactCacheKeys(value, ["layer", "path", ...fields.required, ...fields.optional]) &&
    fields.required.every((key) => typeof value[key] === "string") &&
    fields.optional.every((key) => optionalText(value, key))
  );
};
const location = (value: unknown): boolean =>
  cacheMapping(value) &&
  exactCacheKeys(value, ["path", "source"]) &&
  path(value.path) &&
  (!Object.hasOwn(value, "source") || source(value.source));
const issue = (value: unknown): boolean =>
  cacheMapping(value) &&
  exactCacheKeys(value, [
    "path",
    "source",
    "message",
    "suggestion",
    "rule",
    "kind",
    "reason",
    "related",
    "line",
    "column",
  ]) &&
  optionalCoordinate(value, "line") &&
  optionalCoordinate(value, "column") &&
  path(value.path) &&
  typeof value.message === "string" &&
  ["suggestion", "reason"].every((key) => optionalText(value, key)) &&
  (!Object.hasOwn(value, "rule") || value.rule === TOOLING_RULE) &&
  (!Object.hasOwn(value, "kind") ||
    ["type", "value", "missing", "unexpected", "key-name"].some((kind) => kind === value.kind)) &&
  (!Object.hasOwn(value, "source") || source(value.source)) &&
  (!Object.hasOwn(value, "related") || (denseArray(value.related) && value.related.every(location)));

export const isCommandLoadError = (value: unknown): value is CommandLoadError => {
  if (
    !cacheMapping(value) ||
    typeof value._tag !== "string" ||
    typeof value.message !== "string" ||
    Buffer.byteLength(JSON.stringify(value.message)) > 1024 ||
    !optionalText(value, "remediation") ||
    (typeof value.remediation === "string" && Buffer.byteLength(JSON.stringify(value.remediation)) > 1024)
  )
    return false;
  const tooling = value._tag === "ToolingCompileError";
  const keys = ["_tag", "message", "remediation", "issues", "omittedIssueCount", "source"];
  if (!exactCacheKeys(value, tooling ? [...keys, "tool"] : keys)) return false;
  if (
    tooling &&
    (typeof value.tool !== "string" ||
      Buffer.byteLength(JSON.stringify(value.tool)) > 1024 ||
      typeof value.remediation !== "string")
  )
    return false;
  return (
    ((!tooling && !Object.hasOwn(value, "issues")) ||
      (denseArray(value.issues) && value.issues.length <= 8 && value.issues.every(issue))) &&
    ((!tooling && !Object.hasOwn(value, "omittedIssueCount")) ||
      (typeof value.omittedIssueCount === "number" &&
        Number.isSafeInteger(value.omittedIssueCount) &&
        value.omittedIssueCount >= 0)) &&
    (!Object.hasOwn(value, "source") ||
      (cacheMapping(value.source) &&
        exactCacheKeys(value.source, ["path", "task"]) &&
        typeof value.source.path === "string" &&
        typeof value.source.task === "string")) &&
    Buffer.byteLength(JSON.stringify(value)) <= 16 * 1024
  );
};
