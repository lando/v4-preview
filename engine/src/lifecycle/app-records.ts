import { chmod, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths, privateMountsOwnerDir, privateMountsProviderDir } from "@lando/paths";
import { orDieWithRole } from "@lando/sdk/command-result";
import { errnoCode } from "@lando/sdk/errno";
import { commandWarningEvent } from "@lando/sdk/events";
import type { OwnedResourcesCleanupResult, ProviderId } from "@lando/sdk/schema";
import { EventService, PathsService } from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import { forgetCredentialConvergenceFailures } from "./credential-convergence-failures.ts";
import { removeServiceCertificates } from "./service-certificate-paths.ts";

export type AppRecordRetirementScope =
  /** `copiesOf` names the only provider the teardown visited; another provider's copies stay. */
  | { readonly kind: "app"; readonly copiesOf?: ProviderId }
  | { readonly kind: "provider"; readonly providerId: ProviderId };

const resolveUserDataRoot = Effect.fnUntraced(function* () {
  const paths = yield* Effect.serviceOption(PathsService);
  return Option.isSome(paths) ? paths.value.roots.userDataRoot : makeLandoPaths().roots.userDataRoot;
});

const clearReadOnlyTree = async (dir: string): Promise<void> => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await chmod(full, 0o700).catch(() => undefined);
      await clearReadOnlyTree(full);
    } else {
      await chmod(full, 0o600).catch(() => undefined);
    }
  }
};

const removeDirectory = async (dir: string): Promise<void> => {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (cause) {
    if (process.platform !== "win32" || (errnoCode(cause) !== "EPERM" && errnoCode(cause) !== "EACCES"))
      throw cause;
    await clearReadOnlyTree(dir);
    await rm(dir, { recursive: true, force: true });
  }
};

const removePrivateMounts = Effect.fn("PrivateMounts.remove")(function* (
  ownerKey: string,
  providerId?: ProviderId,
) {
  const userDataRoot = yield* resolveUserDataRoot();
  const dir =
    providerId === undefined
      ? privateMountsOwnerDir(userDataRoot, ownerKey)
      : privateMountsProviderDir(userDataRoot, ownerKey, providerId);
  const removed = yield* Effect.tryPromise(() => removeDirectory(dir)).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (removed) return;
  const events = yield* EventService;
  yield* events
    .publish(
      commandWarningEvent(
        {
          code: "LANDO_PRIVATE_MOUNTS_NOT_REMOVED",
          message: `Unable to remove private file-mount copies at ${dir}.`,
          remediation: "Remove that directory manually.",
          context: { path: dir },
        },
        DateTime.nowUnsafe(),
      ),
    )
    .pipe(orDieWithRole("cleanup"));
});

/** A container left in place still binds the app's certificates and private copies. */
export const leavesContainers = (skipped: OwnedResourcesCleanupResult["skipped"]): boolean =>
  skipped?.some(({ kind }) => kind === "container") === true;

/**
 * Retire every host-side record keyed by an app owner after teardown succeeded.
 * A provider-scoped teardown removes only that provider's private mount copies, keeping
 * certificates and convergence failures that another provider's realization may still use.
 */
export const retireAppRecords = Effect.fn("AppRecords.retire")(function* (
  ownerKey: string,
  scope: AppRecordRetirementScope,
) {
  switch (scope.kind) {
    case "app":
      yield* removeServiceCertificates(ownerKey);
      yield* forgetCredentialConvergenceFailures(ownerKey);
      yield* removePrivateMounts(ownerKey, scope.copiesOf);
      return;
    case "provider":
      yield* removePrivateMounts(ownerKey, scope.providerId);
      return;
    default:
      return scope satisfies never;
  }
});
