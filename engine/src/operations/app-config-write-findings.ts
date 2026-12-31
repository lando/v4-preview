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
  readonly redactValue?: boolean | undefined;
}

const findingKey = ({ path, message }: Pick<ValidationIssue, "path" | "message">) =>
  JSON.stringify([path, message]);

const toIssue = ({
  severity: _severity,
  scopes: _scopes,
  duplicateKey: _duplicateKey,
  ...issue
}: ConfigLintViolation): ValidationIssue => issue;

const sourceInFile = (file: string, { source }: ConfigLintViolation) =>
  source !== undefined && "file" in source && source.file === file ? source : undefined;

// The combined credential finding may point at an untouched key in the file it warns about.
const isSavedGitFinding = (file: string, finding: ConfigLintViolation) => {
  const { rule, reason } = finding;
  return (
    sourceInFile(file, finding) !== undefined &&
    (rule === "landofile.local-override-git" || rule === "env.committed-secret-literal") &&
    (reason === "local-file-tracked" || reason === "local-file-not-ignored")
  );
};

const findingsWarning = (
  { file, redactValue }: SavedAppConfig,
  severity: "error" | "warning",
  findings: readonly ConfigLintViolation[],
) => {
  const total = findings.length;
  const count = `${total} ${severity}${total === 1 ? "" : "s"}`;
  const includesSavedGitFinding = findings.some((finding) => isSavedGitFinding(file, finding));
  const remediation =
    total > LISTED_FINDINGS
      ? `Showing ${LISTED_FINDINGS} of ${total}. Run \`lando app:config:lint\` to see them all.`
      : "Run `lando app:config:lint` to check again.";
  return {
    code: "LANDO_CONFIG_LINT_FINDINGS" as const,
    message:
      severity === "error"
        ? `Saved, but the app's configuration has ${count}. Until you fix ${total === 1 ? "it" : "them"}, the app won't start or the affected tasks won't run.`
        : `Saved. Config lint has ${count} about ${includesSavedGitFinding ? "the saved configuration" : "what you changed"}.`,
    ...(redactValue ? {} : { issues: findings.slice(0, LISTED_FINDINGS).map(toIssue) }),
    remediation: redactValue ? "Run `lando app:config:lint` to see the findings." : remediation,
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
  if (Option.isNone(registry)) return;
  const linted = yield* withReadOnlyLandofile(
    captureCommandWarnings(appConfigLint({ cwd: saved.root })),
  ).pipe(
    Effect.provideService(PluginRegistry, registry.value),
    Effect.timeoutOption(LINT_BUDGET),
    Effect.catchCause(() => Effect.succeedNone),
  );
  if (Option.isNone(linted)) return;
  const changed = new Set(saved.changedPaths);
  const under = (path: ValidationIssuePath | undefined) =>
    path?.some((_, index) => changed.has(formatValidationIssuePath(path.slice(0, index + 1)))) ?? false;
  const atChange = (finding: ConfigLintViolation) =>
    under(finding.path) || under(sourceInFile(saved.file, finding)?.path);
  const reported = new Set(saved.reported.map(findingKey));
  const findings = linted.value.value.violations.filter((finding) => !reported.has(findingKey(finding)));
  const errors = findings
    .filter(({ severity }) => severity === "error")
    .toSorted((a, b) => Number(atChange(b)) - Number(atChange(a)));
  const savedGit = (finding: ConfigLintViolation) => isSavedGitFinding(saved.file, finding);
  const warnings = findings
    .filter((finding) => finding.severity === "warning" && (savedGit(finding) || atChange(finding)))
    .toSorted((a, b) => Number(savedGit(b)) - Number(savedGit(a)));
  yield* publishCommandWarnings([
    ...(errors.length === 0 ? [] : [findingsWarning(saved, "error", errors)]),
    ...(warnings.length === 0 ? [] : [findingsWarning(saved, "warning", warnings)]),
  ]);
});
