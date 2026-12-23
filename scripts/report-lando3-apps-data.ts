import { detectConfigTranslators } from "@lando/landofile/config-translate";
import { validateConfigTranslateResult } from "@lando/sdk/landofile";
import type { ConfigTranslateDocument, ConfigTranslateDocumentSetInput } from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { buildDocumentSetShape } from "../core/src/cli/commands/app-config-translate-document-set.ts";
import {
  type Finding,
  type Parsed,
  diagnosticFinding,
  publicKey,
  refusalFinding,
  valueAt,
} from "./report-lando3-apps-privacy.ts";
import { readAppDocuments, snapshot, walkApps } from "./report-lando3-apps-source.ts";

async function translate(
  translator: ConfigTranslatorShape,
  documents: readonly ConfigTranslateDocument[],
  parsed: Parsed,
) {
  const ids = documents.map(({ sourceId }) => sourceId);
  const input: ConfigTranslateDocumentSetInput = {
    ...buildDocumentSetShape({ sourceIds: ids, selected: undefined }),
    _tag: "landofile-document-set",
    documents,
    selectedSourceIds: ids,
    currentLowerV4Fragments: [],
  };
  const result = await Effect.runPromise(translator.translate(input).pipe(Effect.result));
  const diagnostics = Result.isFailure(result)
    ? (result.failure.diagnostics ?? [])
    : result.success.diagnostics;
  const checked = Result.isFailure(result) ? result : validateConfigTranslateResult(input, result.success);
  const findings = diagnostics.map((note) => ({ ...diagnosticFinding(note, parsed), kind: note.kind }));
  const residual = diagnostics
    .filter(({ message }) => message.startsWith("Conversion has no rule for "))
    .map(({ keyPath }) => publicKey(keyPath));
  const blocks = findings.filter(({ kind }) => kind === "unsupported");
  const refused = Result.isFailure(checked) ? refusalFinding(checked.failure, parsed) : undefined;
  const outputs = Result.isSuccess(checked) && !blocks.length ? checked.success.outputs : [];
  const status = refused ? "refused" : blocks.length ? "blocked" : outputs.length ? "converted" : "refused";
  const reasons = refused
    ? [refused]
    : blocks.length
      ? blocks
      : outputs.length
        ? []
        : [{ group: "no-converted-layers", message: "" }];
  return { status, outputs, findings, residual, reasons } as const;
}

interface Options {
  readonly roots: readonly string[];
  readonly exclude: ReadonlySet<string>;
  readonly lint: boolean;
  readonly showPaths: boolean;
}
export type Report = Awaited<ReturnType<typeof scanLando3Apps>>["report"];

export async function scanLando3Apps(translator: ConfigTranslatorShape, options: Options) {
  const lint = options.lint ? (await import("./report-lando3-apps-lint.ts")).lintConverted : undefined;
  const counts = new Map<string, Map<string, number>>();
  const tally = (bucket: string, keys: readonly string[]) => {
    const groups = counts.get(bucket) ?? new Map<string, number>();
    for (const key of new Set(keys)) groups.set(key, (groups.get(key) ?? 0) + 1);
    counts.set(bucket, groups);
  };
  const get = (bucket: string) =>
    Object.fromEntries([...(counts.get(bucket) ?? [])].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)));
  const skip = (reason: string) => tally("skips", [reason]);
  const messages = new Map<string, Set<string>>();
  const record = (notes: readonly Finding[]) => {
    if (!options.showPaths) return;
    for (const { group, message } of notes) {
      if (!message) continue;
      const texts = messages.get(group) ?? new Set<string>();
      messages.set(group, texts.add(message));
    }
  };
  const outcomes = { converted: 0, blocked: 0, refused: 0, crashed: 0 };
  const lintOutcomes = { valid: 0, invalid: 0, incomplete: 0, failed: 0 };
  const seen = new Set<string>();
  const apps = [];
  let copiesFolded = 0;
  for (const root of options.roots) {
    for await (const app of walkApps(root, { exclude: options.exclude, skip })) {
      let stage = "read";
      let recipe = "<none>";
      let status: keyof typeof outcomes = "crashed";
      let reasons: readonly string[] = [];
      let linted: Awaited<ReturnType<NonNullable<typeof lint>>> | undefined;
      try {
        const documents = await readAppDocuments(app, skip);
        stage = "detect";
        if (!(await Effect.runPromise(detectConfigTranslators([translator], { documents }))).length) {
          skip("no-legacy-match");
          continue;
        }
        const { parsed, identity } = snapshot(documents);
        if (documents.length === app.paths.length && seen.has(identity)) {
          copiesFolded++;
          continue;
        }
        if (documents.length === app.paths.length) seen.add(identity);
        recipe =
          [...parsed.values()]
            .filter(({ value }) => typeof valueAt(value, ["recipe"]) === "string")
            .map(({ file }) => file)
            .join("+") || "<none>";
        stage = "translate";
        const result = await translate(translator, documents, parsed);
        status = result.status;
        reasons = result.reasons.map(({ group }) => group);
        tally(
          "kind",
          result.findings.map(({ kind }) => kind),
        );
        tally(
          "group",
          result.findings.map(({ group }) => group),
        );
        tally("residual", result.residual);
        const notes = [...result.findings, ...result.reasons];
        tally(
          "missing",
          notes.flatMap(({ missing }) => (missing ? [missing] : [])),
        );
        record(notes);
        if (status === "converted" && lint) {
          linted = await lint(result.outputs);
          lintOutcomes[linted.status]++;
          tally(
            "lint",
            linted.findings.map(({ group }) => group),
          );
          tally("invalid", linted.invalid);
          tally("lint-skips", linted.skipped);
          record(linted.findings);
        }
      } catch (error) {
        status = "crashed";
        const name =
          error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "Error";
        reasons = [`${stage}: ${name}`];
      }
      outcomes[status]++;
      tally(status, reasons);
      tally("files", [app.paths.join("+")]);
      tally("recipes", [recipe]);
      if (options.showPaths)
        apps.push({
          path: app.root,
          outcome: status,
          reasons: [...new Set(reasons)].sort(),
          lint: linted?.status,
          invalid: linted?.invalid,
        });
    }
  }
  const report = {
    version: 2,
    copiesFolded,
    appsFound: Object.values(outcomes).reduce((a, b) => a + b),
    fileCombinations: get("files"),
    recipeFiles: get("recipes"),
    outcomes,
    reasons: { crashed: get("crashed"), refused: get("refused"), blocked: get("blocked") },
    diagnostics: {
      byKind: get("kind"),
      byGroup: get("group"),
      residualKeys: get("residual"),
      missingVersions: get("missing"),
    },
    skipped: get("skips"),
    ...(lint && {
      lint: {
        outcomes: lintOutcomes,
        findings: get("lint"),
        invalidFindings: get("invalid"),
        skipped: get("lint-skips"),
      },
    }),
    ...(options.showPaths && {
      apps,
      messages: Object.fromEntries([...messages].map(([key, values]) => [key, [...values].sort()])),
    }),
  };
  return { report, exitCode: outcomes.crashed ? 1 : 0 };
}
