import type { GlobalConfig, ValidationIssue } from "@lando/sdk/schema";
import { closestKeys } from "@lando/sdk/schema";
import type { BuiltInCommandFacts } from "../commands/ownership.ts";
import { unmovableAliasFindings, unmovableAliasOwner } from "../commands/unmovable-aliases.ts";

/** Global `commandAliases.custom` bindings whose target is not a built-in or plugin command. */
const unknownTargetIssues = (
  custom: Readonly<Record<string, string>>,
  targetIds: ReadonlySet<string>,
  builtInAliases: BuiltInCommandFacts["aliases"],
): ValidationIssue[] =>
  Object.entries(custom).flatMap(([alias, target]): ValidationIssue[] => {
    if (unmovableAliasOwner({ aliases: builtInAliases }, alias) !== undefined || targetIds.has(target))
      return [];
    const closeMatches = closestKeys(target, [...targetIds], Number.POSITIVE_INFINITY, 3);
    return [
      {
        path: ["commandAliases", "custom", alias],
        message: `Global alias ${alias} targets ${target}, which is not a built-in or plugin command id.`,
        suggestion: `Choose a built-in or installed plugin command id${
          closeMatches.length === 0 ? "" : ` such as ${closeMatches.join(", ")}`
        }. A global alias can't run an app's tooling task; bind that alias in the app's Landofile commandAliases instead.`,
      },
    ];
  });

/** Authoring issues in the global `commandAliases`: entries no alias setting moves, then unknown targets. */
export const globalCommandAliasIssues = (
  policy: GlobalConfig["commandAliases"],
  options: {
    /** Built-in and plugin ids a binding may target; without them targets go unchecked. */
    readonly aliasTargetIds?: ReadonlySet<string> | undefined;
    readonly builtInAliases?: BuiltInCommandFacts["aliases"] | undefined;
  },
): ValidationIssue[] => {
  const builtInAliases = options.builtInAliases ?? [];
  return [
    ...unmovableAliasFindings(policy, { aliases: builtInAliases }).map(
      ({ path, message, remediation }): ValidationIssue => ({ path, message, suggestion: remediation }),
    ),
    ...(options.aliasTargetIds === undefined
      ? []
      : unknownTargetIssues(policy?.custom ?? {}, options.aliasTargetIds, builtInAliases)),
  ];
};
