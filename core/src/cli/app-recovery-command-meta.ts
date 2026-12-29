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
  {
    ...appCommand,
    id: "app:worktree:create",
    summary: "Create or adopt a Git worktree as an isolated Lando app.",
    args: { name: Args.string({ description: "Worktree name.", required: true }) },
    flags: {
      branch: Flags.string({ description: "Git branch to check out or create." }),
      "from-ref": Flags.string({ description: "Starting Git ref for a new branch (default: HEAD)." }),
      path: Flags.string({ description: "Worktree directory (default: a sibling of the current checkout)." }),
      adopt: Flags.boolean({ description: "Configure an existing linked Git worktree at --path." }),
      "copy-local": Flags.boolean({ description: "Copy the source app's local YAML overrides." }),
      start: Flags.boolean({ description: "Start the worktree app." }),
      profile: Flags.string({ description: "Service profile to select (repeatable).", multiple: true }),
      "seed-data": Flags.boolean({ description: "Seed the worktree from the source app's data." }),
      "from-checkpoint": Flags.string({ description: "Seed the worktree from this source app checkpoint." }),
    },
  },
  {
    ...appCommand,
    id: "app:worktree:destroy",
    destructive: "always",
    summary: "Destroy a worktree's Lando app, optionally removing the Git worktree.",
    args: { name: Args.string({ description: "Worktree name or exact path.", required: true }) },
    flags: {
      "dry-run": Flags.boolean({
        description: "Check the worktree and show what would be deleted and kept.",
      }),
      "remove-git-worktree": Flags.boolean({ description: "Also remove the linked Git worktree." }),
      force: Flags.boolean({
        description: "Allow removal of a dirty or unmerged worktree. Does not skip confirmation.",
      }),
      volumes: Flags.boolean({ description: "Also remove the worktree app's data volumes." }),
      purge: Flags.boolean({
        description: "Also purge the worktree app's volumes, snapshots, and checkpoints.",
      }),
      yes: yesFlag("Skip confirmation of the selected worktree and teardown actions."),
    },
  },
  {
    ...appCommand,
    id: "app:worktree:list",
    summary: "List Git worktrees and their Lando app status, routes, and connections.",
    mcpAllowed: true,
  },
] as const satisfies readonly BuiltInCommandMeta[];
