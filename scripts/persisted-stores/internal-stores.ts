import { GLOBAL_POLICY_VERSION, GlobalPolicy } from "@lando/engine/global-app/enablement";
import { INCLUDE_LOCKFILE_VERSION, LockEntriesSchema } from "@lando/landofile/include-lockfile";
import { Schema } from "effect";
import {
  RUNTIME_SHUTDOWN_VERSION,
  RuntimeShutdownReceipt,
} from "../../container-runtime/src/podman/runtime-shutdown.ts";
import {
  RESOURCE_OWNERSHIP_VERSION,
  ResourceOwnershipInventory,
} from "../../container-runtime/src/resource-ownership.ts";
import { CHECKPOINT_VERSION, checkpointTransitions } from "../../data-mover/src/checkpoint-store.ts";
import {
  PendingRecovery,
  RECOVERY_JOURNAL_VERSION,
  recoveryTransitions,
} from "../../data-mover/src/recovery-journal.ts";
import { SnapshotSidecar } from "../../data-mover/src/snapshot-catalog.ts";
import {
  CONFIG_UPGRADE_STATE_VERSION,
  ConfigUpgradeStore,
  configUpgradeReceiptTransitions,
} from "../../engine/src/config-upgrade/state.ts";
import {
  GLOBAL_RECONCILIATION_VERSION,
  GlobalReconciliationState,
  pendingOperations,
} from "../../engine/src/global-app/reconciliation.ts";
import {
  HOST_CHANGE_RECEIPTS_VERSION,
  hostChangeReceiptTransitions,
} from "../../engine/src/host-changes/receipts.ts";
import {
  CREDENTIAL_CONVERGENCE_FAILURES_VERSION,
  CredentialConvergenceFailures,
  credentialConvergenceFailureTransitions,
} from "../../engine/src/lifecycle/credential-convergence-failures.ts";
import {
  PENDING_START_VERSION,
  PendingStart,
  pendingStartTransitions,
} from "../../engine/src/operations/accelerated-start-record.ts";
import type { MissingRootSource } from "../../engine/src/operations/missing-root-sources.ts";
import {
  WORKTREE_PROVISION_VERSION,
  WorktreeProvision,
  provisionTransitions,
} from "../../engine/src/operations/worktree-provision.ts";
import { AppDataIdentityRecord, appDataIdentityTransitions } from "../../engine/src/planner/data-identity.ts";
import { APP_DATA_IDENTITY_VERSION } from "../../engine/src/planner/data-identity-location.ts";
import {
  HOST_APPROVAL_VERSION,
  HostApprovals,
  hostApprovalTransitions,
} from "../../engine/src/project-approval/store.ts";
import {
  SCRATCH_REGISTRY_VERSION,
  ScratchRegistryEntriesSchema,
  scratchRegistryTransitions,
} from "../../engine/src/scratch-app/registry.ts";
import { PULL_CHECK_VERSION, PullChecks } from "../../engine/src/services/artifact-refresh.ts";
import {
  TEMPLATE_CONSENTS_VERSION,
  TemplateConsents,
  templateConsentTransitions,
} from "../../engine/src/templates/consent-receipts.ts";
import { TUNNEL_REGISTRY_VERSION, TunnelRegistryEntries } from "../../engine/src/tunnel/registry-migrate.ts";
import {
  UPDATE_MANIFEST_STATE_VERSION,
  UpdateManifestStateSchema,
} from "../../engine/src/update/manifest.ts";
import {
  WORKSPACE_CLIENT_VERSION,
  WorkspaceClientState,
  workspaceClientRequestTransitions,
} from "../../engine/src/workspaces/client-state.ts";
import {
  TargetState,
  WORKSPACE_TARGET_VERSION,
  targetOfferTransitions,
  targetRequestTransitions,
  targetStopTransitions,
  targetWorkspaceTransitions,
} from "../../engine/src/workspaces/state.ts";
import {
  BATCH_JOURNAL_VERSION,
  BatchJournal,
  batchJournalTransitions,
} from "../../managed-file/src/batch-journal.ts";
import {
  SESSION_LEDGER_VERSION,
  SessionLedger,
  drainTransitions,
  receiptTransitions as sessionReceiptTransitions,
} from "../../plugins/file-sync-mutagen/src/session-ledger.ts";
import {
  MACHINE_NETWORK_VERSION,
  MachineNetworkRecord,
  machineNetworkTransitions,
} from "../../plugins/provider-lando/src/machine-network.ts";
import { shutdownTransitions } from "../../plugins/provider-lando/src/runtime-shutdown.ts";
import {
  PUBLISHED_CONTAINER_RECEIPT_VERSION,
  PublishedContainerReceiptSchema,
} from "../../plugins/provider-lando/src/windows-nft-receipt.ts";
import {
  WINDOWS_SYNC_HELPER_RECEIPT_VERSION,
  WindowsSyncHelperReceipt,
  transitions as windowsSyncHelperTransitions,
} from "../../plugins/provider-lando/src/windows-sync-helper-receipt.ts";
import { SqliteSnapshotInfo } from "../../plugins/sql/src/sqlite-snapshot.ts";
import { AppCheckpointInfo } from "../../sdk/src/schema/app-checkpoints.ts";
import { SNAPSHOT_INFO_VERSION } from "../../sdk/src/schema/data-transfer.ts";
import { HostChangeReceipts } from "../../sdk/src/schema/host-change.ts";
import {
  DATABASE_MIGRATION_VERSION,
  DatabaseMigrations,
  transitions as databaseMigrationTransitions,
} from "../../state-store/src/database-migration.ts";
import {
  transitions as volumeInitializationTransitions,
  rootTransitions as volumeRootInitializationTransitions,
} from "../../state-store/src/volume-initialization.ts";
import {
  StoredVolumeInitialization,
  VOLUME_INITIALIZATION_VERSION,
} from "../../state-store/src/volume-initialization-record.ts";
import {
  VOLUME_PUBLICATION_VERSION,
  VolumePublicationRecord,
  transitions as volumePublicationTransitions,
} from "../../state-store/src/volume-publication.ts";

/** A `defineTransitions` table: every state an edge leaves, enters, or settles in. */
interface TransitionTable {
  readonly edges: Readonly<
    Record<
      string,
      {
        readonly from: ReadonlyArray<string>;
        readonly to?: string;
        readonly settledIn?: ReadonlyArray<string>;
      }
    >
  >;
}

/** An operation table over independent obligations: the kinds each operation may add or clear. */
interface ObligationTable {
  readonly obligations: Readonly<
    Record<string, { readonly adds: ReadonlyArray<string>; readonly clears: ReadonlyArray<string> }>
  >;
}

/**
 * How a stored enum that names a lifecycle (`status`, `phase`, `state`) changes:
 * through a declared table, by re-deriving it from host observation each run
 * (`observed`), or not at all because it is plain data (`none`).
 */
export type LifecycleDeclaration = TransitionTable | ObligationTable | "observed" | "none";

/**
 * One declaration for the whole store, or one per enum field path (`.` between
 * properties, `[]` for array items and record values). A field map may also name
 * a lifecycle field that is not called `status`, `phase`, or `state`.
 */
export type StoreLifecycle =
  | LifecycleDeclaration
  | { readonly presence: TransitionTable }
  /** Presence of one key in a keyed collection field (`of`), rather than of the whole record. */
  | { readonly membership: { readonly of: string; readonly transitions: TransitionTable } }
  | { readonly fields: Readonly<Record<string, LifecycleDeclaration>> };

/**
 * What becomes of a record once its app is destroyed and its folder is gone. A per-app store says
 * what retires the record, and which `apps:gc` source finds an app that left nothing else behind.
 */
export type AppOwnership =
  | "not-per-app"
  | {
      readonly retiredBy: string;
      readonly foundBy: MissingRootSource | { readonly notNeeded: string };
    };

/** Where the bucket spec is written: repo-relative file and the `schema:` expression text. */
export interface BucketSite {
  readonly file: string;
  readonly schema: string;
}

interface InternalPersistedStore {
  readonly id: string;
  readonly schema: Schema.Top;
  readonly version: number;
  readonly source: BucketSite;
  readonly lifecycle: StoreLifecycle;
  readonly appOwnership: AppOwnership;
}

// Register the decode schema exactly as StateStore.open receives it, including wrappers.
// Traefik acquisition state is a plain file that re-derives on decode failure,
// not a versioned StateStore bucket, so it does not belong in this registry.
export const INTERNAL_PERSISTED_STORES = [
  {
    id: "workspace-client",
    schema: WorkspaceClientState,
    version: WORKSPACE_CLIENT_VERSION,
    source: { file: "engine/src/workspaces/client-state.ts", schema: "WorkspaceClientState" },
    lifecycle: {
      fields: {
        "projects[].workspaces[].info.state": "observed",
        "projects[].requests[].delivery": workspaceClientRequestTransitions,
      },
    },
    appOwnership: {
      retiredBy: "Workspace removal retires the client entry, not the clone's permanent project ID.",
      foundBy: {
        notNeeded: "A missing checkout does not retire the clone's identity or its remote recovery requests.",
      },
    },
  },
  {
    id: "workspace-target",
    schema: TargetState,
    version: WORKSPACE_TARGET_VERSION,
    source: { file: "engine/src/workspaces/state.ts", schema: "TargetState" },
    lifecycle: {
      fields: {
        "offers[].state": targetOfferTransitions,
        "workspaces[].state": targetWorkspaceTransitions,
        "workspaces[].expiryStop.phase": targetStopTransitions,
        "workspaces[].removalStop.phase": targetStopTransitions,
        "requests[].result.state": targetRequestTransitions,
        "requests[].result.receipt.workspace.state": "observed",
      },
    },
    appOwnership: {
      retiredBy: "Workspace removal retires the hosted record and keeps a scoped tombstone.",
      foundBy: {
        notNeeded: "Workspaces retain their checkouts and recovery records independently of app GC.",
      },
    },
  },
  {
    id: "host-approvals",
    schema: HostApprovals,
    version: HOST_APPROVAL_VERSION,
    source: { file: "engine/src/project-approval/store.ts", schema: "HostApprovals" },
    lifecycle: { presence: hostApprovalTransitions },
    appOwnership: {
      retiredBy: "lando config, not destroy: it is the user's trust, bound to a digest",
      foundBy: { notNeeded: "kept in the config root on purpose" },
    },
  },
  {
    id: "template-consents",
    schema: TemplateConsents,
    version: TEMPLATE_CONSENTS_VERSION,
    source: { file: "engine/src/templates/consent-receipts.ts", schema: "TemplateConsents" },
    lifecycle: { membership: { of: "[]", transitions: templateConsentTransitions } },
    appOwnership: "not-per-app",
  },
  {
    id: "runtime-shutdown",
    schema: RuntimeShutdownReceipt,
    version: RUNTIME_SHUTDOWN_VERSION,
    source: { file: "plugins/provider-lando/src/runtime-shutdown.ts", schema: "RuntimeShutdownReceipt" },
    lifecycle: shutdownTransitions,
    appOwnership: "not-per-app",
  },
  {
    id: "machine-network",
    schema: MachineNetworkRecord,
    version: MACHINE_NETWORK_VERSION,
    source: { file: "plugins/provider-lando/src/machine-network.ts", schema: "MachineNetworkRecord" },
    lifecycle: machineNetworkTransitions,
    appOwnership: "not-per-app",
  },
  {
    id: "sqlite-snapshot-sidecar",
    schema: SqliteSnapshotInfo,
    version: SNAPSHOT_INFO_VERSION,
    source: { file: "plugins/sql/src/sqlite-snapshot.ts", schema: "SqliteSnapshotInfo" },
    lifecycle: "none",
    appOwnership: {
      retiredBy: "snapshot removal, destroy --purge, or approved apps:gc recovery cleanup",
      foundBy: "recovery",
    },
  },
  {
    id: "worktree-provision",
    schema: WorktreeProvision,
    version: WORKTREE_PROVISION_VERSION,
    source: { file: "engine/src/operations/worktree-provision.ts", schema: "WorktreeProvision" },
    lifecycle: { fields: { phase: provisionTransitions } },
    appOwnership: {
      retiredBy:
        "advanceProvision on success or fresh checkout after a staged-only removal; clearAppDataIdentityWhenComplete after data teardown",
      foundBy: "dataIdentity",
    },
  },
  {
    id: "app-data-identity",
    schema: AppDataIdentityRecord,
    version: APP_DATA_IDENTITY_VERSION,
    source: { file: "engine/src/planner/data-identity.ts", schema: "AppDataIdentityRecord" },
    lifecycle: { presence: appDataIdentityTransitions },
    appOwnership: {
      retiredBy: "clearAppDataIdentityWhenComplete, once no provider holds data volumes",
      foundBy: "dataIdentity",
    },
  },
  {
    id: "credential-convergence-failures",
    schema: CredentialConvergenceFailures,
    version: CREDENTIAL_CONVERGENCE_FAILURES_VERSION,
    source: {
      file: "engine/src/lifecycle/credential-convergence-failures.ts",
      schema: "CredentialConvergenceFailures",
    },
    lifecycle: { membership: { of: "services[]", transitions: credentialConvergenceFailureTransitions } },
    appOwnership: { retiredBy: "retireAppRecords", foundBy: "appliedState" },
  },
  {
    id: "managed-file-journal",
    schema: BatchJournal,
    version: BATCH_JOURNAL_VERSION,
    source: { file: "managed-file/src/batch-journal.ts", schema: "BatchJournal" },
    lifecycle: batchJournalTransitions,
    appOwnership: { retiredBy: "retireAppRecords, once the app folder is gone", foundBy: "commandCaches" },
  },
  {
    id: "update-manifest-state",
    schema: UpdateManifestStateSchema,
    version: UPDATE_MANIFEST_STATE_VERSION,
    source: { file: "engine/src/update/manifest.ts", schema: "UpdateManifestStateSchema" },
    lifecycle: "none",
    appOwnership: "not-per-app",
  },
  {
    id: "host-change-receipts",
    schema: HostChangeReceipts,
    version: HOST_CHANGE_RECEIPTS_VERSION,
    source: { file: "engine/src/host-changes/receipts.ts", schema: "HostChangeReceipts" },
    lifecycle: hostChangeReceiptTransitions,
    appOwnership: "not-per-app",
  },
  {
    id: "config-upgrades",
    schema: ConfigUpgradeStore,
    version: CONFIG_UPGRADE_STATE_VERSION,
    source: { file: "engine/src/config-upgrade/state.ts", schema: "ConfigUpgradeStore" },
    lifecycle: {
      membership: {
        of: "shown[] and dismissed[] per canonicalAppRoot",
        transitions: configUpgradeReceiptTransitions,
      },
    },
    appOwnership: {
      retiredBy: "retireAppRecords, once the app folder is gone",
      foundBy: { notNeeded: "notice receipts are not leftover app resources to reclaim" },
    },
  },
  {
    id: "scratch-registry",
    schema: ScratchRegistryEntriesSchema,
    version: SCRATCH_REGISTRY_VERSION,
    source: { file: "engine/src/scratch-app/registry.ts", schema: "ScratchRegistryEntriesSchema" },
    lifecycle: scratchRegistryTransitions,
    appOwnership: {
      retiredBy: "scratch destroy",
      foundBy: { notNeeded: "scratch:gc reads the registry itself" },
    },
  },
  {
    id: "tunnel-registry",
    schema: TunnelRegistryEntries,
    version: TUNNEL_REGISTRY_VERSION,
    source: { file: "engine/src/tunnel/registry.ts", schema: "TunnelRegistryEntries" },
    lifecycle: "none",
    appOwnership: {
      retiredBy: "the next share, once the tunnel's process has ended",
      foundBy: { notNeeded: "an entry names a process, not a folder" },
    },
  },
  {
    id: "artifact-pull-checks",
    schema: PullChecks,
    version: PULL_CHECK_VERSION,
    source: { file: "engine/src/services/artifact-refresh.ts", schema: "PullChecks" },
    lifecycle: "none",
    appOwnership: "not-per-app",
  },
  {
    id: "accelerated-start",
    schema: PendingStart,
    version: PENDING_START_VERSION,
    source: { file: "engine/src/operations/accelerated-start-record.ts", schema: "PendingStart" },
    lifecycle: { fields: { phase: pendingStartTransitions } },
    appOwnership: { retiredBy: "destroy, once the unfinished start is disposed", foundBy: "startJournals" },
  },
  {
    id: "global-reconciliation",
    schema: GlobalReconciliationState,
    version: GLOBAL_RECONCILIATION_VERSION,
    source: { file: "engine/src/global-app/reconciliation.ts", schema: "GlobalReconciliationState" },
    lifecycle: { obligations: pendingOperations },
    appOwnership: "not-per-app",
  },
  {
    id: "mutagen-session-ledger",
    schema: SessionLedger,
    version: SESSION_LEDGER_VERSION,
    source: { file: "plugins/file-sync-mutagen/src/session-ledger.ts", schema: "SessionLedger" },
    lifecycle: {
      fields: { "sessions[].phase": sessionReceiptTransitions, "appDrains[].phase": drainTransitions },
    },
    appOwnership: { retiredBy: "file-sync disposal, then forgetDisposal", foundBy: "appliedState" },
  },
  {
    id: "volume-initialization",
    schema: Schema.NullOr(StoredVolumeInitialization),
    version: VOLUME_INITIALIZATION_VERSION,
    source: {
      file: "state-store/src/volume-initialization-record.ts",
      schema: "Schema.NullOr(StoredVolumeInitialization)",
    },
    lifecycle: {
      fields: {
        state: volumeInitializationTransitions,
        root: volumeRootInitializationTransitions,
      },
    },
    appOwnership: { retiredBy: "deletion of the volume it describes", foundBy: "runtimeResources" },
  },
  {
    id: "volume-publication",
    schema: Schema.NullOr(VolumePublicationRecord),
    version: VOLUME_PUBLICATION_VERSION,
    source: {
      file: "state-store/src/volume-publication.ts",
      schema: "Schema.NullOr(VolumePublicationRecord)",
    },
    lifecycle: volumePublicationTransitions,
    appOwnership: { retiredBy: "deletion of the volume it describes", foundBy: "runtimeResources" },
  },
  {
    id: "database-migration",
    schema: Schema.NullOr(DatabaseMigrations),
    version: DATABASE_MIGRATION_VERSION,
    source: { file: "state-store/src/database-migration.ts", schema: "Schema.NullOr(DatabaseMigrations)" },
    lifecycle: { membership: { of: "[]", transitions: databaseMigrationTransitions } },
    appOwnership: { retiredBy: "deletion of the volume it describes", foundBy: "runtimeResources" },
  },
  {
    id: "windows-sync-helper-receipt",
    schema: WindowsSyncHelperReceipt,
    version: WINDOWS_SYNC_HELPER_RECEIPT_VERSION,
    source: {
      file: "plugins/provider-lando/src/windows-sync-helper-receipt.ts",
      schema: "WindowsSyncHelperReceipt",
    },
    lifecycle: windowsSyncHelperTransitions,
    appOwnership: { retiredBy: "removal of the sync volume it describes", foundBy: "startJournals" },
  },
  {
    id: "resource-ownership",
    schema: ResourceOwnershipInventory,
    version: RESOURCE_OWNERSHIP_VERSION,
    source: { file: "container-runtime/src/resource-ownership.ts", schema: "Inventory" },
    lifecycle: "none",
    appOwnership: { retiredBy: "provider teardown, per resource it removes", foundBy: "resourceOwnership" },
  },
  {
    id: "app-checkpoint",
    schema: AppCheckpointInfo,
    version: CHECKPOINT_VERSION,
    source: { file: "data-mover/src/checkpoint-store.ts", schema: "AppCheckpointInfo" },
    lifecycle: { presence: checkpointTransitions },
    appOwnership: {
      retiredBy: "checkpoint removal, destroy --purge, or approved apps:gc recovery cleanup",
      foundBy: "recovery",
    },
  },
  {
    id: "apps-gc-recovery",
    schema: PendingRecovery,
    version: RECOVERY_JOURNAL_VERSION,
    source: { file: "data-mover/src/recovery-journal.ts", schema: "PendingRecovery" },
    lifecycle: { presence: recoveryTransitions },
    appOwnership: {
      retiredBy: "reapproved apps:gc recovery cleanup or destroy --purge",
      foundBy: "recovery",
    },
  },
  {
    id: "snapshot-sidecar",
    schema: SnapshotSidecar,
    version: SNAPSHOT_INFO_VERSION,
    source: { file: "data-mover/src/snapshot-catalog.ts", schema: "SnapshotSidecar" },
    lifecycle: "none",
    appOwnership: {
      retiredBy: "snapshot removal, destroy --purge, or approved apps:gc recovery cleanup",
      foundBy: "recovery",
    },
  },
  {
    id: "global-policy",
    schema: GlobalPolicy,
    version: GLOBAL_POLICY_VERSION,
    source: { file: "engine/src/global-app/enablement.ts", schema: "GlobalPolicy" },
    lifecycle: "none",
    appOwnership: "not-per-app",
  },
  {
    id: "include-lockfile",
    schema: LockEntriesSchema,
    version: INCLUDE_LOCKFILE_VERSION,
    source: { file: "landofile/src/include-lockfile.ts", schema: "LockEntriesSchema" },
    lifecycle: "none",
    appOwnership: {
      retiredBy: "deletion of the app folder that holds it",
      foundBy: { notNeeded: "it is a project file" },
    },
  },
  {
    id: "windows-published-container-receipt",
    schema: PublishedContainerReceiptSchema,
    version: PUBLISHED_CONTAINER_RECEIPT_VERSION,
    source: {
      file: "plugins/provider-lando/src/windows-nft-receipt.ts",
      schema: "PublishedContainerReceiptSchema",
    },
    lifecycle: "none",
    appOwnership: {
      retiredBy: "teardown, once the container is removed, or the next container published for that service",
      foundBy: { notNeeded: "it names an app id and address, not a folder" },
    },
  },
] as const satisfies ReadonlyArray<InternalPersistedStore>;

/**
 * Durable bucket specs that deliberately stay out of the registry. Each reason
 * says why a narrowed schema cannot strand state a later run depends on, or
 * which other surface already guards it.
 */
export const UNREGISTERED_DURABLE_BUCKETS: ReadonlyArray<
  BucketSite & { readonly reason: string; readonly appOwnership: AppOwnership }
> = [
  {
    file: "container-runtime/src/applied-state.ts",
    schema: "AppliedPlan",
    reason: "Guarded as the published applied-state store through the AppliedAppPlan schema surface.",
    appOwnership: { retiredBy: "provider teardown", foundBy: "appliedState" },
  },
  {
    file: "container-runtime/src/applied-state.ts",
    schema: "AppliedPlans",
    reason: "Record of AppliedAppPlan values; guarded as the published applied-state store.",
    appOwnership: { retiredBy: "provider teardown", foundBy: "appliedState" },
  },
  {
    file: "engine/src/operations/list-apps-legacy-prune.ts",
    schema: "LegacyAppliedPlan",
    reason: "Frozen legacy inventory format that is only read so it can be deleted.",
    appOwnership: {
      retiredBy: "the first apps:list that reads it",
      foundBy: { notNeeded: "the reader deletes it" },
    },
  },
  {
    file: "engine/src/scratch-app/plan.ts",
    schema: "ScratchDesiredPlan",
    reason: "Plan cache: quarantined on corruption, discarded on version mismatch, re-planned.",
    appOwnership: {
      retiredBy: "scratch destroy, with the scratch folder",
      foundBy: { notNeeded: "scratch:gc reads the scratch folders" },
    },
  },
  {
    file: "engine/src/services/host-shell-history.ts",
    schema: "HistorySchema",
    reason: "Free-form shell history lines through a text codec; no structured shape to narrow.",
    appOwnership: { retiredBy: "retireAppRecords, once the app folder is gone", foundBy: "commandCaches" },
  },
  {
    file: "plugins/provider-lando/src/plugin-runtime.ts",
    schema: "Schema.String",
    reason: "Opaque runtime generation token; any string decodes.",
    appOwnership: "not-per-app",
  },
  {
    file: "plugins/provider-lando/src/runtime-network.ts",
    schema: "Schema.String",
    reason: "Opaque random key; any string decodes, and losing it only relaunches the runtime service once.",
    appOwnership: "not-per-app",
  },
  {
    file: "plugins/proxy-traefik/src/route-reload-state.ts",
    schema: "AckSchema",
    reason: "Reload acknowledgement digest; discarding it only forces one extra Traefik reload.",
    appOwnership: { retiredBy: "route withdrawal", foundBy: "appliedState" },
  },
];
