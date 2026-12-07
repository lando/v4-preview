import { type CommandOwnerSource, resolveCommandNamespace } from "@lando/engine/commands/ownership";
import type { GraphCommandCandidate } from "@lando/engine/plugins/contribution-graph";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { resolveTopLevelAliases } from "./spec/command-spec";

/** Who owns a canonical event-step target, by the precedence dispatch gives canonical ids. */
export const eventCommandOwner = (
  command: string,
  claims: {
    readonly builtIns: ReadonlyArray<BuiltInCommandEntry>;
    readonly taskNames: ReadonlyArray<string>;
    readonly plugins: ReadonlyArray<GraphCommandCandidate>;
  },
): CommandOwnerSource | undefined => {
  const ownership = resolveCommandNamespace({
    builtIns: {
      ids: claims.builtIns.map((entry) => entry.spec.id),
      aliases: claims.builtIns.flatMap((entry) =>
        resolveTopLevelAliases(entry.spec).map((alias) => [alias, entry.spec.id] as const),
      ),
      topics: [],
    },
    tooling: claims.taskNames.map((name) => ({ id: `app:${name}`, sourceKind: "tooling" as const })),
    plugins: claims.plugins.map((candidate) => ({
      id: candidate.id,
      pluginName: candidate.pluginName,
      provenance: candidate.source,
      aliases: [],
    })),
  }).lookup(command);
  return ownership.kind === "command" && ownership.spelling === "canonical"
    ? ownership.owner.source
    : undefined;
};
