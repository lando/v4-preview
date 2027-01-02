import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { HostAliasName, WorkspaceInfo } from "@lando/sdk/schema";
import { Schema } from "effect";

export const WorkspaceIdentifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u),
);
export const WorkspaceSlug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u));
export const WorkspaceCommit = WorkspaceInfo.fields.commit;
export const WorkspaceId = WorkspaceInfo.fields.workspaceId;
export const WorkspaceGeneration = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
export const WorkspaceBytes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
export const WorkspaceCpus = Schema.Finite.check(
  Schema.isBetween({ minimum: 0.001, maximum: Number.MAX_SAFE_INTEGER }),
  Schema.isMultipleOf(0.001),
);
/** What `--cpus` can ask for, with the bounds of a claim's `limits.cpus`. A budget, or a share of one, can be smaller. */
export const WorkspaceCpuLimit = Schema.Finite.check(
  Schema.isBetween({ minimum: 0.01, maximum: 9_007_199 }),
  Schema.isMultipleOf(0.001),
);
export const WorkspaceMemory = WorkspaceBytes.check(Schema.isGreaterThanOrEqualTo(256 * 1024 ** 2));
export const WorkspaceTransferBytes = WorkspaceBytes.check(Schema.isLessThanOrEqualTo(256 * 1024 ** 2));
const Ttl = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_000_000_000_000 }));

export const WorkspaceOfferKey = Schema.Struct({
  label: WorkspaceIdentifier,
  generation: WorkspaceIdentifier,
});
export const WorkspaceScope = Schema.Struct({
  installationId: WorkspaceIdentifier,
  projectId: WorkspaceIdentifier,
  offer: Schema.optionalKey(WorkspaceOfferKey),
});
export type WorkspaceScope = typeof WorkspaceScope.Type;
const fields = {
  requestId: WorkspaceIdentifier,
  workspaceId: WorkspaceId,
  scope: WorkspaceScope,
  machine: Schema.Struct({ alias: WorkspaceIdentifier, installationId: WorkspaceIdentifier }),
  name: WorkspaceSlug,
  generation: WorkspaceGeneration,
};

const create = {
  ...fields,
  generation: Schema.Literal(0),
  method: Schema.Literal("create"),
  commit: WorkspaceCommit,
  noTransfer: Schema.Boolean,
  maxTransferBytes: WorkspaceTransferBytes,
  agent: Schema.optionalKey(HostAliasName),
  cpus: Schema.optionalKey(WorkspaceCpuLimit),
  memoryBytes: Schema.optionalKey(WorkspaceMemory),
  ttlMs: Schema.optionalKey(Ttl),
};
const existing = [
  Schema.Struct({ ...fields, method: Schema.Literal("start"), ttlMs: Schema.optionalKey(Ttl) }),
  Schema.Struct({ ...fields, method: Schema.Literal("stop") }),
  Schema.Struct({
    ...fields,
    method: Schema.Literal("remove"),
    preservedCommit: Schema.optionalKey(WorkspaceCommit),
  }),
] as const;

export const WorkspaceIntent = Schema.Union([Schema.Struct(create), ...existing]);
/** An intent in a ledger. Earlier versions accepted fewer CPUs than an engine can limit a container to. */
export const StoredWorkspaceIntent = Schema.Union([
  Schema.Struct({ ...create, cpus: Schema.optionalKey(WorkspaceCpus) }),
  ...existing,
]);
export type WorkspaceIntent = typeof WorkspaceIntent.Type;

export const intentDigest = (intent: WorkspaceIntent): string => sha256Hex(canonicalJson(intent));
