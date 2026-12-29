import { realpath } from "node:fs/promises";
import { isPathWithin } from "@lando/paths";
import { EnvironmentValueResolutionError, SecretNotFoundError, isErrnoCode } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  SECRET_FILE_MAX_BYTES,
  type SecretFilePlan,
  type SecretFileSource,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { readHostFile } from "../project-approval/host-files.ts";
import { reviewedSecretFile } from "../project-approval/reviewed-secret-files.ts";
import { resolveScopedHostEnv } from "./host-execution-context.ts";

type HostSource = Exclude<SecretFileSource, { readonly kind: "value" }>;
type PlannedFrom = Pick<AppPlanBase, "root" | "metadata">;

const missing = (secret: string, message: string, remediation: string) =>
  new SecretNotFoundError({ secret, message, remediation });

const unusable = (secret: string, message: string, remediation: string) =>
  new EnvironmentValueResolutionError({ reference: secret, reason: "invalid-value", message, remediation });

export const secretFileTooLarge = (secret: string) =>
  new EnvironmentValueResolutionError({
    reference: secret,
    reason: "budget-exceeded",
    message: `Secret ${secret} is larger than ${SECRET_FILE_MAX_BYTES / 1024} KiB.`,
    remediation: "Deliver a smaller secret, or mount a large file that is not secret.",
  });

/** The reviewed file's bytes, or why it is not that file. */
const readReviewed = async (plan: PlannedFrom, path: string) => {
  const root = await realpath(plan.root);
  return readHostFile(path, {
    limit: SECRET_FILE_MAX_BYTES,
    admits: (location) => isPathWithin(root, location) || reviewedSecretFile(plan, location),
  });
};

const readSecretFile = Effect.fnUntraced(function* (
  plan: PlannedFrom,
  name: string,
  path: string,
): Effect.fn.Return<Uint8Array, SecretNotFoundError | EnvironmentValueResolutionError> {
  const read = yield* Effect.tryPromise({
    try: () => readReviewed(plan, path),
    catch: (cause) =>
      isErrnoCode(cause, "ENOENT")
        ? missing(
            name,
            `Secret ${name} reads ${path}, which does not exist.`,
            `Create ${path} on this machine, or change secrets.${name}.file.`,
          )
        : unusable(
            name,
            `Lando could not read ${path} for secret ${name}.`,
            `Check that ${path} is a file you can read.`,
          ),
  });
  switch (read.kind) {
    case "content":
      return read.content;
    case "not-a-file":
      return yield* unusable(
        name,
        `Secret ${name} reads ${path}, which is not a regular file.`,
        `Point secrets.${name}.file at a regular file.`,
      );
    case "refused":
      return yield* unusable(
        name,
        `Secret ${name} reads ${path}, which leads outside the project to a file no one approved.`,
        "Run the command again to review the file, or keep it inside the project.",
      );
  }
});

/** Content of a secret file that comes from the host rather than a secret store, read now. */
export const readHostSecret = Effect.fnUntraced(function* (
  plan: PlannedFrom,
  { name }: Pick<SecretFilePlan, "name">,
  source: HostSource,
): Effect.fn.Return<Uint8Array, SecretNotFoundError | EnvironmentValueResolutionError> {
  if (source.kind === "file") return yield* readSecretFile(plan, name, source.path);
  const value = ((yield* resolveScopedHostEnv()) ?? process.env)[source.variable];
  if (value === undefined)
    return yield* missing(
      name,
      `Secret ${name} reads the environment variable ${source.variable}, which is not set.`,
      `Set ${source.variable} in the shell that runs lando, or change secrets.${name}.environment.`,
    );
  return new TextEncoder().encode(value);
});
