import { socketAdvice } from "@lando/container-runtime/podman/socket-guidance";
import { type ColdConfigSnapshot, resolveLandoRoots } from "@lando/paths";
import { InvalidConfigFile, InvalidConfigRoot, RejectedEnvRoot } from "@lando/paths/config-sources";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { type ProjectedFailure, projectCommandDiagnostic } from "@lando/sdk/command-result";
import { describeFailure, escapeDiagnosticText } from "@lando/sdk/renderer";
import {
  type FailureRole,
  ListenerObservation,
  type TaggedErrorJson,
  ValidationIssue,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { DateTime, Schema } from "effect";
import { type RedactComponent, formatDiagnosticPath } from "./diagnostic-report";
import { redactDetails } from "./redact";

export type RendererMode = "lando" | "plain" | "json" | "verbose";

export interface BugReportContext {
  readonly coldConfig?: ColdConfigSnapshot | undefined;
  readonly commandId: string;
  readonly appId?: string;
  readonly providerId?: string;
  readonly cacheRoot?: string;
}

// The same report can be rendered as JSON. Keep display-only text out of the wire format.
const plainRemediation = Symbol("plainRemediation");

export interface BugReportEnvelope {
  readonly code: string;
  readonly commandId: string;
  readonly body: string;
  readonly remediation: string;
  readonly [plainRemediation]?: string;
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
    readonly [plainRemediation]?: string;
    readonly issues?: ReadonlyArray<ValidationIssue>;
    readonly extra: ReadonlyArray<readonly [string, string]>;
  }>;
}

export interface PlainBugReportOptions {
  /** A CLI usage failure ran nothing, so the report omits the log and cache locations. */
  readonly usage?: boolean;
}

const consumedFields = new Set([
  "_tag",
  "message",
  "remediation",
  "appId",
  "appName",
  "app",
  "providerId",
  "provider",
  "additionalErrors",
  "role",
  "commandId",
  "code",
  "body",
  "logsDir",
  "cacheDir",
  "timestamp",
]);

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

const TAB_STOP = 8;

const expandTabs = (text: string): string =>
  text
    .split("\n")
    .map((line) => {
      if (!line.includes("\t")) return line;
      let out = "";
      for (const character of line) {
        out += character === "\t" ? " ".repeat(TAB_STOP - (out.length % TAB_STOP)) : character;
      }
      return out;
    })
    .join("\n");

const logTailField = (value: unknown): readonly [string, string] | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  const lines = Reflect.get(value, "lines");
  if (!Array.isArray(lines) || lines.length === 0) return undefined;
  const text = lines.filter((line): line is string => typeof line === "string").join("\n");
  if (text.length === 0) return undefined;
  const parts: string[] = [];
  const service = Reflect.get(value, "service");
  if (typeof service === "string" && service.length > 0) parts.push(service);
  const exitCode = Reflect.get(value, "exitCode");
  if (typeof exitCode === "number" && Number.isFinite(exitCode)) parts.push(`exit ${exitCode}`);
  if (Reflect.get(value, "timedOut") === true) parts.push("timed out");
  if (Reflect.get(value, "truncated") === true) parts.push("truncated");
  return [parts.length === 0 ? "logTail" : `logTail (${parts.join(", ")})`, expandTabs(text)];
};

const diagnosticFields = (
  error: typeof TaggedErrorJson.Type,
  redact: RedactComponent,
): ReadonlyArray<readonly [string, string]> => {
  const out: Array<readonly [string, string]> = [];
  const description = describeFailure(error, redact);
  const push = (key: string, text: string): void => {
    out.push([key, redact(text)]);
  };
  for (const [key, value] of Object.entries(error)) {
    if (consumedFields.has(key) || value === "") continue;
    if (key === "step" && typeof error.index === "number") continue;
    if (key === "index" && typeof error.step === "number") {
      push("step", String(error.step));
      continue;
    }
    const path = key === "path" ? formatDiagnosticPath(value) : undefined;
    if (key === "failures") {
      if (description.failureLines.length > 0) out.push([key, description.failureLines.join("\n")]);
    } else if (path !== undefined) {
      push(key, path);
    } else if (key === "issues") {
      const text = description.ownIssueLines.join("\n");
      if (text) out.push([key, `\n${text}`]);
    } else if (key === "listener" && Schema.is(ListenerObservation)(value)) {
      const ports = [...new Set(value.listening.map((binding) => binding.port))];
      push(
        key,
        `${value.state} on ${value.port} (observed ${ports.length === 0 ? "none" : ports.join(", ")})`,
      );
    } else if (key === "logTail") {
      const tail = logTailField(value);
      if (tail !== undefined) push(...tail);
    } else if (key === "outputTail" && typeof value === "string") {
      push(key, expandTabs(value));
    } else if (isScalar(value)) push(key, String(value));
    else if (Array.isArray(value) && value.every(isScalar)) push(key, value.join(", "));
  }
  return out;
};

export const renderPlainBugReport = (
  envelope: BugReportEnvelope,
  options: PlainBugReportOptions = {},
): string => {
  const renderText = (text: string) => text.split("\n").map(escapeDiagnosticText).join("\n");
  const renderAdvice = (item: Pick<BugReportEnvelope, "remediation" | typeof plainRemediation>) =>
    (item[plainRemediation] ?? item.remediation)
      .split("\n")
      .map((line) => `  ↳ ${escapeDiagnosticText(line)}`);
  const lines = [renderText(envelope.body)];
  for (const [key, value] of envelope.extra) if (key === "failures") lines.push(renderText(value));
  lines.push(...renderAdvice(envelope));
  for (const error of envelope.additionalErrors ?? []) {
    const label = { rollback: "Rollback also failed", cleanup: "Cleanup also failed", peer: "Also failed" }[
      error.role
    ];
    lines.push(`${label} (${renderText(error.code)}): ${renderText(error.body).replaceAll("\n", "\n  ")}`);
    for (const [key, value] of error.extra) if (key === "failures") lines.push(renderText(value));
    lines.push(...renderAdvice(error));
    for (const [key, value] of error.extra)
      if (key !== "failures")
        lines.push(`  ${renderText(key)}: ${renderText(value).replaceAll("\n", "\n  ")}`);
  }
  const details = [`code: ${renderText(envelope.code)}`, `commandId: ${renderText(envelope.commandId)}`];
  if (envelope.appId !== undefined) details.push(`appId: ${renderText(envelope.appId)}`);
  if (envelope.providerId !== undefined) details.push(`providerId: ${renderText(envelope.providerId)}`);
  for (const [key, value] of envelope.extra)
    if (key !== "failures" && value !== "") details.push(`${renderText(key)}: ${renderText(value)}`);
  if (options.usage !== true)
    details.push(`logsDir: ${renderText(envelope.logsDir)}`, `cacheDir: ${renderText(envelope.cacheDir)}`);
  return [...lines, ...details].join("\n");
};

export const renderJsonBugReport = (envelope: BugReportEnvelope): string => {
  const { extra, issues, failures, additionalErrors, ...base } = envelope;
  const fields = Object.fromEntries(extra.filter(([key]) => key !== "issues" && key !== "failures"));
  return JSON.stringify({
    _tag: "message.error",
    ...base,
    ...fields,
    ...(issues === undefined ? {} : { issues }),
    ...(failures === undefined ? {} : { failures }),
    ...(additionalErrors === undefined
      ? {}
      : {
          additionalErrors: additionalErrors.map(({ extra: additionalExtra, ...error }) => ({
            ...Object.fromEntries(additionalExtra.filter(([key]) => key !== "issues")),
            ...error,
          })),
        }),
    timestamp: DateTime.formatIso(DateTime.nowUnsafe()),
  });
};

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

const humanAdvice = (diagnostics: readonly (typeof TaggedErrorJson.Type)[]): string => {
  const kept: string[] = [];
  for (const block of socketAdvice(diagnostics)) {
    const text = block.trim();
    if (
      !text ||
      kept.some((outer) => outer.trim() === text || (text.endsWith(".") && outer.startsWith(`${text} `)))
    )
      continue;
    kept.push(block);
  }
  return kept.join(kept.some((block) => block.includes("\n")) ? "\n" : " ");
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
      cacheDir = resolveLandoRoots({ env: input.sourceEnv ?? process.env, coldConfig: ctx.coldConfig }, [
        "userCacheRoot",
      ]).userCacheRoot;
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
    code: redactor.redactString(error._tag),
    commandId: redactor.redactString(ctx.commandId),
    body: redactor.redactString(text.message.join("\n")),
    remediation: redactor.redactString(text.remediation.join(" ")),
    [plainRemediation]: redactor.redactString(humanAdvice(diagnostics)),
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
              [plainRemediation]: additional[plainRemediation] ?? additional.remediation,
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
