import type { BuiltInEventCommands } from "@lando/engine/commands/event-command-policy";
import { BUILT_IN_COMMAND_META, type BuiltInCommandMeta } from "./built-in-command-meta";
import { confirmationFacts } from "./destructive-policy";
import { embeddingExemptErrorForMeta } from "./spec/command-spec";

/** Which of these built-ins an event step cannot run, and which it has to approve. */
export const eventCommandsOf = (metas: Iterable<BuiltInCommandMeta>): BuiltInEventCommands => {
  const all = [...metas];
  return {
    refused: new Map(
      all
        .filter((meta) => meta.unavailable !== undefined || meta.embeddingExempt !== undefined)
        .map((meta) => [meta.id, embeddingExemptErrorForMeta(meta)]),
    ),
    asks: new Set(
      all.flatMap(({ id, destructive }) =>
        destructive !== undefined && confirmationFacts(destructive).asks === "always" ? [id] : [],
      ),
    ),
  };
};

export const BUILT_IN_EVENT_COMMANDS: BuiltInEventCommands = eventCommandsOf(BUILT_IN_COMMAND_META);
