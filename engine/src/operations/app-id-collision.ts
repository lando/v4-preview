import { APP_ROOT_LABEL } from "@lando/container-runtime/labels";
import { landofileNameSource } from "@lando/landofile/app-name";
import { shellArg } from "@lando/paths/shell-quote";
import { mapFailureCause } from "@lando/sdk/command-result";
import { AppIdCollisionError, VolumeOperationError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type AppliedAppPlan,
  LANDO_DATA_ROOT_LABEL,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Cause, Effect } from "effect";
import type { DesiredAppTarget } from "../landofile/app-resolution.ts";
import { ForeignVolumeError } from "../lifecycle/volume-location.ts";
import {
  type CollisionNameAdvice,
  type EngineInventory,
  collisionNameAdvice,
} from "./app-id-collision-name.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { recordedDataName } from "./data-identity-reconcile.ts";

/** What a container's or volume's labels say about the app that already uses the id. */
interface CollisionEvidence
  extends Pick<AppIdCollisionError, "appId" | "resource" | "ownerRoot" | "ownerDataRoot"> {
  /** The refused volume's native name. */
  readonly volume?: string;
}

interface CollisionFacts extends CollisionEvidence {
  readonly appRoot: string;
  readonly unnamed: boolean;
  /** Where the other app's folder path leads now: itself, another folder, or nowhere. */
  readonly ownerFolderNow: string | undefined;
  readonly ownerDataRootExists: boolean;
  /** This folder's volumes keep the taken name whatever the app is called. */
  readonly pinned: boolean;
  /** Absent when this app's current name is not the taken one. */
  readonly rename: CollisionNameAdvice | undefined;
}

/** The app is named after its folder, because no Landofile layer sets a name. */
export const appIsUnnamed = (target: DesiredAppTarget): boolean =>
  target.landofile !== undefined && landofileNameSource(target.landofile).kind === "folder";

const pathExists = (path: string, whenUnknown: boolean) =>
  Effect.flatMap(FileSystem, (files) => files.exists(path)).pipe(
    Effect.catch(() => Effect.succeed(whenUnknown)),
  );

/**
 * Where the recorded folder of an app leads now. A recorded path is a real path, so any other result
 * means the folder moved and left a link behind, or changed only its case on a disk that ignores case.
 */
export const folderNow = Effect.fnUntraced(function* (root: string) {
  // A path that cannot be read may still hold the app.
  if (!(yield* pathExists(root, true))) return undefined;
  return yield* canonicalMissingAppRoot(root).pipe(Effect.catch(() => Effect.succeed(root)));
});

const collisionMessage = (facts: CollisionFacts): string => {
  const { appId, appRoot, ownerRoot, ownerDataRoot, resource } = facts;
  if (ownerRoot === appRoot && ownerDataRoot !== undefined)
    return `This folder's app "${appId}" already has ${resource}s from another Lando installation, with data root ${ownerDataRoot}.`;
  return [
    resource === "container"
      ? `The app name "${appId}" is already used by the app in ${ownerRoot}.`
      : `The app in ${ownerRoot} already keeps its data under the name "${appId}", which this app would use too.`,
    ...(ownerDataRoot === undefined
      ? []
      : [`That app belongs to another Lando installation, with data root ${ownerDataRoot}.`]),
    ...(facts.unnamed && facts.rename !== undefined
      ? ["This app has no `name:`, so it uses its folder's name."]
      : []),
  ].join(" ");
};

type CollisionAdvice = Pick<AppIdCollisionError, "recovery" | "remediation" | "suggested">;

const collisionAdvice = (facts: CollisionFacts): CollisionAdvice => {
  const { appId, appRoot, ownerRoot, ownerDataRoot, ownerFolderNow, pinned, rename } = facts;
  const sameFolder = ownerRoot === appRoot;
  const dataRoot = facts.ownerDataRootExists ? ownerDataRoot : undefined;
  const otherInstallation =
    dataRoot === undefined ? "" : ` with LANDO_USER_DATA_ROOT=${shellArg(dataRoot)} set`;
  const retry = "Then run `lando start` again.";

  // Both installations read this folder's Landofile, so a new name would reach the other one too.
  if (sameFolder && dataRoot !== undefined)
    return {
      recovery: {
        kind: "other-installation",
        requiresChoice: true,
        cleanup: { kind: "destroy-app", root: ownerRoot, dataRoot, dataLoss: true },
      },
      remediation: `To use that installation, run \`lando start\`${otherInstallation}.\nTo run this folder's app here instead, first run \`lando destroy\`${otherInstallation}, which deletes its data. ${retry}`,
    };
  const canReachOwner = ownerDataRoot === undefined || dataRoot !== undefined;
  if (!sameFolder && ownerFolderNow !== ownerRoot && canReachOwner) {
    const alternative = pinned ? undefined : rename;
    const destroy = `run \`lando destroy --root ${shellArg(ownerRoot)} --volumes\`${otherInstallation}`;
    return {
      recovery: {
        kind: "restore-folder",
        requiresChoice: true,
        ...(ownerFolderNow === undefined ? {} : { resolvesTo: ownerFolderNow }),
        ...(alternative === undefined ? {} : { renameIfDifferentApp: alternative.edit }),
        cleanup: {
          kind: "destroy-missing-app",
          root: ownerRoot,
          ...(dataRoot === undefined ? {} : { dataRoot }),
          dataLoss: true,
        },
      },
      remediation: [
        ownerFolderNow === undefined
          ? "That folder no longer exists. If you moved or renamed this app's folder, or its drive is not mounted, put it back to keep its data."
          : `That path now leads to ${ownerFolderNow}. If you moved or renamed this app's folder, put it back, in place of any link you left there, to keep its data.`,
        ...(alternative === undefined
          ? []
          : [`If this is a different app, give it its own name: ${alternative.steps}`]),
        `To delete what the app in that folder left behind, including its data, ${ownerFolderNow === undefined ? "" : "remove that link and "}${destroy}. ${retry}`,
      ].join("\n"),
    };
  }
  if (pinned || rename === undefined) {
    const cannotRename = `Renaming this app can't help, because this folder's data keeps the name "${appId}".`;
    if (sameFolder && facts.volume !== undefined)
      return {
        recovery: {
          kind: "pinned-data",
          requiresChoice: true,
          cleanup: { kind: "remove-volume", volume: facts.volume, dataLoss: true },
        },
        remediation: `${cannotRename} That data root no longer exists. Remove the volume ${facts.volume} with your container engine, which deletes its data. ${retry}`,
      };
    return {
      recovery: {
        kind: "pinned-data",
        requiresChoice: true,
        cleanup: {
          kind: "destroy-volumes",
          root: appRoot,
          dataLoss: true,
          ...(rename === undefined ? {} : { thenRename: rename.edit }),
        },
      },
      remediation: `${cannotRename} Run \`lando destroy --volumes\` in this folder, which deletes this app's data and forgets that name. ${rename === undefined ? retry : `Then give this app its own name: ${rename.steps}`}`,
    };
  }
  const giveName = `Give this app its own name: ${rename.steps}`;
  return {
    suggested: rename.name,
    recovery: {
      kind: "rename",
      rename: rename.edit,
      ...(dataRoot === undefined ? {} : { manageOwnerWithDataRoot: dataRoot }),
    },
    remediation:
      dataRoot === undefined
        ? giveName
        : `${giveName}\nTo manage the other app, run Lando in its folder${otherInstallation}.`,
  };
};

/** A record that cannot be read must not replace the refusal it only helps to explain. */
const keepsRecordedName = (plan: AppPlanBase) =>
  recordedDataName(plan).pipe(
    Effect.map((name) => name !== undefined),
    Effect.catch(() => Effect.succeed(false)),
  );

const explainCollision = Effect.fnUntraced(function* (
  target: DesiredAppTarget,
  provider: EngineInventory,
  evidence: CollisionEvidence,
) {
  const { plan } = target;
  const { appRoot } = planAppIdentity(plan);
  const { volume, ...ownership } = evidence;
  const rename = yield* collisionNameAdvice(target, provider, evidence.appId);
  const facts: CollisionFacts = {
    ...evidence,
    appRoot,
    unnamed: appIsUnnamed(target),
    ownerFolderNow: yield* folderNow(evidence.ownerRoot),
    // An unreadable data root is not worth naming.
    ownerDataRootExists:
      evidence.ownerDataRoot !== undefined && (yield* pathExists(evidence.ownerDataRoot, false)),
    pinned: volume !== undefined && (rename === undefined || (yield* keepsRecordedName(plan))),
    rename,
  };
  return new AppIdCollisionError({
    message: collisionMessage(facts),
    ...ownership,
    appRoot,
    ...collisionAdvice(facts),
  });
});

/**
 * Refuses when another app already holds this app's id on this engine: in the record of what was
 * applied under it, even if its containers are gone, or in the labels of a container this data root
 * did not create. Only labels that name another folder or data root count, because a container
 * without them may be this app's own from an older version.
 */
export const refuseTakenAppId = Effect.fn("AppIdCollision.refuseTakenAppId")(function* (
  target: DesiredAppTarget,
  provider: EngineInventory,
  recorded: AppliedAppPlan | undefined,
) {
  if (target.app.kind !== "user") return;
  const { plan } = target;
  const { appRoot } = planAppIdentity(plan);
  const recordedRoot = recorded && planAppIdentity(recorded).appRoot;
  if (recordedRoot && recordedRoot !== appRoot)
    return yield* yield* explainCollision(target, provider, {
      appId: plan.id,
      resource: "container",
      ownerRoot: recordedRoot,
    });
  const dataRoot = plan.identity?.dataRoot;
  for (const row of yield* provider.list({ app: plan.id, includeUnplanned: true })) {
    const ownerRoot = row.labels?.[APP_ROOT_LABEL];
    if (row.containerId === undefined || row.publications.status === "missing" || !ownerRoot) continue;
    const label = row.labels?.[LANDO_DATA_ROOT_LABEL];
    const ownerDataRoot = dataRoot !== undefined && label !== dataRoot ? label : undefined;
    if (ownerRoot === appRoot && ownerDataRoot === undefined) continue;
    return yield* yield* explainCollision(target, provider, {
      appId: plan.id,
      resource: "container",
      ownerRoot,
      ...(ownerDataRoot === undefined ? {} : { ownerDataRoot }),
    });
  }
});

/**
 * Explains a refused volume of this app. One created under this app's data name means two apps use
 * one name; any other was reached through an explicit `store:`, so a new app name cannot help.
 */
export const withIdCollisionAdvice =
  (target: DesiredAppTarget, provider: EngineInventory) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCause(
        Effect.fnUntraced(function* (cause: Cause.Cause<E>) {
          const { appRoot } = planAppIdentity(target.plan);
          const refused =
            target.app.kind !== "user"
              ? undefined
              : cause.reasons
                  .filter(Cause.isFailReason)
                  .map(({ error }) => error)
                  .find(
                    (error): error is E & ForeignVolumeError =>
                      error instanceof ForeignVolumeError && error.owner.refusedRoot === appRoot,
                  );
          if (refused === undefined) return yield* Effect.failCause(cause);
          const { owner } = refused;
          const explained =
            owner.dataId === String(planDataId(target.plan))
              ? yield* explainCollision(target, provider, {
                  appId: owner.dataId,
                  resource: "volume",
                  volume: owner.nativeName,
                  ownerRoot: owner.root,
                  ...(owner.dataRoot === undefined ? {} : { ownerDataRoot: owner.dataRoot }),
                })
              : new VolumeOperationError({
                  providerId: refused.providerId,
                  operation: refused.operation,
                  ...(refused.store === undefined ? {} : { store: refused.store }),
                  message: refused.message,
                  remediation:
                    "Give that volume a different `store:` in this app's Landofile, then run `lando start` again.",
                });
          return yield* Effect.failCause(
            mapFailureCause(cause, (error) => (error === refused ? explained : error)),
          );
        }),
      ),
    );
