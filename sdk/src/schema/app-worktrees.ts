import { Schema } from "effect";
import { DestroyAppResult } from "./app-results.ts";

// ==== Operation options ====

export const CreateWorktreeOptions = Schema.Struct({
  name: Schema.NonEmptyString.annotate({
    description: "Name used to derive the isolated app and default branch.",
  }),
  branch: Schema.optionalKey(Schema.String).annotate({ description: "Branch to check out or create." }),
  fromRef: Schema.optionalKey(Schema.String).annotate({
    description: "Git ref at which to create a branch.",
  }),
  path: Schema.optionalKey(Schema.String).annotate({ description: "Destination or existing worktree path." }),
  adopt: Schema.optionalKey(Schema.Boolean).annotate({ description: "Use an existing linked Git worktree." }),
  copyLocal: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Copy local YAML overrides from the source app.",
  }),
  start: Schema.optionalKey(Schema.Boolean).annotate({ description: "Leave the isolated app running." }),
  profiles: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Service profiles to activate when the isolated app starts.",
  }),
  seedData: Schema.optionalKey(Schema.Boolean).annotate({ description: "Seed from the source app's data." }),
  fromCheckpoint: Schema.optionalKey(Schema.String).annotate({
    description: "Seed from this source app checkpoint ID or unique label instead of live data.",
  }),
}).annotate({
  identifier: "CreateWorktreeOptions",
  description: "Options for provisioning an isolated Lando app in a Git worktree.",
});
export type CreateWorktreeOptions = typeof CreateWorktreeOptions.Type;

export const DestroyWorktreeOptions = Schema.Struct({
  name: Schema.NonEmptyString.annotate({ description: "Isolated app name, worktree slug, or exact path." }),
  removeGitWorktree: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Remove the linked Git worktree as well as its Lando app.",
  }),
  force: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "With removeGitWorktree, allow removal of a dirty or unmerged linked checkout. The library never prompts; the CLI still requires confirmation.",
  }),
  volumes: Schema.optionalKey(Schema.Boolean).annotate({ description: "Also delete app-owned volumes." }),
  purge: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Delete this worktree's data volumes, snapshots and checkpoints, but not shared caches or built images.",
  }),
}).annotate({
  identifier: "DestroyWorktreeOptions",
  description: "Options for destroying a worktree app and optionally removing its Git worktree.",
});
export type DestroyWorktreeOptions = typeof DestroyWorktreeOptions.Type;

// ==== Operation results ====

export const AppWorktreeInfo = Schema.Struct({
  path: Schema.NonEmptyString.annotate({ description: "Absolute path of the Git worktree." }),
  head: Schema.String.annotate({ description: "Git object ID recorded for the checkout's HEAD." }),
  branch: Schema.optionalKey(Schema.String).annotate({ description: "Branch, if HEAD is attached." }),
  main: Schema.Boolean.annotate({ description: "Whether this is the repository's main checkout." }),
  name: Schema.optionalKey(Schema.String).annotate({ description: "App name, when known." }),
  dataName: Schema.optionalKey(Schema.String).annotate({
    description: "Persisted app data identity, when known.",
  }),
  status: Schema.Literals(["active", "stopped", "uninitialized"]).annotate({
    description: "Observed worktree app lifecycle status.",
  }),
  provisioning: Schema.optionalKey(
    Schema.Struct({
      phase: Schema.Literals(["staged", "writing", "seeded", "unknown"]).annotate({
        description: "Awaiting seed, possibly incomplete writes, awaiting startup, or an unreadable record.",
      }),
      remediation: Schema.NonEmptyString.annotate({ description: "Safe next action for this checkout." }),
    }),
  ).annotate({ description: "Unfinished worktree creation, independent of the observed runtime status." }),
  routes: Schema.Array(Schema.String).annotate({ description: "Known application route URLs." }),
  connections: Schema.Array(Schema.String).annotate({ description: "Known service connection endpoints." }),
}).annotate({
  identifier: "AppWorktreeInfo",
  description: "A Git checkout and the observed state of its Lando app.",
});
export type AppWorktreeInfo = typeof AppWorktreeInfo.Type;

export const AppWorktreeListResult = Schema.Struct({
  worktrees: Schema.Array(AppWorktreeInfo).annotate({
    description: "Known checkouts of the current repository.",
  }),
}).annotate({
  identifier: "AppWorktreeListResult",
  description: "Repository worktrees and their observed app states.",
});
export type AppWorktreeListResult = typeof AppWorktreeListResult.Type;

export const AppWorktreeDestroyResult = Schema.Struct({
  ...DestroyAppResult.fields,
  path: AppWorktreeInfo.fields.path,
  removedGitWorktree: Schema.Boolean.annotate({
    description: "Whether the linked Git worktree was removed.",
  }),
}).annotate({
  identifier: "AppWorktreeDestroyResult",
  description: "The app teardown result and the separate outcome of Git worktree removal.",
});
export type AppWorktreeDestroyResult = typeof AppWorktreeDestroyResult.Type;
