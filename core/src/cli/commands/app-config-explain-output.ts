import { maskedSelections, selectedValue } from "@lando/sdk/command-result";
import { RecipeOptionValue, RecipeProducer } from "@lando/sdk/schema";
import {
  type UiBlock,
  type UiField,
  type UiKvItem,
  type UiRow,
  type UiSection,
  uiDocument,
  uiKv,
  uiRows,
  uiSection,
  uiTable,
  uiText,
} from "@lando/sdk/ui";
import { Schema } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { countLabel } from "./panel-counts";

/**
 * Why semantic comparison against generated authoring data is unavailable.
 *
 * Each reason keeps the report honest about what could not be proven; the
 * bounded current facts the file itself carries are reported either way.
 */
export const ExplainBlockedReason = Schema.Literals([
  "no-recipe",
  "bare-provenance",
  "invalid-provenance",
  "programmatic-landofile",
  "includes-present",
  "unknown-recipe",
  "identity-mismatch",
  "render-failed",
  "invalid-service-map",
]);
export type ExplainBlockedReason = typeof ExplainBlockedReason.Type;

/** A current Landofile value site that references a recipe option. */
export const ExplainReference = Schema.Struct({
  path: Schema.String,
  expression: Schema.String,
});

/**
 * A generated site whose current value no longer carries the complete generated
 * expression. `currentValue` is the value the file holds now, never JSON text: a
 * secret has to be masked before quotes and escapes surround it. It is omitted when
 * the file no longer has the site.
 */
export const ExplainTakenOverSite = Schema.Struct({
  path: Schema.String,
  generatedExpression: Schema.String,
  currentValue: Schema.optionalKey(Schema.Unknown.annotate(selectedValue)),
});

export const ExplainOption = Schema.Struct({
  name: Schema.String,
  value: Schema.optionalKey(RecipeOptionValue),
  default: Schema.optionalKey(RecipeOptionValue),
  status: Schema.optionalKey(Schema.Literals(["accepted-by-value", "chosen-by-value"])),
  references: Schema.Array(ExplainReference),
  takenOver: Schema.Array(ExplainTakenOverSite),
});

export const ExplainComparison = Schema.Union([
  Schema.Struct({ status: Schema.Literal("matched"), snapshotVersion: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("blocked"),
    reason: ExplainBlockedReason,
    detail: Schema.String,
    remediation: Schema.String,
  }),
]);

export const ExplainServiceMapping = Schema.Struct({
  generated: Schema.String,
  current: Schema.String,
});

export const ExplainBounds = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("complete") }),
  Schema.Struct({
    _tag: Schema.Literal("truncated"),
    omitted: Schema.Struct({
      services: Schema.Number.pipe(
        Schema.check(Schema.isInt()),
        Schema.check(Schema.isGreaterThanOrEqualTo(0)),
      ),
      options: Schema.Number.pipe(
        Schema.check(Schema.isInt()),
        Schema.check(Schema.isGreaterThanOrEqualTo(0)),
      ),
      references: Schema.Number.pipe(
        Schema.check(Schema.isInt()),
        Schema.check(Schema.isGreaterThanOrEqualTo(0)),
      ),
      takenOver: Schema.Number.pipe(
        Schema.check(Schema.isInt()),
        Schema.check(Schema.isGreaterThanOrEqualTo(0)),
      ),
    }),
  }),
]);

export const AppConfigExplainResultSchema = Schema.Struct({
  landofilePath: Schema.String,
  form: Schema.Literals(["declarative", "programmatic", "bare", "absent"]),
  recipe: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      version: Schema.optionalKey(Schema.String),
      producer: Schema.optionalKey(RecipeProducer),
    }),
  ),
  comparison: ExplainComparison,
  bounds: ExplainBounds,
  services: Schema.Array(ExplainServiceMapping),
  options: Schema.Array(ExplainOption),
}).annotate(maskedSelections);

export type AppConfigExplainResult = typeof AppConfigExplainResultSchema.Type;

const formatValue = (value: unknown): string => JSON.stringify(value) ?? "null";

const takenOverText = (site: typeof ExplainTakenOverSite.Type): string =>
  `${site.path} was ${site.generatedExpression}, now ${"currentValue" in site ? formatValue(site.currentValue) : "(absent)"}`;

/**
 * Human report for the active renderer.
 *
 * The heuristic labels are printed verbatim so the reader can see that
 * `accepted-by-value` is a value comparison and not a record of intent.
 */
export const renderAppConfigExplainResult = (result: AppConfigExplainResult, ctx?: RenderContext): string => {
  const kv: UiKvItem[] = [{ label: "Landofile", value: result.landofilePath }];
  if (result.recipe === undefined) {
    kv.push({ label: "Recipe", value: "none recorded", muted: true });
  } else {
    const version = result.recipe.version === undefined ? "" : ` ${result.recipe.version}`;
    kv.push({ label: "Recipe", value: `${result.recipe.id}${version}` });
    if (result.recipe.producer !== undefined) {
      const producer = result.recipe.producer;
      kv.push({ label: "Producer", value: `${producer.sourceKind} ${producer.packageName}` });
      kv.push({ label: "Digest", value: producer.contentDigest });
    }
  }
  if (result.comparison.status === "matched") {
    kv.push({
      label: "Comparison",
      value: `matched against snapshot ${result.comparison.snapshotVersion}`,
      tone: "ok",
    });
  } else {
    kv.push({
      label: "Comparison",
      value: `blocked (${result.comparison.reason})`,
      tone: "warn",
      detail: result.comparison.detail,
      remedy: result.comparison.remediation,
    });
  }
  const blocks: UiBlock[] = [uiKv(kv)];
  if (result.bounds._tag === "truncated") {
    const omitted = result.bounds.omitted;
    const counts = [];
    if (omitted.services) counts.push(countLabel(omitted.services, "service"));
    if (omitted.options) counts.push(countLabel(omitted.options, "option"));
    if (omitted.references) counts.push(countLabel(omitted.references, "reference"));
    if (omitted.takenOver) counts.push(countLabel(omitted.takenOver, "taken-over site"));
    blocks.push(
      uiText(counts.length === 0 ? "Report truncated." : `Report truncated: ${counts.join(", ")} omitted.`, {
        tone: "warn",
      }),
    );
  }
  const sections: UiSection[] = [];
  if (result.services.length > 0) {
    sections.push(
      uiSection("Services", [
        uiTable(
          ["Generated", "Current"],
          result.services.map((mapping) => [mapping.generated, mapping.current]),
        ),
      ]),
    );
  }
  const optionRows: UiRow[] = result.options.map((option) => {
    const fields: UiField[] = [];
    if (option.default !== undefined) fields.push({ label: "default", value: formatValue(option.default) });
    if (option.status !== undefined) fields.push({ label: "status", value: option.status });
    for (const reference of option.references) {
      fields.push({ label: "reference", value: `${reference.path} = ${reference.expression}` });
    }
    for (const site of option.takenOver) {
      fields.push({ label: "taken over", value: takenOverText(site) });
    }
    return {
      label: option.name,
      tone: option.takenOver.length > 0 ? "warn" : "info",
      value: option.value === undefined ? "(not recorded)" : formatValue(option.value),
      fields,
      fieldLayout: "aligned" as const,
    };
  });
  sections.push(uiSection("Options", [uiRows(optionRows, { empty: "None recorded." })]));
  return renderUiResult(
    uiDocument({
      title: "Config explain",
      tone: result.comparison.status === "matched" ? "ok" : "warn",
      blocks,
      sections,
    }),
    ctx,
    () => {
      const lines: string[] = [`Landofile: ${result.landofilePath}`];
      if (result.recipe === undefined) lines.push("Recipe: none recorded");
      else {
        const version = result.recipe.version === undefined ? "" : ` ${result.recipe.version}`;
        lines.push(`Recipe: ${result.recipe.id}${version}`);
        if (result.recipe.producer !== undefined) {
          const producer = result.recipe.producer;
          lines.push(`Producer: ${producer.sourceKind} ${producer.packageName}`);
          lines.push(`Digest: ${producer.contentDigest}`);
        }
      }

      if (result.comparison.status === "matched") {
        lines.push(`Comparison: matched against snapshot ${result.comparison.snapshotVersion}`);
      } else {
        lines.push(`Comparison: blocked (${result.comparison.reason})`);
        lines.push(`  ${result.comparison.detail}`);
        lines.push(`  ${result.comparison.remediation}`);
      }
      if (result.bounds._tag === "truncated") {
        const omitted = result.bounds.omitted;
        lines.push(
          `Report truncated: ${omitted.services} services, ${omitted.options} options, ${omitted.references} references, ${omitted.takenOver} taken-over sites omitted.`,
        );
      }

      for (const mapping of result.services) {
        lines.push(`Service: ${mapping.generated} is now ${mapping.current}`);
      }

      if (result.options.length === 0) lines.push("Options: none recorded");
      for (const option of result.options) {
        const value = option.value === undefined ? "(not recorded)" : formatValue(option.value);
        lines.push("", `${option.name}: ${value}`);
        if (option.default !== undefined) lines.push(`  default: ${formatValue(option.default)}`);
        if (option.status !== undefined) lines.push(`  status: ${option.status}`);
        if (option.references.length === 0) lines.push("  references: none");
        for (const reference of option.references) {
          lines.push(`  references: ${reference.path} = ${reference.expression}`);
        }
        for (const site of option.takenOver) {
          lines.push(`  taken over: ${takenOverText(site)}`);
        }
      }

      return lines.join("\n");
    },
  );
};
