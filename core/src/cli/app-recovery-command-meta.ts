import type { BuiltInCommandMeta } from "./built-in-command-meta";
import { yesFlag } from "./spec/confirmation-flag";
import { Args, Flags } from "./spec/metadata";

const appCommand = { namespace: "app", bootstrap: "app", topLevelAlias: true } as const;
const checkpointReference = Args.string({ description: "Checkpoint id or unique label.", required: true });
const checkpointService = Flags.string({
  char: "s",
  description: "Select a service (repeatable).",
  multiple: true,
});

export const APP_RECOVERY_COMMAND_META = [
  {
    ...appCommand,
    id: "app:checkpoint:create",
    summary: "Capture a coordinated checkpoint of the app's stateful stores.",
    mcpAllowed: true,
    flags: {
      label: Flags.string({ description: "A short label for this checkpoint." }),
      note: Flags.string({ description: "An optional note about this checkpoint." }),
      service: checkpointService,
      store: Flags.string({ description: "Select a stateful store (repeatable).", multiple: true }),
    },
  },
  {
    ...appCommand,
    id: "app:checkpoint:list",
    summary: "List saved stores, notes, archive sizes, Git metadata, and offline restore warnings.",
    mcpAllowed: true,
  },
  {
    ...appCommand,
    id: "app:checkpoint:prune",
    destructive: "when-needed",
    summary: "Prune manual checkpoints or, with --recovery, automatic pre-restore checkpoints.",
    flags: {
      "keep-latest": Flags.integer({
        description: "Number of newest checkpoints to keep. Zero removes all of the selected kind.",
        required: true,
        min: 0,
      }),
      recovery: Flags.boolean({
        description: "Prune pre-restore checkpoints instead of manual checkpoints.",
      }),
      yes: yesFlag("Skip confirmation of the selected checkpoints."),
    },
  },
  {
    ...appCommand,
    id: "app:checkpoint:remove",
    destructive: "always",
    summary: "Remove one checkpoint and its unreferenced member snapshots.",
    args: { reference: checkpointReference },
    flags: { yes: yesFlag("Skip confirmation of the selected checkpoint.") },
  },
  {
    ...appCommand,
    id: "app:checkpoint:restore",
    destructive: "always",
    summary: "Restore app stores from a checkpoint without changing the Git checkout.",
    args: { reference: checkpointReference },
    flags: {
      service: checkpointService,
      "no-snapshot": Flags.boolean({
        description: "Overwrite the selected stores without a recovery checkpoint.",
      }),
      yes: yesFlag("Skip confirmation of the restore."),
    },
  },
] as const satisfies readonly BuiltInCommandMeta[];
