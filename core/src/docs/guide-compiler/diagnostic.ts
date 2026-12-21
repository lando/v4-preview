import { Schema } from "effect";
import type { GuideScenarioNode, GuideVariant, ParsedGuide } from "./model.ts";

export class GuidePropError extends Schema.TaggedError<GuidePropError>()("GuidePropError", {
  code: Schema.String,
  message: Schema.String,
  sourcePath: Schema.String,
  line: Schema.Number,
  column: Schema.Number,
  component: Schema.String,
  prop: Schema.String,
  issues: Schema.Array(Schema.Struct({ path: Schema.Array(Schema.Union([Schema.String, Schema.Number])) })),
  remediation: Schema.String,
}) {}

export class GuideSemanticError extends Schema.TaggedError<GuideSemanticError>()("GuideSemanticError", {
  code: Schema.String,
  message: Schema.String,
  sourcePath: Schema.String,
  line: Schema.Number,
  scenario: Schema.String,
  variant: Schema.String,
  component: Schema.String,
  prop: Schema.String,
  name: Schema.String,
  relatedDeclarationLine: Schema.optionalKey(Schema.Number),
  remediation: Schema.String,
}) {}

export class GuideRootError extends Schema.TaggedError<GuideRootError>()("GuideRootError", {
  code: Schema.Literal("guide.multiple-guides"),
  message: Schema.String,
  sourcePath: Schema.String,
  line: Schema.Number,
  relatedDeclarationLine: Schema.Number,
  component: Schema.Literal("Guide"),
  remediation: Schema.String,
}) {}

export class GuideStructureError extends Schema.TaggedError<GuideStructureError>()("GuideStructureError", {
  code: Schema.Literals(["guide.structure.inline", "guide.structure.placement"]),
  message: Schema.String,
  sourcePath: Schema.String,
  line: Schema.Number,
  column: Schema.Number,
  component: Schema.String,
  parent: Schema.String,
  remediation: Schema.String,
}) {}

export const semanticError = (
  guide: ParsedGuide,
  scenario: GuideScenarioNode,
  detail: {
    readonly variant?: GuideVariant;
    readonly code: string;
    readonly line: number;
    readonly component: string;
    readonly prop: string;
    readonly name: string;
    readonly relatedDeclarationLine?: number;
    readonly relatedSourcePath?: string;
  },
): never => {
  const { variant, relatedSourcePath, ...fields } = detail;
  const sourcePath = scenario.caseSource?.path ?? guide.sourcePath;
  const variantLabel = variant?.pairs.map((pair) => `${pair.axis}=${pair.value}`).join(" ") ?? "";
  const corrections: Readonly<Record<string, string>> = {
    "guide.scenario.duplicate-id": "Choose an id unique across the guide and its cases.",
    "guide.scenario.no-behavior":
      "Add a Run, Verify, or Fetch that asserts behavior on this selected path, or explicitly skip the cell. Fixtures, prose, cleanup, inspection, and inline output alone do not exercise behavior.",
    "guide.scenario.faults-e2e": 'Remove faults or use layer="scenario" to inject them in memory.',
    "guide.scenario.project-user-mapping-e2e":
      'Remove projectUserMapping or use layer="scenario"; a real provider owns its mapping.',
    "guide.fetch.requires-e2e": 'Put <Fetch> in a <Step> in a scenario with layer="e2e".',
    "guide.variable.missing": "Declare this binding on the selected scenario path before referencing it.",
    "guide.variable.hidden-reference":
      "Move the binding declaration to a public step or remove the public reference; a hidden display does not make a binding public.",
    "guide.variable.duplicate":
      "Keep one declaration for this name on each selected path; rename or remove the duplicate declaration.",
    "guide.variable.unused":
      "Remove this declaration or consume it in Run.command, Verify.command/file, or Inspect.file/json; opaque payloads do not consume bindings.",
    "guide.variable.invalid-name":
      "Use a simple token name starting with a letter, underscore or dollar sign, followed by letters, digits, underscores, dollar signs or hyphens.",
    "guide.event.e2e":
      "Assert the e2e command's output or exit code instead; events reach <Verify event> only from in-process scenario commands.",
    "guide.command.syntax":
      "Quote the argument the way a POSIX shell needs it: close every quote, and wrap operators, redirections, $ or backtick substitution, globs, braces, !, and a leading ~ or # in single quotes. Guide commands run as the argv a reader gets by pasting them into a shell.",
    "guide.capture.hidden-only": "Move the Run to a scenario with render={false}.",
    "guide.env.visible":
      'Move the step into <Hidden reason="..."> or the scenario to render={false}; a reader who pastes the visible command never sets these variables.',
    "guide.env.refused":
      "Remove this variable. The scenario runner owns the isolated Lando roots (including LANDO_CONFIG__ root overlays), its LANDO_SCENARIO_, LANDO_TEST_, and LANDO_GUIDE_ controls, and PATH, PATHEXT, SystemRoot, ComSpec, and WINDIR.",
    "guide.env.duplicate":
      "Keep one spelling of each variable. Windows treats names that differ only by case as the same variable.",
    "guide.capture.json-required":
      "Run the command with --format=json and without a projection or help flag.",
    "guide.capture.duplicate": "Give each capture a distinct name in this scenario path.",
    "guide.capture.argument": "Use {{capture:name}} as an entire command argument.",
    "guide.capture.before-declaration":
      "Move the Run that captures this value before the command that needs it.",
    "guide.capture.unknown": "Declare a Run.capture with this name on the selected scenario path.",
    "guide.runtime.mixed":
      "Split CLI/shell and library execution into separate scenarios, including hidden and cleanup steps.",
    "guide.runtime.e2e-library":
      "Use CLI execution for an e2e scenario or select the scenario layer for library execution.",
    "guide.tabs.missing-axis":
      "Declare tabs or axes in frontmatter and specify Tabs.axis when there is more than one axis.",
    "guide.tabs.unknown-axis": "Set Tabs.axis to an axis declared in frontmatter.",
    "guide.tabs.unknown-value": "Use a Tab.name declared on this axis in frontmatter.",
  };
  const related =
    detail.relatedDeclarationLine === undefined
      ? ""
      : ` Related declaration: ${relatedSourcePath ?? guide.sourcePath}:${detail.relatedDeclarationLine}.`;
  throw new GuideSemanticError({
    ...fields,
    sourcePath,
    scenario: scenario.id,
    variant: variantLabel,
    message: `${detail.code}: <${detail.component}> ${detail.prop} (${detail.name}) at ${sourcePath}:${detail.line}, scenario ${scenario.id}, variant ${variantLabel || "default"}.${related}`,
    remediation: `${corrections[detail.code] ?? "Correct the conflicting names or variant declarations on this selected path."} Rerun bun run lint:guides and bun run codegen:guide-scenarios.`,
  });
};
