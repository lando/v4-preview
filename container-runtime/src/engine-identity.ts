import { engineIdentityFor, isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import type { EngineIdentity } from "@lando/sdk/schema";
import { Option, Schema } from "effect";

const CompatiblePodman = Schema.Struct({ BuildahVersion: Schema.String });
const Docker = Schema.Struct({ ID: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)) });

/** A short, stable id for an engine, so a message can name both sides of a mismatch. */
export const engineIdentityId = (identity: EngineIdentity): string =>
  identity.fingerprint.slice(identity.fingerprint.lastIndexOf(":") + 1).slice(0, 12);

/**
 * Why this command cannot act on records another engine holds, and what finishes the job. Both
 * cases name the engine that created the resources and the one connected now, because a reset
 * engine can leave its address answering under a new identity.
 */
export const foreignEngineDiagnosis = (input: {
  readonly providerId: string;
  readonly recorded: EngineIdentity;
  readonly current: EngineIdentity | undefined;
  /** A complete instruction that forgets the records, such as the explicit destroy command. */
  readonly forget: string;
}): { readonly message: string; readonly remediation: string } => {
  const endpoint = input.recorded.endpoint;
  const recorded = `${input.providerId} engine ${engineIdentityId(input.recorded)} at ${endpoint}`;
  if (isPodmanStorageIdentity(input.recorded) && !isPodmanStorageIdentity(input.current)) {
    return {
      message: `These resources are recorded for ${recorded}, but no current Podman storage marker could be verified.`,
      remediation: `Restore the connection to the original store at ${input.recorded.endpoint} and retry. Keep Lando's records until the store can be verified.`,
    };
  }
  if (isPodmanStorageIdentity(input.current) && !isPodmanStorageIdentity(input.recorded)) {
    return {
      message: `These resources have a legacy claim for ${recorded}, but the connected Podman store at ${input.current.endpoint} uses a storage marker. The legacy claim does not prove which store holds them.`,
      remediation: `${input.forget} Check the original store connection at ${endpoint}. Reconnecting alone cannot verify a legacy claim.`,
    };
  }
  const reconnect = `To remove these resources instead, reconnect to the engine with the recorded identity at ${input.recorded.endpoint} and retry.`;
  const sameAddress = input.current !== undefined && input.current.endpoint === input.recorded.endpoint;
  if (sameAddress && input.current !== undefined) {
    return {
      message: `These resources are recorded for ${recorded}, and ${engineIdentityId(input.current)} answers at that address now: the engine at ${input.recorded.endpoint} is not the one that created them. If that engine was reset or reinstalled, the data it held is gone and only Lando's records remain.`,
      remediation: `${input.forget} ${reconnect}`,
    };
  }
  const current =
    input.current === undefined
      ? "no engine identity could be read"
      : `this command is connected to ${input.providerId} engine ${engineIdentityId(input.current)} at ${input.current.endpoint}`;
  return {
    message: `These resources are recorded for ${recorded}, but ${current}.`,
    remediation: `${input.forget} ${reconnect}`,
  };
};

export const isPodmanCompat = (info: unknown): boolean => Schema.is(CompatiblePodman)(info);

export const dockerEngineIdentity = (info: unknown, endpoint: string) => {
  // Podman's compatibility ID is random per request; its identity comes from the store marker.
  if (isPodmanCompat(info)) return undefined;
  const result = Schema.decodeUnknownOption(Docker)(info);
  return Option.isNone(result) ? undefined : engineIdentityFor(["docker", result.value.ID], endpoint);
};
