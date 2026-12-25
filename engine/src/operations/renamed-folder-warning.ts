import { basename, dirname } from "node:path";
import { type LandoCommandWarning, normalizeAppSlug, planAppIdentity } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect } from "effect";
import type { DesiredAppTarget } from "../landofile/app-resolution.ts";
import { appIsUnnamed } from "./app-id-collision.ts";
import { recordedDataName } from "./data-identity-reconcile.ts";
import { enumerateDataIdentities } from "./missing-root-records.ts";

/**
 * Renaming the folder of an app without a `name:` makes it a new app, which starts empty while the
 * old one's data waits under the old folder. A first start reports the folders beside this one that
 * are gone and whose app was also named after its folder.
 */
export const renamedFolderWarnings = Effect.fn("RenamedFolder.warnings")(function* (
  target: DesiredAppTarget,
) {
  const { plan } = target;
  const { appRoot } = planAppIdentity(plan);
  if (target.app.kind !== "user" || !appIsUnnamed(target)) return [];
  if ((yield* recordedDataName(plan)) !== undefined) return [];
  const { identities } = yield* enumerateDataIdentities();
  const files = yield* FileSystem;
  const missing = yield* Effect.filter(
    identities
      .filter(
        ({ root, appId }) =>
          dirname(root) === dirname(appRoot) &&
          root !== appRoot &&
          appId === normalizeAppSlug(basename(root), root),
      )
      .map(({ root }) => root),
    (root) =>
      files.exists(root).pipe(
        Effect.map((exists) => !exists),
        Effect.orElseSucceed(() => false),
      ),
  );
  if (missing.length === 0) return [];
  const missingRoots = missing.join(", ");
  return [
    {
      code: "LANDO_APP_FOLDER_RENAMED",
      message: `This app takes its folder's name, "${plan.name}", and starts with no data. An app in a folder that no longer exists may still have some: ${missingRoots}.`,
      remediation:
        "If you renamed that folder to this one, run `lando destroy`, then rename this folder back to keep using that data. Otherwise run `lando apps:gc` to see what the missing folders left behind.",
      context: { app: plan.id, missingRoots },
    } satisfies LandoCommandWarning,
  ];
});
