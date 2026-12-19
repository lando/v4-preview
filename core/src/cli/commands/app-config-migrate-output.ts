import { LandofileLayer, RecipeHunkClassification, RecipeHunkKind, RecipeProducer } from "@lando/sdk/schema";
import {
  type UiKvItem,
  type UiRow,
  type UiSection,
  type UiTone,
  uiDocument,
  uiKv,
  uiRows,
  uiSection,
} from "@lando/sdk/ui";
import { Schema } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";

/**
 * Why migrate refuses to touch the Landofile before any edge runs.
 *
 * These are opaque or unreadable inputs: the chain never starts, so nothing is
 * committed. Distinct from a hunk that blocks mid-chain after a satisfied prefix.
 */
export const MigrateBlockedReason = Schema.Literals([
  "programmatic-landofile",
  "includes-present",
  "bare-provenance",
  "invalid-provenance",
  "unknown-recipe",
  "invalid-service-map",
]);
export type MigrateBlockedReason = typeof MigrateBlockedReason.Type;

/**
 * Why one migration hunk refused to apply against the current file.
 *
 * Carried only when classification is `blocking` so machine consumers can branch
 * without scraping remediation prose.
 */
export const MigrateHunkBlockReason = Schema.Literals([
  "site-taken-over",
  "value-conflict",
  "layer-not-owned",
  "render-failed",
  "hunk-snapshot-mismatch",
  "rename-target-collision",
  "rename-source-missing",
  "declined",
]);
export type MigrateHunkBlockReason = typeof MigrateHunkBlockReason.Type;

/** One classified hunk inside a migration edge, ready for machine output. */
export const MigrateHunkResult = Schema.Struct({
  id: Schema.String,
  kind: RecipeHunkKind,
  layer: LandofileLayer,
  path: Schema.String,
  mappedPath: Schema.String,
  classification: RecipeHunkClassification,
  reason: Schema.optionalKey(MigrateHunkBlockReason),
  remediation: Schema.optionalKey(Schema.String),
});
export type MigrateHunkResult = typeof MigrateHunkResult.Type;

/**
 * One edge in the ordered chain with every hunk already classified.
 *
 * `from`/`to` are stable versioned producer keys; status is the edge verdict
 * after classification (`skipped` means a later edge after a block).
 */
export const MigrateEdgeResult = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  status: Schema.Literals(["satisfied", "blocked", "skipped"]),
  hunks: Schema.Array(MigrateHunkResult),
});
export type MigrateEdgeResult = typeof MigrateEdgeResult.Type;

export const AppConfigMigrateResultSchema = Schema.Struct({
  mode: Schema.Literals(["write", "dry-run"]),
  status: Schema.Literals(["committed", "partial", "blocked", "no-op"]),
  landofilePath: Schema.String,
  target: Schema.optionalKey(RecipeProducer),
  recorded: Schema.optionalKey(RecipeProducer),
  committed: Schema.optionalKey(RecipeProducer),
  noMutation: Schema.optionalKey(Schema.Literals(["missing-old-snapshot", "already-current"])),
  blocked: Schema.optionalKey(
    Schema.Struct({
      reason: MigrateBlockedReason,
      detail: Schema.String,
      remediation: Schema.String,
    }),
  ),
  edges: Schema.Array(MigrateEdgeResult),
  next: Schema.String,
});

export type AppConfigMigrateResult = typeof AppConfigMigrateResultSchema.Type;

const START_LINE = "run `lando start`";

const formatProducer = (label: string, producer: RecipeProducer): readonly string[] => [
  `${label}: ${producer.recipeId} ${producer.manifestVersion}`,
  `Producer: ${producer.sourceKind} ${producer.packageName}`,
  `Digest: ${producer.contentDigest}`,
];

const formatHunkLine = (
  edge: { readonly from: string; readonly to: string },
  hunk: MigrateHunkResult,
): string => {
  const base = `${edge.from} -> ${edge.to}: ${hunk.kind} ${hunk.path} [${hunk.classification}]`;
  if (hunk.classification !== "blocking" || hunk.reason === undefined) return base;
  return `${base} (${hunk.reason})`;
};

/**
 * Human report for the active renderer.
 *
 * Dry-run still prints the complete ordered hunk set so the reader can audit
 * every edit before writing. Committed and partial runs always end with the
 * start instruction so the next step is unambiguous.
 */
const migrateStatusTone = (status: AppConfigMigrateResult["status"]): UiTone => {
  switch (status) {
    case "committed":
      return "ok";
    case "no-op":
      return "info";
    case "partial":
      return "warn";
    case "blocked":
      return "error";
  }
};

const edgeStatusTone = (status: MigrateEdgeResult["status"]): UiTone =>
  status === "satisfied" ? "ok" : status === "blocked" ? "error" : "skipped";

const hunkTone = (classification: MigrateHunkResult["classification"]): UiTone =>
  classification === "blocking" ? "error" : classification === "retained-option" ? "info" : "ok";

const producerKv = (label: string, producer: RecipeProducer): UiKvItem[] => [
  { label, value: `${producer.recipeId} ${producer.manifestVersion}` },
  { label: `${label} producer`, value: `${producer.sourceKind} ${producer.packageName}` },
  { label: `${label} digest`, value: producer.contentDigest },
];

export const renderAppConfigMigrateResult = (result: AppConfigMigrateResult, ctx?: RenderContext): string => {
  const kv: UiKvItem[] = [{ label: "Landofile", value: result.landofilePath }];
  if (result.target !== undefined) kv.push(...producerKv("Target", result.target));
  if (result.recorded !== undefined) kv.push(...producerKv("Recorded", result.recorded));
  if (result.committed !== undefined) kv.push(...producerKv("Committed", result.committed));
  kv.push({ label: "Status", value: result.status, tone: migrateStatusTone(result.status) });
  if (result.status === "no-op") {
    const why =
      result.noMutation === "missing-old-snapshot"
        ? "no old snapshot to migrate from"
        : result.noMutation === "already-current"
          ? "already current"
          : "nothing to do";
    kv.push({ label: "Reason", value: why, muted: true });
  }
  if (result.blocked !== undefined) {
    kv.push({
      label: "Blocked",
      value: result.blocked.reason,
      tone: "error",
      detail: result.blocked.detail,
      remedy: result.blocked.remediation,
    });
  }
  const sections: UiSection[] = result.edges.map((edge) => {
    const rows: UiRow[] = edge.hunks.map((hunk) => ({
      label: `${hunk.kind} ${hunk.path}`,
      tone: hunkTone(hunk.classification),
      value:
        hunk.classification === "blocking" && hunk.reason !== undefined
          ? `${hunk.classification} (${hunk.reason})`
          : hunk.classification,
      ...(hunk.classification === "blocking" && hunk.remediation !== undefined
        ? { remedy: hunk.remediation }
        : {}),
    }));
    return uiSection(`${edge.from} -> ${edge.to} (${edge.status})`, [uiRows(rows)], {
      tone: edgeStatusTone(edge.status),
    });
  });
  const nextSteps: string[] = [];
  if (result.next.length > 0 && result.next !== START_LINE) nextSteps.push(result.next);
  if (result.status === "committed" || result.status === "partial") nextSteps.push("lando start");
  return renderUiResult(
    uiDocument({
      title: result.mode === "dry-run" ? "Config migration (dry run)" : "Config migration",
      tone: migrateStatusTone(result.status),
      subtitle: result.mode === "dry-run" ? `${result.status} · nothing written` : result.status,
      blocks: [uiKv(kv)],
      ...(sections.length === 0 ? {} : { sections }),
      ...(nextSteps.length === 0 ? {} : { nextSteps }),
    }),
    ctx,
    () => {
      const lines: string[] = [`Landofile: ${result.landofilePath}`];
      if (result.target !== undefined) lines.push(...formatProducer("Target", result.target));

      if (result.recorded !== undefined) {
        lines.push(...formatProducer("Recorded", result.recorded));
      }
      if (result.committed !== undefined) {
        lines.push(...formatProducer("Committed", result.committed));
      }

      lines.push(`Status: ${result.status}`);
      if (result.mode === "dry-run") lines.push("Dry-run: nothing was written.");

      if (result.status === "no-op") {
        const why =
          result.noMutation === "missing-old-snapshot"
            ? "no old snapshot to migrate from"
            : result.noMutation === "already-current"
              ? "already current"
              : "nothing to do";
        lines.push(`Nothing changed: ${why}.`);
      }

      if (result.blocked !== undefined) {
        lines.push(`Blocked (${result.blocked.reason}): ${result.blocked.detail}`);
        lines.push(`  ${result.blocked.remediation}`);
      }

      for (const edge of result.edges) {
        lines.push(`Edge: ${edge.from} -> ${edge.to} (${edge.status})`);
        for (const hunk of edge.hunks) {
          lines.push(`  ${formatHunkLine(edge, hunk)}`);
          if (hunk.classification === "blocking" && hunk.remediation !== undefined) {
            lines.push(`    ${hunk.remediation}`);
          }
        }
      }

      if (result.next.length > 0 && result.next !== START_LINE) lines.push(result.next);
      if (result.status === "committed" || result.status === "partial") lines.push(START_LINE);

      return lines.join("\n");
    },
  );
};
