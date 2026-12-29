import {
  isGenericDoctorOnlySentence,
  recommendsDoctorCommand,
  socketAdvice,
  splitGuidanceSentences,
} from "@lando/container-runtime/podman/socket-guidance";
import { wasDeclined } from "@lando/engine/project-approval/declined";
import { type ColdConfigSnapshot, resolveLandoRoots } from "@lando/paths";
import { InvalidConfigFile, InvalidConfigRoot, RejectedEnvRoot } from "@lando/paths/config-sources";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { wrapIndentedToWidth } from "@lando/renderer/console-layout";
import type { RendererIO } from "@lando/renderer/io";
import { type ProjectedFailure, projectCommandDiagnostic } from "@lando/sdk/command-result";
import {
  CommandConfirmationError,
  HostApprovalRequiredError,
  RouterPortFailure,
  RouterPortHolder,
} from "@lando/sdk/errors";
import { describeFailure, escapeDiagnosticText, hostApprovalItemLines } from "@lando/sdk/renderer";
import {
  type FailureRole,
  ListenerObservation,
  type TaggedErrorJson,
  ValidationIssue,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { DateTime, Schema } from "effect";
import { type RedactComponent, formatDiagnosticPath } from "./diagnostic-report";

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
const plainSteps = Symbol("plainSteps");

export interface BugReportEnvelope {
  readonly code: string;
  readonly commandId: string;
  readonly body: string;
  readonly remediation: string;
  readonly [plainRemediation]?: string;
  /** What an unanswered confirmation would have done; human output only. */
  readonly [plainSteps]?: ReadonlyArray<string>;
  readonly appId: string | undefined;
  readonly providerId: string | undefined;
  readonly logsDir: string;
  readonly cacheDir: string;
  readonly issues?: ReadonlyArray<ValidationIssue>;
  /** Structured members of an aggregate error, redacted; the text renderer uses the `failures` extra instead. */
  readonly failures?: ReadonlyArray<unknown>;
  readonly items?: HostApprovalRequiredError["items"];
  /** Structured router port holders, redacted; the text renderer uses the `holders` extra instead. */
  readonly holders?: ReadonlyArray<RouterPortHolder>;
  /** Structured router port failure reasons, redacted; the text renderer uses the `portReasons` extra instead. */
  readonly portReasons?: ReadonlyArray<RouterPortFailure>;
  readonly extra: ReadonlyArray<readonly [string, string]>;
  readonly additionalErrors?: ReadonlyArray<{
    readonly role: FailureRole;
    readonly code: string;
    readonly body: string;
    readonly remediation: string;
    readonly [plainRemediation]?: string;
    readonly issues?: ReadonlyArray<ValidationIssue>;
    readonly holders?: ReadonlyArray<RouterPortHolder>;
    readonly portReasons?: ReadonlyArray<RouterPortFailure>;
    readonly extra: ReadonlyArray<readonly [string, string]>;
  }>;
}

export interface PlainBugReportOptions {
  /** A CLI usage failure ran nothing, so the report omits the log and cache locations. */
  readonly usage?: boolean;
  /** The width of a terminal, where long lines about what failed go on indented. */
  readonly columns?: number | undefined;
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

const RouterPortHolderList = Schema.Array(RouterPortHolder);
const RouterPortFailureList = Schema.Array(RouterPortFailure);

const isRouterPortHolderList = (value: unknown): value is ReadonlyArray<RouterPortHolder> =>
  Array.isArray(value) && value.length > 0 && Schema.is(RouterPortHolderList)(value);
const isRouterPortFailureList = (value: unknown): value is ReadonlyArray<RouterPortFailure> =>
  Array.isArray(value) && value.length > 0 && Schema.is(RouterPortFailureList)(value);

const assertNever = (value: never): never => {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
};

const formatRouterPortHolder = (holder: RouterPortHolder): string => {
  const prefix = `${String(holder.port)} (${holder.scheme}): `;
  switch (holder.kind) {
    case "lando-container": {
      const root =
        holder.dataRoot === undefined ? "" : ` (data root ${holder.dataRoot}, ${holder.dataRootState})`;
      return `${prefix}Lando container ${holder.containerName}${root}`;
    }
    case "lando-socket-proxy": {
      const details =
        holder.dataRoot === undefined
          ? []
          : [
              `data root ${holder.dataRoot}${holder.dataRootState === undefined ? "" : `, ${holder.dataRootState}`}`,
            ];
      return `${prefix}Lando socket proxy (${holder.systemdUnit})${details.length === 0 ? "" : ` (${details.join(", ")})`}`;
    }
    case "lando-runtime": {
      const pid = holder.pid === undefined ? "" : ` (pid ${String(holder.pid)})`;
      const root =
        holder.dataRoot === undefined ? "" : `; data root ${holder.dataRoot}, ${holder.dataRootState}`;
      return `${prefix}Lando runtime process ${holder.process}${pid}${root}`;
    }
    case "process": {
      const who =
        holder.label ?? (holder.process === undefined ? "host process" : `process ${holder.process}`);
      const pid = holder.pid === undefined ? "" : ` (pid ${String(holder.pid)})`;
      const systemdUnit = holder.systemdUnit === undefined ? "" : ` (${holder.systemdUnit}.service)`;
      return `${prefix}${who}${pid}${systemdUnit}`;
    }
    default:
      return assertNever(holder);
  }
};

const formatRouterPortFailure = (failure: RouterPortFailure): string => {
  const details = [
    ...(failure.hostBind === undefined ? [] : [`host ${failure.hostBind}`]),
    ...(failure.engineVerdict === undefined ? [] : [`engine ${failure.engineVerdict}`]),
  ];
  return `${String(failure.port)} (${failure.scheme}): ${failure.reason}${details.length === 0 ? "" : ` (${details.join(", ")})`}`;
};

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

// Only inventory categories and schema locations may cross the human diagnostic boundary.
const hostExposureLocations = [
  /^bind-mount: (?:services\.<redacted>\.(?:(?:volumes|mounts|configs)(?:\.\d+)?|(?:mounts\.\d+|appMount)\.includes(?:\.\d+)?|appMount)|configs\.<redacted>\.file)$/u,
  /^secret-file: (?:services\.<redacted>\.(?:build\.)?secrets(?:\.\d+)?|secrets\.<redacted>\.file)$/u,
  /^env-file: (?:services\.<redacted>|serviceDefaults)\.env_file(?:\.\d+)?$/u,
  /^build-context: services\.<redacted>\.build(?:\.context)?$/u,
  /^container-security: services\.<redacted>\.(?:privileged|cap_add|devices|security_opt|gpus|logging|deploy(?:\.resources\.reservations\.devices)?)$/u,
  /^agent-forwarding: (?:sshAgent(?:\.(?:socket|mode))?|gpgAgent(?:\.(?:socket|forward))?)$/u,
  /^agent-sandbox: agent\.sandboxes\.<redacted>$/u,
];

const exposureRows = (exposures: readonly string[]): string => {
  const rows = exposures
    .filter((item) => item.length <= 120 && hostExposureLocations.some((pattern) => pattern.test(item)))
    .slice(0, 6)
    .map((item) => `  - ${item}`);
  if (rows.length < exposures.length) rows.push("  - Additional exposure locations omitted.");
  return `\n${rows.join("\n")}`;
};

const MAX_PLAIN_STEPS = 20;
const MAX_PLAIN_STEP_LENGTH = 300;

/** The steps a person reads when nobody could be asked; one who declined has just seen them. */
const refusedSteps = (error: typeof TaggedErrorJson.Type, redact: RedactComponent): ReadonlyArray<string> => {
  if (!Schema.is(CommandConfirmationError.fields.steps.schema)(error.steps)) return [];
  if (error._tag !== "CommandConfirmationError" || error.reason !== "non-interactive") return [];
  const shown = error.steps.slice(0, MAX_PLAIN_STEPS).map((step) => {
    const characters = [...redact(step).replace(/\s+/gu, " ").trim()];
    return characters.length <= MAX_PLAIN_STEP_LENGTH
      ? characters.join("")
      : `${characters.slice(0, MAX_PLAIN_STEP_LENGTH - 1).join("")}…`;
  });
  const omitted = error.steps.length - shown.length;
  return omitted === 0 ? shown : [...shown, `and ${omitted} more`];
};

const diagnosticFields = (
  error: typeof TaggedErrorJson.Type,
  redact: RedactComponent,
  human: boolean,
  templateExposures?: readonly string[],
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
    if (key === "hostExposures" && templateExposures !== undefined) {
      push("Host exposure", exposureRows(templateExposures));
    } else if (key === "failures") {
      if (description.failureLines.length > 0) out.push([key, description.failureLines.join("\n")]);
    } else if (path !== undefined) {
      push(key, path);
    } else if (key === "issues") {
      const text = description.ownIssueLines.join("\n");
      if (text) out.push([key, `\n${text}`]);
    } else if (
      key === "items" &&
      error._tag === "HostApprovalRequiredError" &&
      Schema.is(HostApprovalRequiredError.fields.items)(value)
    ) {
      if (human && wasDeclined(value)) continue;
      const root = asString(error.appRoot) ?? "";
      const items = value.map((item) => hostApprovalItemLines(item, root).map(redact).join("\n"));
      out.push([key, `\n${items.join("\n\n")}\n`]);
    } else if (key === "listener" && Schema.is(ListenerObservation)(value)) {
      const ports = [...new Set(value.listening.map((binding) => binding.port))];
      push(
        key,
        `${value.state} on ${value.port} (observed ${ports.length === 0 ? "none" : ports.join(", ")})`,
      );
    } else if (key === "logTail") {
      const tail = logTailField(value);
      if (tail !== undefined) push(...tail);
    } else if (key === "holders" && isRouterPortHolderList(value)) {
      push(key, value.map(formatRouterPortHolder).join("\n"));
    } else if (key === "portReasons" && isRouterPortFailureList(value)) {
      push(key, value.map(formatRouterPortFailure).join("\n"));
    } else if (key === "outputTail" && typeof value === "string") {
      push(key, expandTabs(value));
    } else if (isScalar(value)) push(key, String(value));
    else if (Array.isArray(value) && value.every(isScalar)) push(key, value.join(", "));
  }
  return out;
};

const contextFields = (
  context: ProjectedFailure["failureContext"],
  redact: RedactComponent,
): ReadonlyArray<readonly [string, string]> =>
  Object.entries(context ?? {}).flatMap(([key, value]) => {
    const text = typeof value === "string" ? value : value.join(", ");
    return text === "" ? [] : [[key, redact(text)] as const];
  });

/** What failed or needs an answer, which reads before the advice about it. */
const LEADING_FIELDS: ReadonlySet<string> = new Set(["failures", "items"]);

export const renderPlainBugReport = (
  envelope: BugReportEnvelope,
  options: PlainBugReportOptions = {},
): string => {
  const renderText = (text: string) => text.split("\n").map(escapeDiagnosticText).join("\n");
  const renderAdvice = (item: Pick<BugReportEnvelope, "remediation" | typeof plainRemediation>) =>
    (item[plainRemediation] ?? item.remediation)
      .split("\n")
      .map((line) => `  ↳ ${escapeDiagnosticText(line)}`);
  const { columns } = options;
  const renderLeading = (value: string) =>
    columns === undefined
      ? renderText(value)
      : renderText(value)
          .split("\n")
          .flatMap((line) => wrapIndentedToWidth(line, columns))
          .join("\n");
  const lines = [renderText(envelope.body)];
  for (const [key, value] of envelope.extra) if (LEADING_FIELDS.has(key)) lines.push(renderLeading(value));
  const steps = envelope[plainSteps] ?? [];
  if (steps.length > 0)
    lines.push("This would:", ...steps.map((step) => `  - ${escapeDiagnosticText(step)}`));
  lines.push(...renderAdvice(envelope));
  for (const error of envelope.additionalErrors ?? []) {
    const label = { rollback: "Rollback also failed", cleanup: "Cleanup also failed", peer: "Also failed" }[
      error.role
    ];
    lines.push(`${label} (${renderText(error.code)}): ${renderText(error.body).replaceAll("\n", "\n  ")}`);
    for (const [key, value] of error.extra) if (LEADING_FIELDS.has(key)) lines.push(renderLeading(value));
    lines.push(...renderAdvice(error));
    for (const [key, value] of error.extra)
      if (!LEADING_FIELDS.has(key))
        lines.push(`  ${renderText(key)}: ${renderText(value).replaceAll("\n", "\n  ")}`);
  }
  const details = [`code: ${renderText(envelope.code)}`, `commandId: ${renderText(envelope.commandId)}`];
  if (envelope.appId !== undefined) details.push(`appId: ${renderText(envelope.appId)}`);
  if (envelope.providerId !== undefined) details.push(`providerId: ${renderText(envelope.providerId)}`);
  for (const [key, value] of envelope.extra)
    if (
      !LEADING_FIELDS.has(key) &&
      !(key === "steps" && envelope.code === "CommandConfirmationError") &&
      value !== ""
    )
      details.push(`${renderText(key)}: ${renderText(value)}`);
  if (options.usage !== true)
    details.push(`logsDir: ${renderText(envelope.logsDir)}`, `cacheDir: ${renderText(envelope.cacheDir)}`);
  return [...lines, ...details].join("\n");
};

export const renderJsonBugReport = (envelope: BugReportEnvelope): string => {
  const { extra, issues, failures, additionalErrors, ...base } = envelope;
  const fields = Object.fromEntries(
    extra.filter(
      ([key]) =>
        key !== "issues" &&
        key !== "failures" &&
        !(key === "items" && envelope.items !== undefined) &&
        !(key === "holders" && envelope.holders !== undefined) &&
        !(key === "portReasons" && envelope.portReasons !== undefined),
    ),
  );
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
            ...Object.fromEntries(
              additionalExtra.filter(
                ([key]) =>
                  key !== "issues" &&
                  !(key === "holders" && error.holders !== undefined) &&
                  !(key === "portReasons" && error.portReasons !== undefined),
              ),
            ),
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

const redactedRouterPortHolders = (
  value: unknown,
  redactor: Redactor,
): ReadonlyArray<RouterPortHolder> | undefined => {
  if (!isRouterPortHolderList(value)) return undefined;
  const redacted = redactor.redactValue(value);
  return Schema.is(RouterPortHolderList)(redacted) ? redacted : undefined;
};

const redactedRouterPortFailures = (
  value: unknown,
  redactor: Redactor,
): ReadonlyArray<RouterPortFailure> | undefined => {
  if (!isRouterPortFailureList(value)) return undefined;
  const redacted = redactor.redactValue(value);
  return Schema.is(RouterPortFailureList)(redacted) ? redacted : undefined;
};

const humanAdvice = (diagnostics: readonly (typeof TaggedErrorJson.Type)[]): string => {
  const kept: string[] = [];
  const keptSentences = new Set<string>();
  let hasDoctorAdvice = false;
  for (const block of socketAdvice(diagnostics)) {
    const text = block.trim();
    if (!text) continue;
    if (text.includes("\n")) {
      if (keptSentences.has(text) || kept.some((outer) => outer.trim() === text)) continue;
      kept.push(block);
      keptSentences.add(text);
      if (recommendsDoctorCommand(text)) hasDoctorAdvice = true;
      continue;
    }
    const blockSentences = splitGuidanceSentences(text);
    const trimmed = hasDoctorAdvice
      ? blockSentences.filter((sentence) => !isGenericDoctorOnlySentence(sentence))
      : blockSentences;
    if (trimmed.length === 0) continue;
    if (trimmed.every((sentence) => keptSentences.has(sentence))) continue;
    const emitted = trimmed.length === blockSentences.length ? block : trimmed.join(" ");
    if (
      kept.some((outer) => {
        const candidate = outer.trim();
        return candidate === emitted.trim() || (emitted.endsWith(".") && candidate.startsWith(`${emitted} `));
      })
    )
      continue;
    kept.push(emitted);
    for (const sentence of trimmed) {
      keptSentences.add(sentence);
      if (recommendsDoctorCommand(sentence)) hasDoctorAdvice = true;
    }
  }
  return kept.join(kept.some((block) => block.includes("\n")) ? "\n" : " ");
};

export const buildBugReport = (
  input: {
    readonly error: unknown;
    readonly additionalErrors?: ProjectedFailure["additionalErrors"];
    readonly failureContext?: ProjectedFailure["failureContext"];
    readonly context: BugReportContext;
    readonly redactor?: Redactor;
    readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  },
  human = false,
): BugReportEnvelope => {
  const redactor =
    input.redactor ??
    createStandaloneRedactor("secrets", {
      hostEnv: { ...(input.hostEnv ?? process.env) },
    });
  const error = projectCommandDiagnostic(input.error, redactor);
  const templateExposures =
    human &&
    input.context.commandId === "apps:create" &&
    error._tag === "TemplatePolicyError" &&
    Schema.is(Schema.Array(Schema.String))(error.hostExposures) &&
    error.hostExposures.length > 0
      ? error.hostExposures
      : undefined;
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
      cacheDir = resolveLandoRoots({ env: input.hostEnv ?? process.env, coldConfig: ctx.coldConfig }, [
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
  const items = diagnostics
    .map((diagnostic) =>
      diagnostic._tag === "HostApprovalRequiredError" ? redactor.redactValue(diagnostic.items) : undefined,
    )
    .find(Schema.is(HostApprovalRequiredError.fields.items));
  const holders = diagnostics
    .map((diagnostic) => redactedRouterPortHolders(diagnostic.holders, redactor))
    .find((value) => value !== undefined);
  const portReasons = diagnostics
    .map((diagnostic) => redactedRouterPortFailures(diagnostic.portReasons, redactor))
    .find((value) => value !== undefined);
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
      (fields, cause) => mergeExtraFields(fields, diagnosticFields(cause, redactor.redactString, human)),
      [],
    );
  const deepest = causes.at(-1);
  const extra = mergeExtraFields(
    [
      ...(deepest === undefined ? [] : [["cause", redactor.redactString(deepest._tag)] as const]),
      ...causeFields,
    ],
    [
      ...diagnosticFields(error, redactor.redactString, human, templateExposures),
      ...contextFields(input.failureContext, redactor.redactString),
    ],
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
    body:
      templateExposures === undefined
        ? redactor.redactString(text.message.join("\n"))
        : "The template declares host exposure. Nothing was written.",
    remediation: redactor.redactString(text.remediation.join(" ")),
    [plainRemediation]:
      templateExposures === undefined
        ? redactor.redactString(humanAdvice(diagnostics))
        : "Remove the exposure from the template before applying it.",
    appId: appId === undefined ? undefined : redactor.redactString(appId),
    providerId: providerId === undefined ? undefined : redactor.redactString(providerId),
    logsDir:
      cacheDir === undefined ? "Unavailable" : redactor.redactString(`${cacheDir.replace(/\/+$/u, "")}/logs`),
    cacheDir: cacheDir === undefined ? "Unavailable" : redactor.redactString(cacheDir),
    ...(issues.length === 0
      ? {}
      : { issues: Schema.decodeUnknownSync(Schema.Array(ValidationIssue))(redactor.redactValue(issues)) }),
    ...(Array.isArray(failures) && failures.length > 0 ? { failures } : {}),
    ...(items === undefined ? {} : { items }),
    ...(holders === undefined ? {} : { holders }),
    ...(portReasons === undefined ? {} : { portReasons }),
    [plainSteps]: refusedSteps(error, redactor.redactString),
    extra,
    ...(input.additionalErrors === undefined || input.additionalErrors.length === 0
      ? {}
      : {
          additionalErrors: input.additionalErrors.map(({ role, error: additionalError }) => {
            const additional = buildBugReport(
              {
                ...input,
                redactor,
                error: additionalError,
                additionalErrors: [],
                failureContext: undefined,
              },
              human,
            );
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
              ...(additional.holders === undefined ? {} : { holders: additional.holders }),
              ...(additional.portReasons === undefined ? {} : { portReasons: additional.portReasons }),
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
    readonly hostEnv?: Readonly<Record<string, string | undefined>>;
    readonly usage?: boolean;
    /** Where the report goes, when that can be a terminal. */
    readonly io?: Pick<RendererIO, "isTTY" | "terminalColumns"> | undefined;
  },
): string => {
  const envelope = buildBugReport(input, input.rendererMode !== "json");
  return input.rendererMode === "json"
    ? renderJsonBugReport(envelope)
    : renderPlainBugReport(envelope, {
        usage: input.usage === true,
        columns: input.io?.isTTY === true ? input.io.terminalColumns : undefined,
      });
};
