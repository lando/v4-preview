import { type ColdConfigSnapshot, resolveLandoRoots } from "@lando/paths";
import { InvalidConfigFile, InvalidConfigRoot, RejectedEnvRoot } from "@lando/paths/config-sources";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { type ProjectedFailure, projectCommandDiagnostic } from "@lando/sdk/command-result";
import { type FailureRole, ValidationIssue } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Schema } from "effect";
import { diagnosticFields } from "./bug-report-fields";
import { renderJsonBugReport, renderPlainBugReport } from "./bug-report-render";
import { redactDetails } from "./redact";

export { renderJsonBugReport, renderPlainBugReport } from "./bug-report-render";
export type RendererMode = "lando" | "plain" | "json" | "verbose";

export interface BugReportContext {
  readonly coldConfig?: ColdConfigSnapshot | undefined;
  readonly commandId: string;
  readonly appId?: string;
  readonly providerId?: string;
  readonly cacheRoot?: string;
}

export interface BugReportEnvelope {
  readonly code: string;
  readonly commandId: string;
  readonly body: string;
  readonly remediation: string;
  readonly appId: string | undefined;
  readonly providerId: string | undefined;
  readonly logsDir: string;
  readonly cacheDir: string;
  readonly issues?: ReadonlyArray<ValidationIssue>;
  /** Structured members of an aggregate error, redacted; the text renderer uses the `failures` extra instead. */
  readonly failures?: ReadonlyArray<unknown>;
  readonly extra: ReadonlyArray<readonly [string, string]>;
  readonly additionalErrors?: ReadonlyArray<{
    readonly role: FailureRole;
    readonly code: string;
    readonly body: string;
    readonly remediation: string;
    readonly issues?: ReadonlyArray<ValidationIssue>;
    readonly extra: ReadonlyArray<readonly [string, string]>;
  }>;
}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const mergeExtraFields = (
  primary: ReadonlyArray<readonly [string, string]>,
  nested: ReadonlyArray<readonly [string, string]>,
): ReadonlyArray<readonly [string, string]> => {
  const seen = new Set(primary.map(([key]) => key));
  return [
    ...primary,
    ...nested.filter(([key]) => {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  ];
};

export const buildBugReport = (input: {
  readonly error: unknown;
  readonly additionalErrors?: ProjectedFailure["additionalErrors"];
  readonly context: BugReportContext;
  readonly redactor?: Redactor;
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
}): BugReportEnvelope => {
  const redactor =
    input.redactor ??
    createStandaloneRedactor("secrets", {
      sourceEnv: { ...(input.sourceEnv ?? process.env) },
    });
  const error = projectCommandDiagnostic(input.error, redactor);
  const causes: Array<typeof error> = [];
  let current = error.cause;
  for (let depth = 0; depth < 4 && current !== undefined; depth++) {
    const cause = projectCommandDiagnostic(current, redactor);
    causes.push(cause);
    current = cause.cause;
  }
  const ctx = input.context;
  let cacheDir = ctx.cacheRoot;
  if (cacheDir === undefined) {
    try {
      cacheDir = (
        ctx.coldConfig?.roots(["userCacheRoot"]) ??
        resolveLandoRoots({ env: input.sourceEnv ?? process.env }, ["userCacheRoot"])
      ).userCacheRoot;
    } catch (error) {
      if (
        !(
          error instanceof InvalidConfigFile ||
          error instanceof InvalidConfigRoot ||
          error instanceof RejectedEnvRoot
        )
      )
        throw error;
    }
  }
  const diagnostics = [error, ...causes];
  const app = error.app;
  const appId =
    ctx.appId ??
    asString(error.appId) ??
    asString(error.appName) ??
    (app !== null && typeof app === "object"
      ? (asString(Reflect.get(app, "id")) ?? asString(Reflect.get(app, "name")))
      : undefined);
  const providerId =
    ctx.providerId ??
    diagnostics
      .map((item) => asString(item.providerId) ?? asString(item.provider))
      .find((value) => value !== undefined);
  const causeFields = causes
    .toReversed()
    .reduce<ReadonlyArray<readonly [string, string]>>(
      (fields, cause) => mergeExtraFields(fields, diagnosticFields(cause, redactor.redactString)),
      [],
    );
  const deepest = causes.at(-1);
  const extra = mergeExtraFields(
    [
      ...(deepest === undefined ? [] : [["cause", redactor.redactString(deepest._tag)] as const]),
      ...causeFields,
    ],
    diagnosticFields(error, redactor.redactString),
  );
  const issues = diagnostics.flatMap((item) => item.issues ?? []);
  const failures = Array.isArray(error.failures) ? redactor.redactValue(error.failures) : undefined;
  const text: Record<"message" | "remediation", string[]> = { message: [], remediation: [] };
  const sentences = (value: string): ReadonlyArray<string> =>
    value
      .split(/\n|(?<=[.!?])\s+/u)
      .map((sentence) => sentence.trim().replace(/\s+/gu, " "))
      .filter((sentence) => sentence.length > 0);
  for (const diagnostic of diagnostics) {
    for (const key of ["message", "remediation"] as const) {
      const value = diagnostic[key];
      const keptSentences = new Set(text[key].flatMap(sentences));
      if (!sentences(value).every((sentence) => keptSentences.has(sentence))) text[key].push(value);
    }
  }
  return {
    // Every printed component takes the redactor, so the boundary may treat this
    // report as already redacted instead of rescanning its labels as free text.
    code: redactor.redactString(error._tag),
    commandId: redactor.redactString(ctx.commandId),
    body: redactor.redactString(text.message.join("\n")),
    remediation: redactor.redactString(text.remediation.join(" ")),
    appId: appId === undefined ? undefined : redactor.redactString(appId),
    providerId: providerId === undefined ? undefined : redactor.redactString(providerId),
    logsDir:
      cacheDir === undefined ? "Unavailable" : redactor.redactString(`${cacheDir.replace(/\/+$/u, "")}/logs`),
    cacheDir: cacheDir === undefined ? "Unavailable" : redactor.redactString(cacheDir),
    ...(issues.length === 0
      ? {}
      : { issues: Schema.decodeUnknownSync(Schema.Array(ValidationIssue))(redactor.redactValue(issues)) }),
    ...(Array.isArray(failures) && failures.length > 0 ? { failures } : {}),
    extra,
    ...(input.additionalErrors === undefined || input.additionalErrors.length === 0
      ? {}
      : {
          additionalErrors: input.additionalErrors.map(({ role, error: additionalError }) => {
            const additional = buildBugReport({
              ...input,
              redactor,
              error: additionalError,
              additionalErrors: [],
            });
            const identity = [
              ["appId", additional.appId, appId],
              ["providerId", additional.providerId, providerId],
            ] as const;
            return {
              role,
              code: additional.code,
              body: additional.body,
              remediation: additional.remediation,
              ...(additional.issues === undefined ? {} : { issues: additional.issues }),
              extra: [
                ...identity.flatMap(([key, value, primary]) =>
                  value === undefined || value === primary ? [] : [[key, value] as const],
                ),
                ...additional.extra.filter(
                  ([key, value]) =>
                    !extra.some(([primaryKey, primaryValue]) => primaryKey === key && primaryValue === value),
                ),
              ],
            };
          }),
        }),
  };
};

export const formatBugReport = (
  input: ProjectedFailure & {
    readonly context: BugReportContext;
    readonly rendererMode: RendererMode;
    readonly redactor?: Redactor;
    readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
    readonly usage?: boolean;
  },
): string => {
  const envelope = buildBugReport(input);
  return input.rendererMode === "json"
    ? renderJsonBugReport(envelope)
    : renderPlainBugReport(envelope, { usage: input.usage === true });
};

export const redactedErrorDetails = redactDetails;
