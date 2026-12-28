import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { locateOpened } from "@lando/data-mover/host-file";
import { isPathWithin } from "@lando/paths";
import { EnvironmentValueResolutionError, SecretNotFoundError, isErrnoCode } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  SECRET_FILE_MAX_BYTES,
  type SecretFilePlan,
  type SecretFileSource,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { physicalBind } from "../project-approval/exposure-facts.ts";
import { reviewedSecretFile } from "../project-approval/reviewed-secret-files.ts";
import { resolveScopedHostEnv } from "./host-execution-context.ts";

type HostSource = Exclude<SecretFileSource, { readonly kind: "value" }>;
type PlannedFrom = Pick<AppPlanBase, "root" | "metadata">;

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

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

/** The reviewed file's bytes, or why it is not that file. Reads one byte past the limit to notice it. */
const readReviewed = async (plan: PlannedFrom, path: string) => {
  const root = await realpath(plan.root);
  const admitted = (location: string) => isPathWithin(root, location) || reviewedSecretFile(plan, location);
  const physical = await physicalBind(path);
  if (!admitted(physical)) return { kind: "unreviewed" } as const;
  const handle = await open(physical, OPEN_FLAGS);
  try {
    // A container that can write the project could swap a folder for a link between the check and the open.
    const { location, replaced } = await locateOpened({ handle, path: physical });
    if (replaced || !admitted(location)) return { kind: "unreviewed" } as const;
    if (!(await handle.stat()).isFile()) return { kind: "not-a-file" } as const;
    const bytes = new Uint8Array(SECRET_FILE_MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return { kind: "content", content: bytes.slice(0, length) } as const;
  } finally {
    await handle.close();
  }
};

const readHostFile = Effect.fnUntraced(function* (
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
    case "unreviewed":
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
  if (source.kind === "file") return yield* readHostFile(plan, name, source.path);
  const value = ((yield* resolveScopedHostEnv()) ?? process.env)[source.variable];
  if (value === undefined)
    return yield* missing(
      name,
      `Secret ${name} reads the environment variable ${source.variable}, which is not set.`,
      `Set ${source.variable} in the shell that runs lando, or change secrets.${name}.environment.`,
    );
  return new TextEncoder().encode(value);
});
