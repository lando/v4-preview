import { randomUUID } from "node:crypto";
import { type SecretFileRedaction, secretFileRedaction } from "@lando/redaction/delivered-secrets";
import { ProviderInternalError } from "@lando/sdk/errors";
import type { ServicePlan } from "@lando/sdk/schema";
import type { ResolvedBuildSecret } from "@lando/sdk/services";
import { Effect, Redacted } from "effect";
import type { BuildContextEntry } from "./build-context.ts";
import type { ContainerBuildOptions } from "./image-build-http.ts";
import { SECRET_FILES_DIRECTORY } from "./secret-file-targets.ts";

/** One request's secret files and the `secrets` query value that names them. */
export interface BuildSecretUpload {
  readonly entries: ReadonlyArray<BuildContextEntry>;
  readonly sources: ReadonlyArray<string>;
}

interface PreparedBuildSecrets {
  /** What to mask in this build's errors. */
  readonly redaction: SecretFileRedaction;
  /** Fresh names for one request, or `undefined` when the service has no build secrets. */
  readonly upload: () => BuildSecretUpload | undefined;
}

const refused = (providerId: string, message: string, remediation: string) =>
  new ProviderInternalError({ providerId, operation: "buildArtifact", message, remediation });

/**
 * Podman moves each named file out of the context before the first instruction runs, so `COPY .` cannot
 * pick it up. The names are random so a project file can neither collide with one nor name it.
 */
const uploadSecrets = (secrets: ReadonlyArray<ResolvedBuildSecret>): BuildSecretUpload => {
  const named = secrets.map((secret) => ({ secret, name: `.lando-secret-${randomUUID()}` }));
  return {
    entries: named.map(({ secret, name }) => ({
      kind: "file",
      name,
      mode: 0o600,
      content: Redacted.value(secret.content),
    })),
    sources: named.map(({ secret, name }) => `id=${secret.id},src=${name}`),
  };
};

export const prepareBuildSecrets = Effect.fnUntraced(function* (
  service: ServicePlan,
  secrets: ReadonlyArray<ResolvedBuildSecret>,
  options: Pick<ContainerBuildOptions, "providerId" | "buildSecrets">,
): Effect.fn.Return<PreparedBuildSecrets, ProviderInternalError> {
  if (secrets.length > 0 && options.buildSecrets !== true)
    return yield* refused(
      options.providerId,
      `${options.providerId} cannot give secrets to an image build.`,
      "Use a provider that supports build secrets, or read the secret in build.app.",
    );
  const planned = service.buildSecrets ?? [];
  const values: SecretFileRedaction[] = [];
  for (const { id, source } of planned) {
    const secret = secrets.find((candidate) => candidate.id === id);
    if (secret === undefined)
      return yield* refused(
        options.providerId,
        `Build secret ${id} of service ${service.name} was not resolved.`,
        "Re-run the command; if it persists, report the internal provider error.",
      );
    values.push(secretFileRedaction(source, Redacted.value(secret.content)));
  }
  return {
    redaction: {
      substring: values.flatMap(({ substring }) => substring),
      wholeToken: values.flatMap(({ wholeToken }) => wholeToken),
    },
    upload: () => (secrets.length === 0 ? undefined : uploadSecrets(secrets)),
  };
});

/** Every option is spelled out: Buildah's own defaults make the file readable by root alone. */
export const secretMounts = (secrets: ReadonlyArray<ResolvedBuildSecret>): ReadonlyArray<string> =>
  secrets.map(
    ({ id, uid, gid, mode }) =>
      `--mount=type=secret,id=${id},target=${SECRET_FILES_DIRECTORY}/${id},mode=${mode.toString(8).padStart(4, "0")},uid=${uid},gid=${gid},required=true`,
  );
