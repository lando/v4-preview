import { writeSync } from "node:fs";
import {
  type ConfigLintViolation,
  type ValidationIssue,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { captureCommandWarnings, publishCommandWarnings } from "../services/command-warnings.ts";
import { withReadOnlyLandofile } from "../services/landofile-live.ts";
import { appConfigLint } from "./app-config-lint.ts";

/**
 * TEMPORARY diagnostic tracing for the Windows `set-value-file-stdin` hang
 * (PR #4295), mirroring `valueFileDebug` in core's config-value-file.ts,
 * which engine cannot import. Env-gated, synchronous fd-2 writes, stage
 * names and counts only. Remove with the core tracing once diagnosed.
 */
export const configWriteDebug = (stage: string, detail = ""): void => {
  if (process.env.LANDO_VALUE_FILE_DEBUG !== "1") return;
  try {
    writeSync(
      2,
      `[lando-value-file-debug] elapsedMs=${Math.round(performance.now())} stage=${stage}${detail === "" ? "" : ` ${detail}`}\n`,
    );
  } catch {
    // A diagnostic line must never break or hang the command it observes.
  }
};

/** The write already succeeded, so a slow lint gives up instead of holding the command open. */
const LINT_BUDGET = "5 seconds";

/** Findings one warning lists; `context.total` and the remediation cover the rest. */
const LISTED_FINDINGS = 5;

interface SavedAppConfig {
  readonly root: string;
  readonly file: string;
  /** Changed locations in the saved file, spelled like `formatValidationIssuePath`. */
  readonly changedPaths: readonly string[];
  /** Issues this command already reported. */
  readonly reported: readonly ValidationIssue[];
}

const findingKey = ({ path, message }: Pick<ValidationIssue, "path" | "message">) =>
  JSON.stringify([path, message]);

const toIssue = ({
  severity: _severity,
  scopes: _scopes,
  duplicateKey: _duplicateKey,
  ...issue
}: ConfigLintViolation): ValidationIssue => issue;

const findingsWarning = (
  file: string,
  severity: "error" | "warning",
  findings: readonly ConfigLintViolation[],
) => {
  const total = findings.length;
  const count = `${total} ${severity}${total === 1 ? "" : "s"}`;
  return {
    code: "LANDO_CONFIG_LINT_FINDINGS" as const,
    message:
      severity === "error"
        ? `Saved, but the app's configuration has ${count}. Until you fix ${total === 1 ? "it" : "them"}, the app won't start or the affected tasks won't run.`
        : `Saved. Config lint has ${count} about what you changed.`,
    issues: findings.slice(0, LISTED_FINDINGS).map(toIssue),
    remediation:
      total > LISTED_FINDINGS
        ? `Showing ${LISTED_FINDINGS} of ${total}. Run \`lando app:config:lint\` to see them all.`
        : "Run `lando app:config:lint` to check again.",
    context: { file, severity, total: String(total) },
  };
};

/**
 * Lint the app after a write that changed it, and warn about what a run would refuse. Lint reads
 * cached includes only, and any failure or timeout stays silent: the write stands either way.
 * Without plugins no service type is known, so there is nothing to check against.
 */
export const warnSavedConfigFindings = Effect.fnUntraced(function* (saved: SavedAppConfig) {
  const registry = yield* Effect.serviceOption(PluginRegistry);
  // TEMPORARY value-file diagnostic (see configWriteDebug).
  configWriteDebug("lint-findings-entry", `registry=${Option.isSome(registry) ? "yes" : "no"}`);
  if (Option.isNone(registry)) return;
  configWriteDebug("lint-findings-lint-start");
  const linted = yield* withReadOnlyLandofile(
    captureCommandWarnings(appConfigLint({ cwd: saved.root })),
  ).pipe(
    Effect.provideService(PluginRegistry, registry.value),
    Effect.timeoutOption(LINT_BUDGET),
    Effect.catchCause(() => Effect.succeedNone),
  );
  // TEMPORARY value-file diagnostic (see configWriteDebug): outcome=none
  // means the lint timed out, failed, or was interrupted inside its budget.
  configWriteDebug(
    "lint-findings-lint-settled",
    Option.isNone(linted)
      ? "outcome=none"
      : `outcome=linted violations=${linted.value.value.violations.length}`,
  );
  if (Option.isNone(linted)) return;
  const changed = new Set(saved.changedPaths);
  const under = (path: ValidationIssuePath) =>
    path.some((_, index) => changed.has(formatValidationIssuePath(path.slice(0, index + 1))));
  const atChange = ({ path, source }: ConfigLintViolation) =>
    under(path) ||
    (source !== undefined && "file" in source && source.file === saved.file && under(source.path));
  const reported = new Set(saved.reported.map(findingKey));
  const findings = linted.value.value.violations.filter((finding) => !reported.has(findingKey(finding)));
  const errors = findings
    .filter(({ severity }) => severity === "error")
    .toSorted((a, b) => Number(atChange(b)) - Number(atChange(a)));
  const warnings = findings.filter((finding) => finding.severity === "warning" && atChange(finding));
  // TEMPORARY value-file diagnostic (see configWriteDebug).
  configWriteDebug("lint-findings-exit", `errors=${errors.length} warnings=${warnings.length}`);
  yield* publishCommandWarnings([
    ...(errors.length === 0 ? [] : [findingsWarning(saved.file, "error", errors)]),
    ...(warnings.length === 0 ? [] : [findingsWarning(saved.file, "warning", warnings)]),
  ]);
});
