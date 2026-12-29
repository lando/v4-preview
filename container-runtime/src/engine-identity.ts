import { engineIdentityFor } from "@lando/sdk/engine-placement";
import type { EngineIdentity } from "@lando/sdk/schema";
import { Option, Schema } from "effect";

const Libpod = Schema.Struct({
  host: Schema.Struct({ hostname: Schema.NonEmptyString }),
  store: Schema.Struct({ graphRoot: Schema.NonEmptyString }),
});
const CompatiblePodman = Schema.Struct({ BuildahVersion: Schema.Unknown });
const CompatibleStorage = Schema.Struct({
  Name: Schema.NonEmptyString,
  DockerRootDir: Schema.NonEmptyString,
});
const Docker = Schema.Struct({ ID: Schema.NonEmptyString });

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
  const recorded = `${input.providerId} engine ${engineIdentityId(input.recorded)} at ${input.recorded.endpoint}`;
  const sameAddress = input.current !== undefined && input.current.endpoint === input.recorded.endpoint;
  if (sameAddress && input.current !== undefined) {
    return {
      message: `These resources are recorded for ${recorded}, and ${engineIdentityId(input.current)} answers at that address now: the engine at ${input.recorded.endpoint} is not the one that created them. If that engine was reset or reinstalled, the data it held is gone and only Lando's records remain.`,
      remediation: `${input.forget} To use the original engine instead, restore the connection that reaches it and retry.`,
    };
  }
  const current =
    input.current === undefined
      ? "no engine identity could be read"
      : `this command is connected to ${input.providerId} engine ${engineIdentityId(input.current)} at ${input.current.endpoint}`;
  return {
    message: `These resources are recorded for ${recorded}, but ${current}.`,
    remediation: `${input.forget} To remove them on the engine that holds them, restore the connection to ${input.recorded.endpoint} and retry.`,
  };
};

// Podman's compatibility ID is random per request. Both API dialects describe
// the same backing store by the host's name and graph root, not its run dir.
export const podmanEngineIdentity = (info: unknown, endpoint: string) => {
  const result = Schema.decodeUnknownOption(Libpod)(info);
  return Option.isNone(result)
    ? undefined
    : engineIdentityFor(["podman", result.value.host.hostname, result.value.store.graphRoot], endpoint);
};

export const dockerEngineIdentity = (info: unknown, endpoint: string) => {
  if (Schema.is(CompatiblePodman)(info)) {
    const result = Schema.decodeUnknownOption(CompatibleStorage)(info);
    return Option.isNone(result)
      ? undefined
      : engineIdentityFor(["podman", result.value.Name, result.value.DockerRootDir], endpoint);
  }
  const result = Schema.decodeUnknownOption(Docker)(info);
  return Option.isNone(result) ? undefined : engineIdentityFor(["docker", result.value.ID], endpoint);
};
