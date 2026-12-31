import { Schema } from "effect";
import { AppWorktreeInfo } from "./app-worktrees.ts";
import { AbsolutePath, ProviderId } from "./primitives.ts";

// ==== Target and requested actions ====

const DestroyTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("app").annotate({ description: "The app selected from the current directory." }),
  }),
  Schema.Struct({
    kind: Schema.Literal("missing").annotate({ description: "An app whose folder no longer exists." }),
    path: AbsolutePath.annotate({ description: "The absolute path requested with --root." }),
  }),
  Schema.Struct({
    kind: Schema.Literal("worktree").annotate({ description: "An app in a linked Git worktree." }),
    path: AbsolutePath.annotate({ description: "The selected checkout's absolute path." }),
    head: AppWorktreeInfo.fields.head,
    branch: AppWorktreeInfo.fields.branch,
    checkout: Schema.Literals(["keep", "remove", "force-remove"]).annotate({
      description: "Whether to keep the checkout, remove it, or allow removal even if dirty or unmerged.",
    }),
    branches: Schema.Literal("keep").annotate({ description: "Removing a checkout keeps its Git branches." }),
  }),
]);

const retention = Schema.Literals(["remove", "keep"]);
const purge = Schema.Literals(["remove-unused", "keep"]);
const DestroyActions = Schema.Struct({
  containers: Schema.Literal("remove").annotate({ description: "Remove the app's containers." }),
  networks: Schema.Literal("remove").annotate({ description: "Remove the app's networks." }),
  routes: Schema.Literal("withdraw").annotate({ description: "Withdraw the app's routes." }),
  dataVolumes: retention.annotate({ description: "What to do with named app and service data volumes." }),
  snapshots: retention.annotate({ description: "What to do with saved snapshots and recovery files." }),
  checkpoints: retention.annotate({ description: "What to do with saved app checkpoints." }),
  cacheVolumes: purge.annotate({ description: "Whether to remove unused caches, including shared volumes." }),
  builtImages: purge.annotate({ description: "Whether to remove the app's unused built images." }),
  retainedFileSyncCopies: Schema.optionalKey(retention).annotate({
    description: "What to do with retained file-sync copies when the app folder is missing.",
  }),
  snapshotScope: Schema.Literal("all-providers").annotate({
    description: "Snapshot and checkpoint removal covers this root across providers, even with --provider.",
  }),
});

// ==== Recorded plans and runtime observations ====

const names = Schema.Array(Schema.String);
const RecordedPlan = Schema.Struct({
  app: Schema.String.annotate({ description: "App name when this plan was applied." }),
  services: names.annotate({ description: "Service names in the plan." }),
  routes: names.annotate({ description: "Route hostnames with any path prefixes." }),
  dataStores: names.annotate({ description: "App and service data store names in the plan." }),
  cacheStores: names.annotate({ description: "Cache store names in the plan." }),
});
const ProviderInventory = Schema.Struct({
  providerId: ProviderId.annotate({ description: "Provider these records and observations refer to." }),
  recorded: Schema.Union([Schema.Array(RecordedPlan), Schema.Literal("unknown")]).annotate({
    description: "Applied plans for this root, or unknown if the records could not be read reliably.",
  }),
  runtime: Schema.Union([
    Schema.Struct({
      state: Schema.Literal("observed").annotate({ description: "The runtime reported its resources." }),
      containers: names.annotate({ description: "Observed containers by service name." }),
      dataVolumes: names.annotate({ description: "Observed data volumes by native name." }),
      appCacheVolumes: names.annotate({
        description: "Observed app cache volumes, excluding shared caches.",
      }),
    }),
    Schema.Struct({
      state: Schema.Literals(["idle", "unknown"]).annotate({
        description: "The runtime was idle or could not be observed. Resource counts are unknown.",
      }),
    }),
  ]).annotate({ description: "Resources observed for this root without starting the runtime." }),
});

// ==== Read-only CLI result ====

const CatalogCount = Schema.Union([Schema.Number, Schema.Literal("unknown")]);
const DeferredCheck = Schema.Literals([
  "ownership",
  "in-use",
  "file-sync",
  "lifecycle-hooks",
  "shared-caches-and-images",
  "git-recheck",
]);

export const DestroyPreview = Schema.Struct({
  dryRun: Schema.Literal(true).annotate({ description: "Nothing was removed or approved." }),
  root: AbsolutePath.annotate({ description: "Canonical app folder used to identify resources." }),
  target: DestroyTarget.annotate({ description: "The selected app, missing folder, or Git worktree." }),
  providerId: Schema.optionalKey(ProviderId).annotate({
    description: "Provider selected with --provider, if any.",
  }),
  actions: DestroyActions.annotate({
    description: "What the command would remove or keep, not evidence that those resources exist.",
  }),
  inventory: Schema.Struct({
    providers: Schema.Array(ProviderInventory).annotate({
      description: "Recorded plans and observed resources for each provider in scope.",
    }),
    snapshots: CatalogCount.annotate({
      description: "Catalogued snapshots, including checkpoint members, or unknown if unreadable.",
    }),
    checkpoints: CatalogCount.annotate({
      description: "Checkpoint manifests for this folder, or unknown if unreadable.",
    }),
  }).annotate({ description: "What Lando could find without running teardown." }),
  deferredChecks: Schema.Array(DeferredCheck).annotate({
    description: "Checks that only execution can settle and that may still prevent removal.",
  }),
}).annotate({
  identifier: "DestroyPreview",
  description:
    "What app:destroy or app:worktree:destroy would remove or keep, without changing the app or Git.",
});
export type DestroyPreview = typeof DestroyPreview.Type;
