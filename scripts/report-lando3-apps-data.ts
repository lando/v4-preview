import { detectConfigTranslators } from "@lando/landofile/config-translate";
import { validateConfigTranslateInput, validateConfigTranslateResult } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateDocumentSetInput } from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { buildDocumentSetShape } from "../core/src/cli/commands/app-config-translate-document-set.ts";
import { defectReason, diagnosticGroup, publicKey, refusalReason } from "./report-lando3-apps-privacy.ts";
import { namesRecipe, readAppDocuments, walkApps } from "./report-lando3-apps-source.ts";

type Outcome = "converted" | "blocked" | "refused" | "crashed";
type LintStatus = "valid" | "invalid" | "incomplete" | "failed";
type Counts = Readonly<Record<string, number>>;

interface AppRow {
  readonly path: string;
  readonly files: string;
  readonly recipeFiles: string;
  readonly outcome: Outcome;
  readonly reasons: readonly string[];
  readonly lint?: LintStatus;
}

export interface Report {
  readonly version: 1;
  readonly appsFound: number;
  readonly fileCombinations: Counts;
  readonly recipeFiles: Counts;
  readonly outcomes: Readonly<Record<Outcome, number>>;
  readonly reasons: Readonly<Record<Exclude<Outcome, "converted">, Counts>>;
  readonly diagnostics: {
    readonly byKind: Counts;
    readonly byMessage: Counts;
    readonly residualKeys: Counts;
  };
  readonly skipped: Counts;
  readonly lint?: {
    readonly outcomes: Readonly<Record<LintStatus, number>>;
    readonly findings: Counts;
    readonly skipped: Counts;
  };
  readonly apps?: readonly AppRow[];
}

const count = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
const sorted = (counts: Map<string, number>): Counts =>
  Object.fromEntries([...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0)));

interface ScanOptions {
  readonly roots: readonly string[];
  readonly exclude: ReadonlySet<string>;
  readonly lint: boolean;
  readonly showPaths: boolean;
}

export async function scanLando3Apps(translator: ConfigTranslatorShape, options: ScanOptions) {
  const lintConverted = options.lint
    ? (await import("./report-lando3-apps-lint.ts")).lintConverted
    : undefined;
  const files = new Map<string, number>();
  const recipeFiles = new Map<string, number>();
  const skipped = new Map<string, number>();
  const byKind = new Map<string, number>();
  const byMessage = new Map<string, number>();
  const residual = new Map<string, number>();
  const lintFindings = new Map<string, number>();
  const lintSkipped = new Map<string, number>();
  const outcomes = { converted: 0, blocked: 0, refused: 0, crashed: 0 };
  const lintOutcomes = { valid: 0, invalid: 0, incomplete: 0, failed: 0 };
  const reasons = {
    blocked: new Map<string, number>(),
    refused: new Map<string, number>(),
    crashed: new Map<string, number>(),
  };
  const apps: AppRow[] = [];
  let appsFound = 0;

  const recordDiagnostics = (diagnostics: readonly ConfigTranslateDiagnostic[]) => {
    const blocks = new Set<string>();
    for (const diagnostic of diagnostics) {
      const key = publicKey(diagnostic.keyPath);
      const group = diagnosticGroup(diagnostic);
      const message = `${group} (${key})`;
      count(byKind, diagnostic.kind);
      count(byMessage, `${diagnostic.kind}: ${message}`);
      if (group === "Conversion has no rule") count(residual, key);
      if (diagnostic.kind === "unsupported") blocks.add(message);
    }
    return blocks;
  };

  for (const root of options.roots) {
    for await (const app of walkApps(root, {
      exclude: options.exclude,
      skip: (reason) => count(skipped, reason),
    })) {
      const combination = app.paths.join("+");
      let recipes = "<none>";
      let stage = "read";
      let lint: LintStatus | undefined;
      const result = await (async (): Promise<
        { readonly outcome: Outcome; readonly reasons: readonly string[] } | undefined
      > => {
        try {
          const documents = await readAppDocuments(app, (reason) => count(skipped, reason));
          stage = "detect";
          const detected = await Effect.runPromise(detectConfigTranslators([translator], { documents }));
          if (detected.length === 0) {
            count(skipped, "no-legacy-match");
            return undefined;
          }
          recipes =
            documents
              .filter(namesRecipe)
              .map(({ sourceId }) => sourceId)
              .join("+") || "<none>";
          const selectedSourceIds = documents.map(({ sourceId }) => sourceId);
          const shape = buildDocumentSetShape({ sourceIds: selectedSourceIds, selected: undefined });
          const input: ConfigTranslateDocumentSetInput = {
            _tag: "landofile-document-set",
            ...shape,
            selectedSourceIds,
            documents,
            currentLowerV4Fragments: [],
          };
          stage = "translate";
          // Preserve diagnostics attached to a typed refusal as well as
          // diagnostics returned on success.
          const translated = await Effect.runPromise(
            Effect.fromResult(validateConfigTranslateInput(input)).pipe(
              Effect.flatMap(translator.translate),
              Effect.result,
            ),
          );
          if (Result.isFailure(translated)) {
            recordDiagnostics(translated.failure.diagnostics ?? []);
            return { outcome: "refused", reasons: [refusalReason(translated.failure)] };
          }
          const blocks = recordDiagnostics(translated.success.diagnostics);
          const checked = validateConfigTranslateResult(input, translated.success);
          if (Result.isFailure(checked))
            return { outcome: "refused", reasons: [refusalReason(checked.failure)] };
          if (blocks.size > 0) return { outcome: "blocked", reasons: [...blocks].sort() };
          if (checked.success.outputs.length === 0)
            return { outcome: "refused", reasons: ["no-converted-layers"] };
          if (lintConverted !== undefined) {
            try {
              const checkedLint = await Effect.runPromise(
                lintConverted(checked.success.outputs).pipe(Effect.result),
              );
              if (Result.isFailure(checkedLint)) {
                count(lintFindings, checkedLint.failure._tag);
                lint = "failed";
              } else {
                for (const issue of checkedLint.success.violations)
                  count(lintFindings, `${issue.severity}: ${issue.rule} (${publicKey(issue.path)})`);
                for (const skip of checkedLint.success.skipped ?? [])
                  count(lintSkipped, `${skip.stage}/${skip.reason}`);
                lint = !checkedLint.success.valid
                  ? "invalid"
                  : checkedLint.success.skipped?.length
                    ? "incomplete"
                    : "valid";
              }
            } catch (error) {
              count(lintFindings, `defect: ${defectReason(error)}`);
              lint = "failed";
            }
            lintOutcomes[lint]++;
          }
          return { outcome: "converted", reasons: [] };
        } catch (error) {
          return { outcome: "crashed", reasons: [`${stage}: ${defectReason(error)}`] };
        }
      })();
      if (result === undefined) continue;
      appsFound++;
      count(files, combination);
      count(recipeFiles, recipes);
      outcomes[result.outcome]++;
      if (result.outcome !== "converted")
        for (const reason of result.reasons) count(reasons[result.outcome], reason);
      if (options.showPaths) {
        apps.push({
          path: app.root,
          files: combination,
          recipeFiles: recipes,
          ...result,
          ...(lint === undefined ? {} : { lint }),
        });
      }
    }
  }
  const report: Report = {
    version: 1,
    appsFound,
    fileCombinations: sorted(files),
    recipeFiles: sorted(recipeFiles),
    outcomes,
    reasons: {
      crashed: sorted(reasons.crashed),
      refused: sorted(reasons.refused),
      blocked: sorted(reasons.blocked),
    },
    diagnostics: { byKind: sorted(byKind), byMessage: sorted(byMessage), residualKeys: sorted(residual) },
    skipped: sorted(skipped),
    ...(options.lint
      ? { lint: { outcomes: lintOutcomes, findings: sorted(lintFindings), skipped: sorted(lintSkipped) } }
      : {}),
    ...(options.showPaths
      ? { apps: apps.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) }
      : {}),
  };
  return { report, exitCode: outcomes.crashed > 0 ? 1 : 0 };
}
