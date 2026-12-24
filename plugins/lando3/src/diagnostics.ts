import { compareKeyPaths } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateSourceId, RecipeOptionType } from "@lando/sdk/schema";
import type { LegacyOccurrence } from "./contract.ts";
import { spanOf } from "./service-diagnostics.ts";
import { formatPath } from "./source.ts";

export const recipeSetting = (args: {
  readonly kind: "dropped" | "generated" | "needs-review";
  readonly message: string;
  readonly remediation: string;
  readonly occurrence: LegacyOccurrence;
}): ConfigTranslateDiagnostic => ({
  kind: args.kind,
  sourceId: args.occurrence.sourceId,
  keyPath: [...args.occurrence.keyPath],
  ...spanOf(args.occurrence),
  message: args.message,
  remediation: args.remediation,
});

type InvalidOptionShape = {
  readonly recipeId: string;
  readonly legacyKey: string;
  readonly option: string;
  readonly descriptor: RecipeOptionType;
};

const invalidOptionMessage = (args: InvalidOptionShape): string => {
  const path = formatPath(["config", args.legacyKey]);
  const subject = `the Lando 4 ${args.recipeId} recipe option ${args.option}`;
  const { descriptor } = args;
  switch (descriptor.kind) {
    case "enum":
      return `${path} is not a supported value for ${subject}. Allowed values: ${descriptor.values.join(", ")}.`;
    case "boolean":
      return `${path} must be true or false for ${subject}.`;
    case "string":
      return `${path} must be ${descriptor.pattern === undefined ? "a string within the option's length bounds" : `a string matching ${descriptor.pattern}`} for ${subject}.`;
    case "number":
      return `${path} must be ${descriptor.integer === true ? "an integer" : "a number"} within the declared bounds for ${subject}.`;
    case "array":
      return `${path} must be a list of values accepted by ${subject}.`;
    case "optional":
      return invalidOptionMessage({ ...args, descriptor: descriptor.inner });
    default:
      return descriptor satisfies never;
  }
};

export const invalidOptionValue = (
  args: InvalidOptionShape & { readonly occurrence: LegacyOccurrence },
): ConfigTranslateDiagnostic => ({
  kind: "unsupported",
  sourceId: args.occurrence.sourceId,
  keyPath: ["config", args.legacyKey],
  ...spanOf(args.occurrence),
  message: invalidOptionMessage(args),
  remediation: `Change ${formatPath(["config", args.legacyKey])} in the Lando 3 file to a value accepted by the ${args.recipeId} recipe, omit it to use the recipe default if there is one, or keep the app on Lando 3.`,
});

export const unsupportedRecipe = (args: {
  readonly legacyId: string;
  readonly reason: "hoster" | "unknown" | "non-string" | "no-v4-version";
  readonly occurrence: LegacyOccurrence;
}): ConfigTranslateDiagnostic => {
  const messages = {
    hoster: `recipe ${args.legacyId} is a hosting-platform recipe with no Lando 4 counterpart.`,
    unknown: `recipe ${args.legacyId} is not a Lando 3 recipe that Lando 4 can convert.`,
    "non-string": "recipe must be a plain string id.",
    "no-v4-version": `recipe ${args.legacyId} targets a major version Lando 4 does not ship.`,
  } satisfies Record<typeof args.reason, string>;
  return {
    kind: "unsupported",
    sourceId: args.occurrence.sourceId,
    keyPath: ["recipe"],
    ...spanOf(args.occurrence),
    message: messages[args.reason],
    remediation:
      "Run the app with Lando 3 or replace the recipe with explicit v4 services before conversion.",
  };
};

export const generatedRecipe = (args: {
  readonly recipeId: string;
  readonly occurrence: LegacyOccurrence;
}): ConfigTranslateDiagnostic => ({
  kind: "generated",
  sourceId: args.occurrence.sourceId,
  keyPath: ["recipe"],
  ...spanOf(args.occurrence),
  message: `Lando 4 recipe ${args.recipeId} generated this layer from the Lando 3 recipe and config.`,
  remediation: "Review the generated services before starting the app.",
});

/**
 * The layer planner writes a task's flags (or args) whole with `!override` when merging the lower
 * files' order cannot give the order Lando 3 asked in; this says why, on the Lando 3 key.
 */
export const toolingOrderOverride = (args: {
  readonly task: string;
  readonly inputs: "flags" | "args";
  readonly sourceId: ConfigTranslateSourceId;
}): ConfigTranslateDiagnostic => {
  const [legacyKey, subject] =
    args.inputs === "flags"
      ? (["options", "the order Lando 3 asked its questions in"] as const)
      : (["positionals", "Lando 3's argument order"] as const);
  return {
    kind: "generated",
    sourceId: args.sourceId,
    keyPath: ["tooling", args.task, legacyKey],
    message: `The ${args.inputs} are written whole with !override, because the order of the lower files' ${args.inputs} cannot give ${subject}. Later edits to these ${args.inputs} in a lower file no longer reach this task.`,
    remediation: `Edit this task's ${args.inputs} in this file, or reorder them in the lower file and remove the override.`,
  };
};

/**
 * Layer order, then source span, then key path segment by segment. Stable.
 * An unlocated diagnostic sorts as line 0, ahead of located ones, because core
 * rejects a result in any other order.
 */
export const orderDiagnostics = (
  diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>,
  rankOf: (sourceId: ConfigTranslateSourceId) => number,
): ReadonlyArray<ConfigTranslateDiagnostic> =>
  diagnostics
    .map((diagnostic, index) => ({ diagnostic, index, rank: rankOf(diagnostic.sourceId) }))
    .sort((left, right) => {
      const byRank = left.rank - right.rank;
      if (byRank !== 0) return byRank;
      const leftStart = left.diagnostic.span?.start;
      const rightStart = right.diagnostic.span?.start;
      const byLine = (leftStart?.line ?? 0) - (rightStart?.line ?? 0);
      if (byLine !== 0) return byLine;
      const byColumn = (leftStart?.column ?? 0) - (rightStart?.column ?? 0);
      if (byColumn !== 0) return byColumn;
      return compareKeyPaths(left.diagnostic.keyPath, right.diagnostic.keyPath) || left.index - right.index;
    })
    .map(({ diagnostic }) => diagnostic);

const standsForDefaults = ([section, , key, ...rest]: ConfigTranslateDiagnostic["keyPath"]): boolean =>
  section === "recipe" ||
  (section === "services" && rest.length === 0 && (key === undefined || key === "type"));

/**
 * Collapse diagnostics sharing (kind, sourceId, keyPath), keeping the first. One key can generate
 * several things, and the recipe line, a service, and its type each stand for everything Lando 3 made of
 * them, so those also need the same message.
 */
export const dedupeDiagnostics = (
  diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>,
): ReadonlyArray<ConfigTranslateDiagnostic> => {
  const seen = new Set<string>();
  const priority = (diagnostic: ConfigTranslateDiagnostic): number => {
    if (diagnostic.message.startsWith("Unclaimed Lando 3 setting ")) return 0;
    if (diagnostic.message.includes("is not a Lando 3 key")) return 1;
    return 2;
  };
  const maxPriorities = new Map<string, number>();
  for (const diagnostic of diagnostics) {
    const location = JSON.stringify([diagnostic.sourceId, diagnostic.keyPath]);
    maxPriorities.set(location, Math.max(maxPriorities.get(location) ?? 0, priority(diagnostic)));
  }
  return diagnostics.filter((diagnostic) => {
    const location = JSON.stringify([diagnostic.sourceId, diagnostic.keyPath]);
    if (priority(diagnostic) !== maxPriorities.get(location)) return false;
    const { kind, sourceId, keyPath, message } = diagnostic;
    const key = JSON.stringify([
      kind,
      sourceId,
      keyPath,
      ...(kind === "generated" || standsForDefaults(keyPath) ? [message] : []),
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
