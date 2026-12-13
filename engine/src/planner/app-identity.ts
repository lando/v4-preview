import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { gitCommonDir } from "@lando/git/repository";
import { LandofileValidationError } from "@lando/sdk/errors";
import { AbsolutePath, type AppIdentity, appIdentityKey, validationIssue } from "@lando/sdk/schema";
import type { ProcessRunner } from "@lando/sdk/services";
import { type Context, Effect } from "effect";

const canonicalPath = (path: string): Effect.Effect<string, LandofileValidationError> =>
  Effect.tryPromise({
    try: () => realpath(resolve(path)),
    catch: () =>
      new LandofileValidationError({
        message: "Cannot establish canonical app ownership.",
        remediation: "Ensure the root exists and is accessible before planning the app.",
        file: path,
        issues: [validationIssue([], "Ensure the root exists and is accessible before planning the app.")],
      }),
  });

export const resolveAppIdentity = Effect.fn("AppPlanner.resolveIdentity")(function* (
  appRoot: string,
  processRunner?: Context.Service.Shape<typeof ProcessRunner>,
): Effect.fn.Return<AppIdentity, LandofileValidationError> {
  const canonicalAppRoot = yield* canonicalPath(appRoot);
  const commonDir =
    processRunner === undefined ? undefined : yield* gitCommonDir(processRunner, canonicalAppRoot);
  return {
    appRoot: AbsolutePath.make(canonicalAppRoot),
    ownerKey: appIdentityKey("owner", canonicalAppRoot),
    ...(commonDir === undefined ? {} : { repoGroupKey: appIdentityKey("repository", commonDir) }),
  };
});
