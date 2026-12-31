import { types } from "node:util";
import { Result, Schema } from "effect";
import { LandoInternalError } from "../errors/internal.ts";
import { PublishRefusal } from "../errors/provider.ts";
import { TaggedErrorJson } from "../schema/machine-output.ts";
import { ValidationIssue } from "../schema/validation-issue.ts";
import { isJsonSafe } from "./json-safe.ts";

export const internalErrorReportGuidance =
  "Debug diagnostics are written to stderr; runtime worker logs are in the reported logsDir. Include the command and diagnostics when reporting this failure at https://github.com/lando/v4-preview/issues. Remove secrets before sharing diagnostics.";

export const internalErrorRemediation = `Rerun the command with --debug --trace. ${internalErrorReportGuidance}`;

const ownValue = (value: object | undefined, key: string): unknown => {
  if (value === undefined || types.isProxy(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

const retryAfterValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

export const causeRemediation = (cause: unknown): string | undefined => {
  if (cause === null || typeof cause !== "object" || !("remediation" in cause)) return undefined;
  return text(cause.remediation);
};

const isPublishRefusal = Schema.is(PublishRefusal);

/** Read a service's publish refusal from a tagged failure or one of its wrapped causes. */
export const causePublishRefusal = (cause: unknown, service?: string): PublishRefusal | undefined => {
  let current = cause;
  const seen = new Set<object>();
  while (current !== null && typeof current === "object" && seen.size <= 8 && !seen.has(current)) {
    seen.add(current);
    if (
      ownValue(current, "_tag") === "ServiceStartError" &&
      (service === undefined || ownValue(current, "service") === service)
    ) {
      const refusal = ownValue(current, "publishRefusal");
      if (isJsonSafe(refusal) && isPublishRefusal(refusal)) return refusal;
    }
    current = ownValue(current, "cause");
  }
  return undefined;
};

const decodeIssue = Schema.decodeUnknownResult(ValidationIssue);

/**
 * Keep every issue that decodes. An issue whose only defect is an unregistered `rule` keeps its path,
 * message, and suggestion without the rule, so one bad id never drops its siblings.
 */
const projectIssues = (value: unknown): ReadonlyArray<ValidationIssue> | undefined => {
  if (!Array.isArray(value)) return undefined;
  const issues: ValidationIssue[] = [];
  for (const item of value) {
    const decoded = decodeIssue(item);
    if (Result.isSuccess(decoded)) {
      issues.push(decoded.success);
      continue;
    }
    if (item === null || typeof item !== "object" || !("rule" in item)) continue;
    const { rule: _unregistered, ...withoutRule } = item;
    const retried = decodeIssue(withoutRule);
    if (Result.isSuccess(retried)) issues.push(retried.success);
  }
  return issues.length === 0 && value.length > 0 ? undefined : issues;
};

const reserved = new Set([
  "_tag",
  "name",
  "message",
  "stack",
  "cause",
  "remediation",
  "reason",
  "retryAfterMs",
  "duplicateKey",
  "issues",
  "steps",
  "redactionTokens",
  "existing",
  "incoming",
  "additionalErrors",
  "role",
  "failures",
]);

const projectTaggedError = (error: unknown, ancestors: readonly unknown[]): typeof TaggedErrorJson.Type => {
  const record = error !== null && typeof error === "object" && !types.isProxy(error) ? error : undefined;
  const tag = text(ownValue(record, "_tag"));
  const message =
    text(ownValue(record, "message")) ??
    (typeof error === "string" ? error : "An internal Lando error occurred.");
  const base = {
    _tag: tag ?? "LandoInternalError",
    message: message.split(/\n\s+at /u)[0] ?? "An internal Lando error occurred.",
    remediation: text(ownValue(record, "remediation")) ?? internalErrorRemediation,
  };
  const extra: Record<string, unknown> = {};
  const keys = new Set(Object.keys(record ?? {}));
  const prototype = record === undefined ? undefined : Object.getPrototypeOf(record);
  let schemaClass = ownValue(prototype ?? undefined, "constructor");
  for (let depth = 0; depth < 8 && typeof schemaClass === "function"; depth++) {
    if (types.isProxy(schemaClass)) break;
    const fields = ownValue(schemaClass, "fields");
    if (fields !== null && typeof fields === "object" && !types.isProxy(fields)) {
      for (const key of Object.keys(fields)) keys.add(key);
      break;
    }
    schemaClass = Object.getPrototypeOf(schemaClass);
  }
  for (const key of [...keys].slice(0, 256)) {
    if (reserved.has(key)) continue;
    const value = ownValue(record, key);
    if (!isJsonSafe(value)) continue;
    if (key === "service" && text(value) === undefined) continue;
    extra[key] = value;
  }
  for (const key of ["reason", "steps", "duplicateKey"] as const) {
    const value = ownValue(record, key);
    if (!isJsonSafe(value)) continue;
    const decoded = Schema.decodeUnknownResult(TaggedErrorJson.schema.fields[key])(value);
    if (Result.isSuccess(decoded) && decoded.success !== undefined) extra[key] = decoded.success;
  }
  const issues = ownValue(record, "issues");
  const projectedIssues = isJsonSafe(issues) ? projectIssues(issues) : undefined;
  if (projectedIssues !== undefined) extra.issues = projectedIssues;
  const cause = ownValue(record, "cause");
  let projectedCause: typeof TaggedErrorJson.Type | undefined;
  if (
    cause !== null &&
    typeof cause === "object" &&
    typeof ownValue(cause, "_tag") === "string" &&
    typeof ownValue(cause, "message") === "string" &&
    ancestors.length < 8 &&
    cause !== error &&
    !ancestors.includes(cause)
  ) {
    projectedCause = projectTaggedError(cause, [...ancestors, error]);
    extra.cause = projectedCause;
  }
  const retryAfterMs =
    retryAfterValue(ownValue(record, "retryAfterMs")) ?? retryAfterValue(projectedCause?.retryAfterMs);
  if (retryAfterMs !== undefined) extra.retryAfterMs = retryAfterMs;
  const failures = ownValue(record, "failures");
  if (Array.isArray(failures) && !types.isProxy(failures) && ancestors.length < 8) {
    const members: (typeof TaggedErrorJson.Type)[] = [];
    for (let index = 0; index < failures.length; index++) {
      const member = ownValue(failures, String(index));
      if (
        member !== null &&
        typeof member === "object" &&
        text(ownValue(member, "_tag")) !== undefined &&
        member !== error &&
        !ancestors.includes(member)
      )
        members.push(projectTaggedError(member, [...ancestors, error]));
    }
    extra.failures = members;
  }
  return { ...extra, ...base };
};

export const taggedErrorJson = (error: unknown): typeof TaggedErrorJson.Type => projectTaggedError(error, []);

/** A tagged error that surfaced as a defect still has its own message and remediation. */
export const isDiagnosticError = (error: unknown): boolean => {
  const record = error !== null && typeof error === "object" ? error : undefined;
  return (["_tag", "message", "remediation"] as const).every(
    (key) => text(ownValue(record, key)) !== undefined,
  );
};

/**
 * Presents an unexpected defect: a tagged error that was raised as a defect keeps its tag and
 * remediation, and any other value becomes a `LandoInternalError` that never carries its stack.
 */
export const normalizeDefect = (error: unknown): unknown => {
  if (isDiagnosticError(error)) return error;
  return new LandoInternalError({
    message: taggedErrorJson(error).message,
    remediation: internalErrorRemediation,
  });
};
