import { Schema } from "effect";

import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { FileSyncInfo } from "./file-sync-policy.ts";
import { AppLifecycleEventName } from "./landofile-events.ts";
import { StorageScope } from "./mounts.ts";
import { CheckResult } from "./networking.ts";
import { OwnedResourcesCleanupResult } from "./resource-ownership.ts";
import { ServiceInfo, StartedService } from "./service-info.ts";
import { ContainerBringDownReceipt, ServiceShutdownObservation } from "./service-shutdown.ts";
import { ValidationIssue } from "./validation-issue.ts";

// ==== Lifecycle results
// Outcomes returned when an App handle changes its services or resources.

const FailedEventStep = Schema.Struct({
  _tag: Schema.String.annotate({ description: "Machine-readable error tag for the failed step." }),
  message: Schema.String.annotate({ description: "Redacted explanation of why the step failed." }),
  remediation: Schema.String.annotate({ description: "Suggested action to address the step failure." }),
  issues: Schema.optionalKey(Schema.Array(ValidationIssue)).annotate({
    description: "Located validation issues for a step refused before execution.",
  }),
}).annotate({ description: "The tagged diagnostic for the failed step." });

const FailedPostEventName = AppLifecycleEventName.pick([
  "post-init",
  "post-start",
  "post-stop",
  "post-restart",
  "post-rebuild",
  "post-destroy",
]).annotate({ description: "The lifecycle event whose Landofile step failed." });

export const LandofileEventsOutcome = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ran").annotate({
      description: "The operation ran the Landofile's lifecycle steps.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped").annotate({
      description: "The operation could not source the Landofile's lifecycle steps.",
    }),
    reason: Schema.String.annotate({
      description:
        "Why the steps were skipped: no Landofile at the applied root, a Landofile that failed to load, or one that describes another app or provider.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("failed").annotate({
      description: "The operation completed, but a Landofile step for this event failed.",
    }),
    event: FailedPostEventName,
    stepFailure: FailedEventStep,
    additionalFailures: Schema.optionalKey(
      Schema.Array(Schema.Struct({ event: FailedPostEventName, stepFailure: FailedEventStep })),
    ).annotate({ description: "Later post-events whose steps also failed, in order." }),
  }),
]).annotate({
  description:
    "Whether the operation ran the Landofile's `events:` and `hostEvents` steps, skipped them, or completed with a failed post-event step.",
});
export type LandofileEventsOutcome = typeof LandofileEventsOutcome.Type;

export const StartAppResult = Schema.Struct({
  dataVersionChanges: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        service: Schema.String.annotate({ description: "Service whose database data changed version." }),
        from: Schema.String.annotate({ description: "Version of the data before the change." }),
        to: Schema.String.annotate({ description: "Version of the data after the change." }),
        restorePoint: Schema.optionalKey(Schema.String).annotate({
          description: "Id of the snapshot of the data before the change.",
        }),
      }),
    ),
  ).annotate({
    description: "Databases whose data this command upgraded or took back to a restore point.",
  }),
  credentialChanges: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        service: Schema.String.annotate({
          description: "Service whose database credentials were verified.",
          [SchemaNotCredentialAnnotationId]: true,
        }),
        family: Schema.Literals(["postgres", "mysql", "mariadb", "mongodb", "mssql"]).annotate({
          description: "Database family.",
        }),
        changedMembers: Schema.Array(
          Schema.Literals(["user", "password", "database", "rootPassword"]),
        ).annotate({ description: "Credential members changed without exposing their values." }),
      }),
    ),
  ).annotate({ description: "Verified database credential changes made during activation." }),
  app: Schema.String.annotate({ description: "Name of the started app." }),
  servicesStarted: Schema.Array(StartedService).annotate({
    description: "Services started with their observed endpoints and connections.",
  }),
  checks: Schema.optionalKey(Schema.Array(CheckResult)).annotate({
    description: "Post-start endpoint checks, when scanning was performed.",
  }),
  servicesRemoved: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Names of services whose containers were removed because the Landofile no longer defines them; omitted when a service selection removed nothing.",
  }),
  servicesStayedDown: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Unselected planned services verified absent, exited, created, dead, or paused after a selected start. Omits running, restarting, and unverified services; omitted when empty or on a whole-app start.",
  }),
}).annotate({ description: "Services and optional readiness checks returned after starting an app." });
export type StartAppResult = typeof StartAppResult.Type;

export const StopAppOutcome = Schema.Literals(["stopped", "unchanged"]).annotate({
  description:
    "`stopped` when the operation stopped a container, or `unchanged` when there was nothing left running to stop.",
});
export type StopAppOutcome = typeof StopAppOutcome.Type;

export const DestroyAppOutcome = Schema.Literals(["destroyed", "unchanged"]).annotate({
  description:
    "`destroyed` when the operation removed anything, or `unchanged` when there was nothing to remove.",
});
export type DestroyAppOutcome = typeof DestroyAppOutcome.Type;

export const StopAppResult = Schema.Struct({
  app: Schema.String.annotate({
    description: "Name of the stopped app; when only applied state remains, its app id or root.",
  }),
  outcome: Schema.optionalKey(StopAppOutcome),
  runtimeState: Schema.optionalKey(Schema.Literals(["idle", "running"])).annotate({
    description: "Provider runtime state observed before stopping the app, when known.",
  }),
  servicesStopped: Schema.Array(Schema.String).annotate({
    description: "Names of the services stopped by the operation.",
  }),
  containers: Schema.optionalKey(Schema.Array(ContainerBringDownReceipt)).annotate({
    description:
      "What the stop did to each container it addressed. Stop keeps containers, so actions are `stopped`, `already-stopped`, or `absent`; `removed` appears only for the retained file-sync writers of an unfinished accelerated start on Windows. Omitted when the provider reported no containers.",
  }),
  servicesKeptRunning: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Names of services that stayed running after a selected stop. Omitted for whole-app stop.",
  }),
  shutdownObservations: Schema.optionalKey(Schema.Array(ServiceShutdownObservation)).annotate({
    description: "Attributed daemon shutdown facts, when the provider supports observation.",
  }),
  landofileEvents: Schema.optionalKey(LandofileEventsOutcome).annotate({
    description: "Lifecycle-step outcome when the app teardown could run Landofile events.",
  }),
}).annotate({ description: "Service teardown and lifecycle-step outcomes returned after stopping an app." });
export type StopAppResult = typeof StopAppResult.Type;

export const RestartAppResult = Schema.Struct({
  app: Schema.String.annotate({ description: "Name of the restarted app." }),
  servicesStarted: StartAppResult.fields.servicesStarted,
  checks: StartAppResult.fields.checks,
  credentialChanges: StartAppResult.fields.credentialChanges,
  dataVersionChanges: StartAppResult.fields.dataVersionChanges,
  servicesRemoved: StartAppResult.fields.servicesRemoved,
}).annotate({ description: "Services and optional readiness checks returned after restarting an app." });
export type RestartAppResult = typeof RestartAppResult.Type;

const StorageResetStore = {
  store: Schema.String.annotate({ description: "Native name of the data volume." }),
  scope: StorageScope,
  databaseFamily: Schema.optionalKey(Schema.String).annotate({
    description: "Catalog database family when this store holds that database's data.",
  }),
  role: Schema.Literals(["data", "dependency-environment", "shadow", "home", "cache"]).annotate({
    description:
      "What the store holds: service data, a dependency environment, a shadow, a home, or a cache.",
  }),
  mounts: Schema.NonEmptyArray(
    Schema.Struct({
      service: Schema.String.annotate({ description: "Service that mounts the store." }),
      target: Schema.String.annotate({ description: "Container path the service mounts it at." }),
    }),
  ).annotate({ description: "Every desired service that mounts the store, with the path it uses." }),
};

export const StorageResetResult = Schema.Struct({
  reset: Schema.Array(
    Schema.Struct({
      ...StorageResetStore,
      previous: Schema.Literals(["removed", "absent"]).annotate({
        description:
          "`removed` when this run deleted the volume; `absent` when the proof found nothing to delete.",
      }),
      fresh: Schema.Literals(["created", "unconfirmed"]).annotate({
        description:
          "`created` when this run recorded a creation fact for the store; `unconfirmed` when none was reported.",
      }),
    }),
  ).annotate({ description: "Stores this reset deleted and recreated." }),
  kept: Schema.Array(
    Schema.Union([
      Schema.Struct({
        ...StorageResetStore,
        disposition: Schema.Literal("protected").annotate({
          description: "The store was kept because something still depends on its contents.",
        }),
        reason: Schema.Literals(["home", "cache", "global", "shared", "subpath"]).annotate({
          description: "Why the store is protected from this reset.",
        }),
      }),
      Schema.Struct({
        ...StorageResetStore,
        disposition: Schema.Literal("not-targeted").annotate({
          description: "The store was not part of this reset's request.",
        }),
      }),
    ]),
  ).annotate({ description: "Stores of the named services that survive this reset." }),
}).annotate({
  description: "Which volumes a storage reset deleted, recreated, or kept, and why.",
});
export type StorageResetResult = typeof StorageResetResult.Type;

export const StorageResetAppResult = Schema.Struct({
  ...StartAppResult.fields,
  storage: StorageResetResult.annotate({ description: "Volumes replaced or kept by `lando storage:reset`." }),
}).annotate({ description: "A selected start on fresh storage, with the storage reset outcome." });
export type StorageResetAppResult = typeof StorageResetAppResult.Type;

// ==== Read-only storage inventory ====

const StorageListMount = Schema.Struct({
  service: Schema.String.annotate({ description: "Service that mounts the store." }),
  target: Schema.String.annotate({ description: "Container path the service mounts it at." }),
  serviceReset: Schema.Literals(["replaced", "home", "shared", "cache", "global", "subpath"]).annotate({
    description: "Whether a reset naming only this service replaces the store, or why it keeps it.",
  }),
  pathReset: Schema.Boolean.annotate({
    description: "Whether naming only this service and this mount's path selects the store for reset.",
  }),
});

const StorageListStore = Schema.Struct({
  ...StorageResetStore,
  mounts: Schema.Array(StorageListMount).annotate({
    description: "Planned mounts and their reset behavior.",
  }),
  presence: Schema.Literals(["present", "absent", "unknown"]).annotate({
    description: "Observed native volume presence, independent of reset eligibility.",
  }),
});

const VolumeHeldBy = Schema.Literals(["app", "other"]).annotate({
  description:
    "`app` when every non-helper holder belongs to this app or a superseded realization at its root on the same provider; `other` when a holder could not be attributed to this app.",
});

const RemovedServiceContainer = Schema.Struct({
  service: Schema.NonEmptyString.annotate({ description: "Service no longer defined by the app." }),
  container: Schema.NonEmptyString.annotate({ description: "Exact native container ID." }),
});

const StorageUnusedVolume = Schema.Struct({
  store: StorageResetStore.store,
  approval: Schema.optionalKey(Schema.String).annotate({
    description:
      "Opaque token consenting to attempt deletion of this exact volume and its listed leftover containers. Present only for prune candidates. Prune rechecks under lock and keeps volumes still in use.",
  }),
  scope: Schema.optionalKey(StorageScope).annotate({
    description: "Scope when present in provider metadata.",
  }),
  createdAt: Schema.optionalKey(Schema.DateTimeUtcFromString).annotate({
    description: "Creation time when reported by the provider.",
  }),
  usage: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("unheld").annotate({ description: "Identity and no holders verified." }),
    }),
    Schema.Struct({
      kind: Schema.Literal("removed-service").annotate({
        description:
          "Every non-helper holder is a verified leftover of a service removed from the current app. Prune can remove these containers after approval if no live helper remains.",
      }),
      containers: Schema.NonEmptyArray(RemovedServiceContainer).annotate({
        description: "Removed-service containers mounting this volume.",
      }),
    }),
    Schema.Struct({
      kind: Schema.Literal("held").annotate({
        description: "One or more non-helper containers mount the volume and cannot all be removed by prune.",
      }),
      holders: Schema.NonEmptyArray(Schema.String).annotate({ description: "Names of holding containers." }),
      heldBy: VolumeHeldBy,
    }),
    Schema.Struct({
      kind: Schema.Literal("helpers").annotate({
        description:
          "Only Lando data helper containers hold the volume; prune removes the ones it proves stale.",
      }),
      holders: Schema.NonEmptyArray(Schema.String).annotate({
        description: "Names of the helper containers.",
      }),
    }),
    Schema.Struct({
      kind: Schema.Literal("unproven").annotate({ description: "The exact native binding was not proven." }),
    }),
  ]).annotate({ description: "Observed holder status, only queried for an exact native volume binding." }),
});

export const StorageListResult = Schema.Struct({
  app: Schema.String.annotate({ description: "The app whose storage was listed." }),
  stores: Schema.Array(StorageListStore).annotate({ description: "Planned stores in plan order." }),
  unused: Schema.Union([
    Schema.Struct({
      observed: Schema.Literal(true).annotate({ description: "The inventory was read successfully." }),
      volumes: Schema.Array(StorageUnusedVolume).annotate({
        description: "Owned volumes no longer in the plan.",
      }),
    }),
    Schema.Struct({
      observed: Schema.Literal(false).annotate({ description: "No complete inventory was observed." }),
      reason: Schema.String.annotate({
        description: "Why the unused volume inventory could not be observed.",
      }),
    }),
  ]).annotate({ description: "Unused app data volumes or an explanation of why they could not be listed." }),
}).annotate({ description: "Planned and unused storage reported by `lando storage:list`." });
export type StorageListResult = typeof StorageListResult.Type;

// ==== Exact unused-volume removal ====

const PruneVolumeFields = {
  store: StorageResetStore.store,
  scope: StorageUnusedVolume.fields.scope,
};

export const StoragePruneResult = Schema.Struct({
  app: Schema.String.annotate({ description: "The app whose unused storage was considered." }),
  unmatchedApprovals: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Distinct approval tokens that matched no candidate in the locked inventory, in input order. Omitted when none were unmatched.",
  }),
  containersRemoved: Schema.Array(RemovedServiceContainer).annotate({
    description: "Removed-service containers deleted during this prune, each reported once.",
  }),
  removed: Schema.Array(Schema.Struct(PruneVolumeFields)).annotate({
    description: "Unused volumes that were deleted.",
  }),
  skipped: Schema.Array(
    Schema.Union([
      Schema.Struct({
        ...PruneVolumeFields,
        reason: Schema.Literal("held").annotate({ description: "A container still uses the volume." }),
        holders: Schema.Array(Schema.String).annotate({
          description: "Known holders; the engine may refuse deletion without naming them.",
        }),
        heldBy: Schema.optionalKey(VolumeHeldBy).annotate({
          description:
            "Whose containers hold the volume; absent when the engine refused without Lando observing the holders.",
        }),
      }),
      Schema.Struct({
        ...PruneVolumeFields,
        reason: Schema.Literal("helpers").annotate({
          description: "A Lando data helper still uses the volume and was not proven stale.",
        }),
        holders: Schema.NonEmptyArray(Schema.String).annotate({
          description: "Names of the helper containers.",
        }),
      }),
      Schema.Struct({
        ...PruneVolumeFields,
        reason: Schema.Literal("unproven").annotate({ description: "Exact volume ownership was unproven." }),
        detail: Schema.String.annotate({ description: "Which part of the proof was missing." }),
      }),
      Schema.Struct({
        ...PruneVolumeFields,
        reason: Schema.Literal("not-approved").annotate({
          description: "This exact volume was not approved for deletion.",
        }),
      }),
      Schema.Struct({
        ...PruneVolumeFields,
        reason: Schema.Literal("gone").annotate({
          description: "Something outside this prune removed the volume before Lando could.",
        }),
      }),
    ]),
  ).annotate({ description: "Unused volumes kept and the reason for each." }),
}).annotate({ description: "Result of removing the app's unused volumes with `lando storage:prune`." });
export type StoragePruneResult = typeof StoragePruneResult.Type;

export const RebuildAppResult = Schema.Struct({
  app: Schema.String.annotate({ description: "Name of the rebuilt app." }),
  servicesRebuilt: Schema.Array(Schema.String).annotate({
    description: "Names of the services rebuilt by the operation.",
  }),
  servicesStarted: StartAppResult.fields.servicesStarted,
  checks: StartAppResult.fields.checks,
  credentialChanges: StartAppResult.fields.credentialChanges,
  dataVersionChanges: StartAppResult.fields.dataVersionChanges,
  servicesRemoved: StartAppResult.fields.servicesRemoved,
}).annotate({
  description: "Rebuilt services and their post-start observations returned after rebuilding an app.",
});
export type RebuildAppResult = typeof RebuildAppResult.Type;

export const BuiltImageCleanup = Schema.Struct({
  removed: Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Number of built images removed.",
  }),
  released: Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Number of built images retained for reuse after releasing their owner.",
  }),
  inUse: Schema.Array(
    Schema.Struct({
      ref: Schema.String.annotate({ description: "Image name or ID retained because it is in use." }),
      containers: Schema.Array(Schema.String).annotate({
        description: "Names of containers using the image; may be empty.",
      }),
      reason: Schema.String.annotate({
        description: "The runtime's explanation of what still uses the image.",
      }),
    }),
  ).annotate({ description: "Built images retained because they are in use." }),
}).annotate({ description: "Built-image cleanup and retention outcomes." });
export type BuiltImageCleanup = typeof BuiltImageCleanup.Type;

export const DestroyAppResult = Schema.Struct({
  skipped: OwnedResourcesCleanupResult.fields.skipped,
  app: Schema.String.annotate({
    description: "Name of the destroyed app; when only applied state remains, its app id or root.",
  }),
  outcome: Schema.optionalKey(DestroyAppOutcome),
  servicesDestroyed: Schema.Array(Schema.String).annotate({
    description: "Names of the services destroyed by the operation.",
  }),
  containers: Schema.optionalKey(Schema.Array(ContainerBringDownReceipt)).annotate({
    description: "What destroy did to each container it addressed, when the provider reported receipts.",
  }),
  dataVolumesRemoved: Schema.Boolean.annotate({
    description:
      "Whether the operation actually removed at least one of the app's named data volumes; not proof that every data volume is gone.",
  }),
  cacheVolumesRemoved: Schema.Boolean.annotate({
    description:
      "Whether the operation actually removed at least one of the app's named cache volumes; not proof that every cache volume is gone.",
  }),
  snapshotsRemoved: Schema.Number.annotate({
    description:
      "Number of app snapshots removed; only a snapshot purge (`lando destroy --purge`) removes them.",
  }),
  landofileEvents: StopAppResult.fields.landofileEvents,
  shutdownObservations: StopAppResult.fields.shutdownObservations,
  builtImages: Schema.optionalKey(BuiltImageCleanup).annotate({
    description: "Built-image cleanup outcomes, when cleanup was attempted.",
  }),
}).annotate({
  description: "Resources removed and lifecycle-step outcomes returned after destroying an app.",
});
export type DestroyAppResult = typeof DestroyAppResult.Type;

// ==== Introspection results
// Observed services and host integration available to an App handle.

export const InfoAppAgentEnv = Schema.Struct({
  enabled: Schema.Boolean.annotate({
    description: "Whether agent environment forwarding is enabled for this app.",
  }),
  forwarded: Schema.Array(Schema.String).annotate({
    description: "Names of the environment variables forwarded into services.",
  }),
}).annotate({ description: "Agent environment forwarding reported by app introspection." });
export type InfoAppAgentEnv = typeof InfoAppAgentEnv.Type;

export const InfoAppHostProxy = Schema.Struct({
  runLando: Schema.Struct({
    availability: Schema.Literals(["available", "unavailable"]).annotate({
      description:
        "Whether the selected services have a configured, provider-supported Lando command bridge; not worker health.",
    }),
    reason: Schema.optionalKey(Schema.String).annotate({
      description: "Explanation of host-proxy command availability.",
    }),
  }).annotate({ description: "Availability of the in-container Lando command bridge." }),
}).annotate({
  description: "Configured host-proxy capability for selected eligible services, not worker liveness.",
});
export type InfoAppHostProxy = typeof InfoAppHostProxy.Type;

/**
 * Filesystem applied-state observation for `lando info`. Distinct from service runtime status:
 * a newer or damaged record is unknown with a version/unreadable diagnosis, never silent absence.
 */
const infoAppliedStateIssueFields = {
  path: Schema.String.annotate({ description: "Path to the applied-state file." }),
  message: Schema.String.annotate({ description: "Why Lando could not read the applied state." }),
  remediation: Schema.String.annotate({ description: "How to recover from the reported issue." }),
};

export const InfoAppliedStateIssue = Schema.Union([
  Schema.Struct({
    ...infoAppliedStateIssueFields,
    reason: Schema.Literal("unreadable").annotate({ description: "The applied state could not be read." }),
  }),
  Schema.Struct({
    ...infoAppliedStateIssueFields,
    reason: Schema.Literal("newer-version").annotate({
      description: "A newer Lando wrote this applied state.",
    }),
    storedVersion: Schema.Int.annotate({ description: "Applied-state format version stored on disk." }),
    supportedVersion: Schema.Int.annotate({
      description: "Applied-state format version this Lando supports.",
    }),
    writtenBy: Schema.optionalKey(
      Schema.String.annotate({ description: "Lando version that wrote the record, when recorded." }),
    ),
  }),
]).annotate({
  description:
    "A diagnosis for applied provider state that Lando leaves in place because it cannot read it safely.",
});
export type InfoAppliedStateIssue = typeof InfoAppliedStateIssue.Type;

export const InfoAppPage = Schema.Struct({
  name: Schema.String.annotate({ description: "Name `lando open <name>` takes." }),
  service: Schema.optionalKey(Schema.String).annotate({
    description: "Service the page names. Omitted when the page follows what `lando open` opens.",
  }),
  path: Schema.String.annotate({
    description: "Path of the page under its URL, as written in the Landofile; empty for the front page.",
  }),
  url: Schema.optionalKey(Schema.String).annotate({
    description: "URL `lando open <name>` opens now. Omitted when nothing is serving the page.",
  }),
}).annotate({ description: "A page named under `pages:` in the Landofile." });
export type InfoAppPage = typeof InfoAppPage.Type;

export const InfoAppResult = Schema.Struct({
  app: Schema.String.annotate({ description: "Name of the inspected app." }),
  dataName: Schema.optionalKey(Schema.String).annotate({
    description:
      "Original name used by this folder's persisted data, present when it differs from the app name.",
  }),
  services: Schema.Array(ServiceInfo).annotate({
    description: "Observed service status, endpoints, and connection metadata.",
  }),
  pages: Schema.optionalKey(Schema.Array(InfoAppPage)).annotate({
    description:
      "Pages the Landofile names, in the order written. With a service selection, only the pages of those services. Omitted when there are none or the Landofile does not load.",
  }),
  agentEnv: Schema.optionalKey(InfoAppAgentEnv).annotate({
    description: "Agent environment forwarding details, when configured.",
  }),
  hostProxy: Schema.optionalKey(InfoAppHostProxy).annotate({
    description:
      "In-container Lando command capability, present when a selected service is host-proxy eligible or when the app is a workspace, which never gets it; not worker health.",
  }),
  fileSync: Schema.optionalKey(FileSyncInfo).annotate({
    description: "File synchronization status, when available.",
  }),
  appliedStateIssue: Schema.optionalKey(InfoAppliedStateIssue).annotate({
    description: "Present only when Lando cannot safely read this app's applied-state record.",
  }),
}).annotate({ description: "Service and host-integration observations returned when inspecting an app." });
export type InfoAppResult = typeof InfoAppResult.Type;

export const CheckAppResult = Schema.Struct({
  app: Schema.String.annotate({ description: "Name of the checked app, as Lando last applied it." }),
  checks: Schema.Array(CheckResult).annotate({
    description:
      "One result per URL checked, in plan order; empty when no running service has a host HTTP address to check.",
  }),
  servicesDown: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Applied services the provider reports stopped or paused; they have no live address, so they have no checks. Omitted when none is down.",
  }),
}).annotate({ description: "URL checks rerun against a running app without restarting it." });
export type CheckAppResult = typeof CheckAppResult.Type;

// ==== Command execution results
// Captured process results from service execution and named tooling.

export const ExecAppResult = Schema.Struct({
  app: Schema.String.annotate({ description: "Name of the app where the command ran." }),
  service: Schema.String.annotate({ description: "Service that executed the command." }),
  command: Schema.Array(Schema.String).annotate({
    description: "Executed command and its ordered arguments.",
  }),
  exitCode: Schema.Number.annotate({ description: "Exit code returned by the command process." }),
  stdout: Schema.optionalKey(Schema.String).annotate({
    description:
      "Captured standard output, including an empty string for an empty capture; omitted when a live sink received the bytes.",
  }),
  stderr: Schema.optionalKey(Schema.String).annotate({
    description:
      "Captured standard error, including an empty string for an empty capture; omitted when a live sink received the bytes.",
  }),
}).annotate({
  description: "Captured output and exit status returned after executing a command in an app service.",
});
export type ExecAppResult = typeof ExecAppResult.Type;

export const ToolingResult = Schema.Struct({
  tool: Schema.String.annotate({ description: "Identifier of the tooling task that ran." }),
  service: Schema.String.annotate({ description: "Service that executed the tooling task." }),
  exitCode: Schema.Number.annotate({ description: "Exit code returned by the tooling task." }),
  stdout: ExecAppResult.fields.stdout,
  stderr: ExecAppResult.fields.stderr,
  started: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.String).annotate({
      description:
        "Services this command started because a step's container was idle, including prerequisites, in start order. Omitted when the command started nothing.",
    }),
  ),
  parked: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.String).annotate({
      description:
        "Services in `started` that this command started parked, because their step resolves `whenStopped: park` or because the person running the command agreed to start the service parked after its own command stopped it: their containers run Lando's holding process in place of the service's own until `lando start` runs it. Omitted when the command parked nothing.",
    }),
  ),
}).annotate({ description: "Captured output and exit status returned after invoking an app tooling task." });
export type ToolingResult = typeof ToolingResult.Type;
