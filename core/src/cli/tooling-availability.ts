import type {
  CommandIndexEntry,
  DisabledCommandIndexEntry,
  ReadyCommandIndexEntry,
  UnavailableCommandIndexEntry,
} from "@lando/engine/cache/command-index";
import type { ToolingInputDeclaration } from "@lando/sdk/schema";

export type ToolingAvailability =
  | Pick<
      ReadyCommandIndexEntry,
      "_tag" | "input" | "service" | "wrapper" | "runs" | "readsRouteFacts" | "destructive"
    >
  | Pick<DisabledCommandIndexEntry, "_tag" | "source">
  | Pick<UnavailableCommandIndexEntry, "_tag" | "diagnostic">;

export const toolingAvailability = (entry: CommandIndexEntry): ToolingAvailability => {
  switch (entry._tag) {
    case "Ready":
      return {
        _tag: "Ready",
        input: entry.input,
        ...(entry.service === undefined ? {} : { service: entry.service }),
        ...(entry.wrapper === undefined ? {} : { wrapper: entry.wrapper }),
        ...(entry.runs === undefined ? {} : { runs: entry.runs }),
        ...(entry.readsRouteFacts === undefined ? {} : { readsRouteFacts: entry.readsRouteFacts }),
        ...(entry.destructive === undefined ? {} : { destructive: entry.destructive }),
      };
    case "Disabled":
      return { _tag: "Disabled", source: entry.source };
    case "Unavailable":
      return { _tag: "Unavailable", diagnostic: entry.diagnostic };
    default:
      return entry satisfies never;
  }
};

/** Words nobody declared reach the task's command only when it declares no flags or arguments. */
export const acceptsRawArguments = (input: ToolingInputDeclaration): boolean =>
  input.acceptsArguments && input.flags.length + input.args.length === 0;
