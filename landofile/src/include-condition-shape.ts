import { isLandofileOverride, isLandofileReset, isPlainRecord, override } from "@lando/sdk/landofile";
import { includeEntryPath } from "@lando/sdk/landofile/execution-sites";

export const conditionPath = (path: readonly (string | number)[]): boolean =>
  path.length === 3 &&
  path[2] === "when" &&
  ((path[0] === "variants" && typeof path[1] === "number") || includeEntryPath(path.slice(0, -1)));

const containsCondition = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(containsCondition);
  if (!isPlainRecord(value)) return false;
  return Object.hasOwn(value, "when") || Object.values(value).some(containsCondition);
};

export const hasIncludeConditions = (document: Record<string, unknown>): boolean =>
  containsCondition(document.includes);

export const withoutIncludeCondition = (entry: Record<string, unknown>): Record<string, unknown> => {
  const { when: _when, ...rest } = entry;
  return rest;
};

export const withoutIncludeConditions = (document: Record<string, unknown>): Record<string, unknown> => {
  const entry = (value: unknown): unknown => (isPlainRecord(value) ? withoutIncludeCondition(value) : value);
  const map = (value: unknown): unknown => {
    if (isLandofileReset(value)) return value;
    if (isLandofileOverride(value)) return override(map(value.value));
    return Array.isArray(value) ? value.map(entry) : value;
  };
  return Object.hasOwn(document, "includes") ? { ...document, includes: map(document.includes) } : document;
};
