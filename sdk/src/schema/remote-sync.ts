import { Schema } from "effect";

import { AppPlanBase } from "./app-plan.ts";
import { DataEndpoint, SnapshotHandle, VolumeRef } from "./data-transfer.ts";
import { AppId, PortablePath, ServiceName } from "./primitives.ts";

export const RemoteEnvId = Schema.String;
export type RemoteEnvId = typeof RemoteEnvId.Type;

export const DatasetKind = Schema.Literals(["database", "files", "config", "blob"]);
export type DatasetKind = typeof DatasetKind.Type;

export const RemoteCapabilities = Schema.Struct({
  environments: Schema.Boolean,
  push: Schema.Boolean,
  datasets: Schema.Array(DatasetKind),
  tool: Schema.optionalKey(Schema.String),
  auth: Schema.optionalKey(Schema.Literals(["none", "token", "oauth", "basic", "ssh", "custom"])),
  protectedByDefault: Schema.optionalKey(Schema.Array(RemoteEnvId)),
});
export type RemoteCapabilities = typeof RemoteCapabilities.Type;

export const RemoteConfig = Schema.Struct({
  source: Schema.String.annotateKey({
    description: "Remote source specifier; the selected source plugin interprets its scheme and options.",
  }),
}).pipe((self) => Schema.StructWithRest(self, [Schema.Record(Schema.String, Schema.Unknown)]));
export type RemoteConfig = typeof RemoteConfig.Type;

// ==== App remote results
// Named remote configuration returned by App-handle remote operations.

export const AppRemoteEntry = Schema.Struct({
  name: Schema.String.annotate({ description: "Name of the remote in the app configuration." }),
  config: RemoteConfig.annotate({
    description: "Remote source configuration, including provider-specific settings.",
  }),
}).annotate({
  description: "A named remote and its provider configuration returned by an app remote listing.",
});
export type AppRemoteEntry = typeof AppRemoteEntry.Type;

export const AppRemoteMutationResult = Schema.Struct({
  app: Schema.String.annotate({ description: "Name of the app whose remote configuration changed." }),
  remote: Schema.String.annotate({ description: "Name of the remote added or removed." }),
  file: Schema.String.annotate({ description: "Path of the configuration file changed by the operation." }),
  config: RemoteConfig.annotate({
    description: "Remote source configuration, including provider-specific settings.",
  }),
}).annotate({
  description: "Configuration and file details returned after adding or removing an app remote.",
});
export type AppRemoteMutationResult = typeof AppRemoteMutationResult.Type;

export const DatasetBinding = Schema.Struct({
  service: Schema.optionalKey(ServiceName).annotateKey({
    description: "Service whose data the dataset binding targets.",
  }),
  path: Schema.optionalKey(PortablePath).annotateKey({
    description: "Portable path to the dataset within the target service.",
  }),
});
export type DatasetBinding = typeof DatasetBinding.Type;

export const RemoteEnvironment = Schema.Struct({
  id: RemoteEnvId.annotate({ description: "Identifier that selects this environment on the remote." }),
  label: Schema.optionalKey(Schema.String).annotate({ description: "Display name of the environment." }),
  protected: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether the remote marks this environment as protected.",
  }),
  default: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether this is the default environment of the remote.",
  }),
  datasets: Schema.optionalKey(Schema.Array(DatasetKind)).annotate({
    description: "Kinds of data this environment offers.",
  }),
}).annotate({ description: "An environment reported by a remote source." });
export type RemoteEnvironment = typeof RemoteEnvironment.Type;

export const RemoteLocator = Schema.Struct({
  remote: Schema.String,
  env: RemoteEnvId,
  dataset: DatasetKind,
  endpoint: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type RemoteLocator = typeof RemoteLocator.Type;

export const RemoteFetchOptions = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  expectedDigest: Schema.optionalKey(Schema.String),
});
export type RemoteFetchOptions = typeof RemoteFetchOptions.Type;

export const RemoteSendOptions = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  protectedEnvConfirmed: Schema.optionalKey(Schema.Boolean),
  expectedDigest: Schema.optionalKey(Schema.String),
});
export type RemoteSendOptions = typeof RemoteSendOptions.Type;

export const RemoteTestResult = Schema.Struct({
  ok: Schema.Boolean.annotate({ description: "Whether the remote passed its check." }),
  env: Schema.optionalKey(RemoteEnvId).annotate({
    description: "Environment that was checked, when reported.",
  }),
  message: Schema.optionalKey(Schema.String).annotate({ description: "Explanation of the outcome." }),
  remediation: Schema.optionalKey(Schema.String).annotate({
    description: "Suggested action when the check did not pass.",
  }),
}).annotate({ description: "Outcome of testing or setting up an app remote." });
export type RemoteTestResult = typeof RemoteTestResult.Type;

export const DatasetCapabilities = Schema.Struct({
  capture: Schema.Boolean,
  apply: Schema.Boolean,
  localStore: Schema.optionalKey(Schema.Boolean),
  destructiveApply: Schema.optionalKey(Schema.Boolean),
});
export type DatasetCapabilities = typeof DatasetCapabilities.Type;

export const DatasetArtifactFormat = Schema.Struct({
  endpoint: Schema.Literals(["stream", "hostArchive"]),
  mediaType: Schema.optionalKey(Schema.String),
  archiveFormat: Schema.optionalKey(Schema.Literals(["tar", "tar.gz", "tar.zst"])),
});
export type DatasetArtifactFormat = typeof DatasetArtifactFormat.Type;

export const DatasetContext = Schema.Struct({
  app: AppId,
  plan: AppPlanBase,
  service: Schema.optionalKey(ServiceName),
  creds: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  binding: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type DatasetContext = typeof DatasetContext.Type;

export const DatasetCaptureOptions = Schema.Struct({
  format: Schema.optionalKey(DatasetArtifactFormat),
  includeMetadata: Schema.optionalKey(Schema.Boolean),
});
export type DatasetCaptureOptions = typeof DatasetCaptureOptions.Type;

export const DatasetApplyOptions = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  snapshot: Schema.optionalKey(Schema.Boolean),
  expectedDigest: Schema.optionalKey(Schema.String),
});
export type DatasetApplyOptions = typeof DatasetApplyOptions.Type;

export const DatasetApplyResult = Schema.Struct({
  changed: Schema.Boolean,
  localStore: Schema.optionalKey(Schema.Union([VolumeRef, Schema.Null])),
  snapshot: Schema.optionalKey(SnapshotHandle),
  summary: Schema.optionalKey(Schema.String),
});
export type DatasetApplyResult = typeof DatasetApplyResult.Type;

export const SyncResult = Schema.Struct({
  direction: Schema.Literals(["pull", "push"]).annotate({
    description: "Whether data was pulled from or pushed to the remote.",
  }),
  remote: Schema.String.annotate({ description: "Name of the remote that took part." }),
  env: RemoteEnvId.annotate({ description: "Remote environment that took part." }),
  datasets: Schema.Array(DatasetKind).annotate({ description: "Kinds of data the operation covered." }),
  changed: Schema.Boolean.annotate({ description: "Whether the operation changed the destination." }),
  artifacts: Schema.optionalKey(Schema.Array(DataEndpoint)).annotate({
    description: "Data artifacts the operation transferred, when reported.",
  }),
  snapshots: Schema.optionalKey(Schema.Array(SnapshotHandle)).annotate({
    description: "Snapshots saved before local data was overwritten, when taken.",
  }),
  summary: Schema.optionalKey(Schema.String).annotate({
    description: "Short description of what was synchronized.",
  }),
}).annotate({ description: "Data moved between an app and a remote by a pull or push." });
export type SyncResult = typeof SyncResult.Type;

export const RemoteSourceContribution = Schema.Struct({
  id: Schema.String,
  module: Schema.String,
  capabilities: RemoteCapabilities,
  enabledByDefault: Schema.optionalKey(Schema.Boolean),
  summary: Schema.optionalKey(Schema.String),
});
export type RemoteSourceContribution = typeof RemoteSourceContribution.Type;

export const DatasetContribution = Schema.Struct({
  id: Schema.String,
  module: Schema.String,
  kind: DatasetKind,
  capabilities: Schema.optionalKey(DatasetCapabilities),
  enabledByDefault: Schema.optionalKey(Schema.Boolean),
  summary: Schema.optionalKey(Schema.String),
});
export type DatasetContribution = typeof DatasetContribution.Type;
