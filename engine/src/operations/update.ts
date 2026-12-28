/** Public update operation contracts. */

export { checkCoreReplacement } from "../update/compatibility.ts";
export type { UpdateError } from "../update/errors.ts";
export {
  UpdateChecksumSignatureVerificationError,
  UpdateChecksumVerificationError,
  UpdateDowngradeError,
  UpdateLaunchProbeError,
  UpdateManifestReplayError,
  UpdateMinimumVersionError,
  UpdateNetworkError,
  UpdatePermissionError,
  UpdateSignatureVerificationError,
} from "../update/errors.ts";
export type { UpdateManifestFetcher } from "../update/manifest.ts";
export {
  UpdateResultSchema,
  defaultFetchManifestBytes,
  resolveUpdateManifestUrl,
  updateChannelForVersion,
} from "../update/manifest.ts";
export type {
  PluginUpdateRunInput,
  PluginUpdateRunResult,
  PluginUpdateRunner,
  UpdateOptions,
  UpdateResult,
} from "../update/operation.ts";
export { rollbackUpdate, update } from "../update/operation.ts";
export type {
  AdvertisedPluginVersion,
  PlanUpdatesInput,
  PluginUpdateInventoryItem,
  PluginUpdateMetadata,
  PluginUpdatePlanRow,
  PluginUpdateReason,
  UpdatePlan,
  UpdatePlanRow,
  UpdateSelection,
} from "../update/plugin-plan.ts";
export { planUpdates } from "../update/plugin-plan.ts";
export type {
  UpdateChecksumSignatureInput,
  UpdateChecksumSignatureVerifier,
  UpdateManifestSignatureInput,
  UpdateManifestSignatureVerifier,
} from "../update/verify.ts";
