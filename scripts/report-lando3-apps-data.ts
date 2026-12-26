import { detectConfigTranslators } from "@lando/landofile/config-translate";
import { validationErrorFromCause } from "@lando/landofile/validation";
import { mapFailures } from "@lando/sdk/command-result";
import {
  LANDOFILE_LAYER_ORDER,
  LANDOFILE_LEADING_COMMENT_BLOCKS,
  decodeLandofileLayer,
  isPlainRecord,
  landofileLayerRank,
  parseLandofile,
  validateConfigTranslateResult,
} from "@lando/sdk/landofile";
import {
  type ConfigTranslateDocument,
  type ConfigTranslateDocumentSetInput,
  LandofileAuthoringFragmentNative,
  type LandofileLayer,
} from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import { readLando4Layers } from "../core/src/cli/commands/app-config-translate-document-set.ts";
import { isResidualDiagnostic } from "../plugins/lando3/src/claims.ts";
import {
  type Finding,
  type Parsed,
  diagnosticFinding,
  publicKey,
  refusalFinding,
  valueAt,
} from "./report-lando3-apps-privacy.ts";
import { type AppFiles, readAppDocuments, snapshot, walkApps } from "./report-lando3-apps-source.ts";

async function translate(
  translator: ConfigTranslatorShape,
  appRoot: string,
  documents: readonly ConfigTranslateDocument[],
  parsed: Parsed,
) {
  const lando4 = await Effect.runPromise(readLando4Layers({ appRoot, documents }));
  const input: ConfigTranslateDocumentSetInput = {
    _tag: "landofile-document-set",
    mode: "full",
    documents,
    selectedSourceIds: documents.map(({ sourceId }) => sourceId),
    currentLowerV4Fragments: lando4.fragments,
    writableLayerIds: LANDOFILE_LAYER_ORDER,
  };
  const result = await Effect.runPromise(translator.translate(input).pipe(Effect.result));
  const diagnostics = Result.isFailure(result)
    ? (result.failure.diagnostics ?? [])
    : result.success.diagnostics;
  const checked = Result.isFailure(result) ? result : validateConfigTranslateResult(input, result.success);
  const findings = diagnostics.map((note) => ({ ...diagnosticFinding(note, parsed), kind: note.kind }));
  const residual = diagnostics.filter(isResidualDiagnostic).map(({ keyPath }) => publicKey(keyPath));
  const summary = { findings, residual };
  if (Result.isFailure(checked))
    return {
      ...summary,
      status: "refused",
      outputs: [],
      reasons: [refusalFinding(checked.failure, parsed)],
    } as const;
  const blocks = findings.filter(({ kind }) => kind === "unsupported");
  if (blocks.length) return { ...summary, status: "blocked", outputs: [], reasons: blocks } as const;
  const { outputs } = checked.success;
  const isReplaced = (layer: LandofileLayer) => outputs.some(({ targetLayer }) => targetLayer === layer);
  const highest = Math.max(...outputs.map(({ targetLayer }) => landofileLayerRank(targetLayer)));
  // The converter writes nothing when it can't check its output against a file that loads first.
  if (lando4.unreadable.some(({ layer }) => !isReplaced(layer) && landofileLayerRank(layer) < highest))
    return {
      ...summary,
      status: "refused",
      outputs: [],
      reasons: [{ group: "unreadable-lando4-layer", message: "" }],
    } as const;
  const kept = lando4.fragments
    .filter(({ layerId }) => !isReplaced(layerId))
    .map(({ layerId, fragment }) => ({ targetLayer: layerId, fragment }));
  return outputs.length
    ? ({ ...summary, status: "converted", outputs: [...kept, ...outputs], reasons: [] } as const)
    : ({
        ...summary,
        status: "refused",
        outputs,
        reasons: [{ group: "no-converted-layers", message: "" }],
      } as const);
}

interface Options {
  readonly roots: readonly string[];
  readonly exclude: ReadonlySet<string>;
  readonly lint: boolean;
  readonly showPaths: boolean;
}
export type Report = Awaited<ReturnType<typeof scanLando3Apps>>["report"];
type Lint = typeof import("./report-lando3-apps-lint.ts").lintConverted;
type Inspection = {
  readonly translator: ConfigTranslatorShape;
  readonly lint?: Lint;
  readonly seen: Set<string>;
};

/**
 * Whether the whole app is Lando 4: a file says so, and Lando 4 accepts every file it reads. A `lando`
 * range alone isn't enough, because files in Lando 3 form can set it too. A recipe block or Lando's own
 * header is, even in a file with errors. A plain recipe name in a marked file is a mistake, not a Lando 3 app.
 */
async function isLando4App(app: AppFiles, documents: readonly ConfigTranslateDocument[], parsed: Parsed) {
  let isMarked = app.hasTypeScript;
  for (const { sourceId, bytes } of documents) {
    // Lando 4 never reads this one.
    if (sourceId === ".lando.recipe.yml") continue;
    const value = parsed.get(sourceId)?.value;
    const content = new TextDecoder().decode(bytes);
    const isWrittenByLando4 =
      isPlainRecord(valueAt(value, ["recipe"])) ||
      content.startsWith(LANDOFILE_LEADING_COMMENT_BLOCKS["editor-schema"][0]);
    const says4 = isWrittenByLando4 || typeof valueAt(value, ["lando"]) === "string";
    const namesRecipe = typeof valueAt(value, ["recipe"]) === "string";
    if (namesRecipe && !says4) return false;
    isMarked ||= says4;
    if (isWrittenByLando4) continue;
    const native = parseLandofile({ file: sourceId, content, cwd: "." }).pipe(
      Effect.map((authored) =>
        namesRecipe && isPlainRecord(authored)
          ? Object.fromEntries(Object.entries(authored).filter(([key]) => key !== "recipe"))
          : authored,
      ),
      Effect.flatMap((authored) =>
        decodeLandofileLayer(sourceId, authored, (plain) =>
          Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(plain, {
            onExcessProperty: "error",
          }).pipe(mapFailures((cause) => validationErrorFromCause(sourceId, plain, cause))),
        ),
      ),
    );
    if (Result.isFailure(await Effect.runPromise(Effect.result(native)))) return false;
  }
  return isMarked;
}

async function inspect(app: AppFiles, context: Inspection) {
  let stage = "read";
  let recipe = "<none>";
  try {
    const read = await readAppDocuments(app);
    if (read.kind === "unreadable") return read;
    const { documents } = read;
    stage = "parse";
    const captured = snapshot(documents, app.root);
    if (captured.kind === "unparseable") return captured;
    const { parsed, identity } = captured;
    stage = "detect";
    if (await isLando4App(app, documents, parsed)) return { kind: "already-lando4" } as const;
    const recipeFiles = [...parsed.values()]
      .filter(({ value }) => typeof valueAt(value, ["recipe"]) === "string")
      .map(({ file }) => file);
    const matches = await Effect.runPromise(detectConfigTranslators([context.translator], { documents }));
    // A `possible` match also fits a Lando 4 file, so it isn't evidence of a Lando 3 app.
    const isLegacy = recipeFiles.length > 0 || matches.some(({ confidence }) => confidence !== "possible");
    if (!isLegacy) return { kind: "no-legacy-match" } as const;
    if (context.seen.has(identity)) return { kind: "copy" } as const;
    context.seen.add(identity);
    recipe = recipeFiles.join("+") || "<none>";
    stage = "translate";
    const { outputs, ...result } = await translate(context.translator, app.root, documents, parsed);
    const linted = result.status === "converted" ? await context.lint?.(outputs) : undefined;
    return { kind: "app", recipe, ...result, linted } as const;
  } catch (error) {
    const name =
      error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "Error";
    const reason = `${stage}: ${name}`;
    // Nothing has shown yet that this is a Lando 3 app, or a new one.
    if (stage !== "translate") return { kind: "undetected", reasons: [reason] } as const;
    return {
      kind: "app",
      status: "crashed",
      recipe,
      findings: [],
      residual: [],
      linted: undefined,
      reasons: [{ group: reason, message: "" }],
    } as const;
  }
}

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
  const context = { translator, ...(lint && { lint }), seen: new Set<string>() };
  const apps = [];
  let copiesFolded = 0;
  const failedSets = { unreadable: 0, unparseable: 0, undetected: 0 };
  const seenUnparseable = new Set<string>();
  for await (const app of walkApps(options.roots, options.exclude)) {
    if (app === "unreadable-directory") {
      skip(app);
      continue;
    }
    const result = await inspect(app, context);
    switch (result.kind) {
      case "copy":
        copiesFolded++;
        continue;
      case "no-legacy-match":
      case "already-lando4":
        skip(result.kind);
        continue;
      case "unparseable":
      case "unreadable":
      case "undetected":
        if (result.kind === "unparseable") {
          if (seenUnparseable.has(result.identity)) continue;
          seenUnparseable.add(result.identity);
        }
        failedSets[result.kind]++;
        tally(result.kind, result.reasons);
        if (options.showPaths) apps.push({ path: app.root, outcome: result.kind, reasons: result.reasons });
        continue;
      case "app":
        break;
      default:
        result satisfies never;
    }
    const { status, findings, residual, recipe, linted } = result;
    const reasons = result.reasons.map(({ group }) => group);
    const notes: readonly Finding[] = [...findings, ...result.reasons];
    tally(
      "kind",
      findings.map(({ kind }) => kind),
    );
    tally(
      "group",
      findings.map(({ group }) => group),
    );
    tally(
      "missing",
      notes.flatMap(({ missing }) => (missing ? [missing] : [])),
    );
    tally("residual", residual);
    record(notes);
    if (linted) {
      lintOutcomes[linted.status]++;
      tally(
        "lint",
        linted.findings.map(({ group }) => group),
      );
      tally("invalid", linted.invalid);
      tally("lint-skips", linted.skipped);
      record(linted.findings);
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
  const report = {
    version: 2,
    copiesFolded,
    ...failedSets,
    appsFound: Object.values(outcomes).reduce((a, b) => a + b),
    fileCombinations: get("files"),
    recipeFiles: get("recipes"),
    outcomes,
    reasons: {
      crashed: get("crashed"),
      refused: get("refused"),
      blocked: get("blocked"),
      unreadable: get("unreadable"),
      unparseable: get("unparseable"),
      undetected: get("undetected"),
    },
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
  return { report, exitCode: outcomes.crashed || failedSets.undetected ? 1 : 0 };
}
