import { basename, dirname, join } from "node:path";
import { APP_LABEL, APP_ROOT_LABEL, VOLUME_OWNER_LABEL } from "@lando/container-runtime/labels";
import { landofileNameSource } from "@lando/landofile/app-name";
import { reservedAppNameError } from "@lando/landofile/app-resolution";
import { provenanceOf } from "@lando/landofile/provenance";
import { shellArg } from "@lando/paths/shell-quote";
import { mapFailureCause } from "@lando/sdk/command-result";
import { AppIdCollisionError, VolumeOperationError } from "@lando/sdk/errors";
import { valueOriginAt } from "@lando/sdk/landofile";
import {
  APP_SLUG_MAX_LENGTH,
  type AppPlanBase,
  type AppliedAppPlan,
  LANDO_DATA_ROOT_LABEL,
  normalizeAppSlug,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { FileSystem, type RuntimeProviderShape } from "@lando/sdk/services";
import { yamlScalarText } from "@lando/sdk/yaml";
import { Cause, Effect } from "effect";
import type { DesiredAppTarget } from "../landofile/app-resolution.ts";
import { ForeignVolumeError } from "../lifecycle/volume-location.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { recordedDataName } from "./data-identity-reconcile.ts";

/** What a container's or volume's labels say about the app that already uses the id. */
interface CollisionEvidence {
  readonly appId: string;
  readonly resource: "container" | "volume";
  /** The refused volume's native name. */
  readonly volume?: string;
  readonly ownerRoot: string;
  /** Set only when it differs from this app's data root. */
  readonly ownerDataRoot?: string;
}

/** Where a new `name:` goes so that it wins over every other layer. */
interface NameEdit {
  readonly verb: "add" | "change";
  readonly file: string;
  readonly line: string;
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
  readonly rename?: { readonly name: string; readonly edit: NameEdit };
}

/** The app is named after its folder, because no Landofile layer sets a name. */
export const appIsUnnamed = (target: DesiredAppTarget): boolean =>
  target.landofile !== undefined && landofileNameSource(target.landofile).kind === "folder";

type EngineInventory = Pick<RuntimeProviderShape, "list" | "listVolumes">;

/** The app ids that apps in other folders hold, in the engine or in Lando's records, as far as both answer. */
const idsInUse = Effect.fnUntraced(function* (provider: EngineInventory, appRoot: string) {
  const containers = yield* provider
    .list({ includeUnplanned: true })
    .pipe(Effect.catch(() => Effect.succeed([])));
  const volumes = yield* provider.listVolumes({}).pipe(Effect.catch(() => Effect.succeed([])));
  return [
    // A recorded service without a container has no labels, only its recorded folder.
    ...containers.map(({ app, appRoot: recorded, labels }) => ({
      id: String(app),
      root: labels?.[APP_ROOT_LABEL] ?? recorded,
    })),
    ...volumes.map(({ labels }) => ({ id: labels?.[APP_LABEL], root: labels?.[VOLUME_OWNER_LABEL] })),
  ].flatMap(({ id, root }) => (id === undefined || root === appRoot ? [] : [id]));
});

/** A name for the app at `plan`'s root that is a valid app id and is not one of the taken ones. */
const suggestedAppName = (taken: ReadonlySet<string>, plan: AppPlanBase): string => {
  const { appRoot, ownerKey } = planAppIdentity(plan);
  const folder = basename(appRoot);
  const own = normalizeAppSlug(folder, appRoot);
  const name = taken.has(own) ? normalizeAppSlug(`${basename(dirname(appRoot))}-${folder}`, appRoot) : own;
  // A cut name can end one character short, because a slug never ends in a hyphen.
  const cut = name.length >= APP_SLUG_MAX_LENGTH - 1;
  if (!taken.has(name) && !cut && reservedAppNameError(name) === undefined) return name;
  const suffix = `-${ownerKey.slice(0, 8)}`;
  return `${name.slice(0, APP_SLUG_MAX_LENGTH - suffix.length).replace(/-+$/u, "")}${suffix}`;
};

const nameEditStep = ({ verb, file }: NameEdit): string => {
  if (verb === "change") return `change \`name:\` in ${file} to this line`;
  return file.endsWith(".ts")
    ? `add this line to the object that ${file} exports`
    : `add this line to ${file}`;
};

const nameEdit = Effect.fnUntraced(function* (target: DesiredAppTarget, name: string) {
  const { source } = target;
  const yaml = `name: ${yamlScalarText(name)}`;
  const typescript = `name: ${JSON.stringify(name)},`;
  // A `!reset` leaves the app unnamed but keeps its `name:` key, and a second key would not load.
  const named = target.landofile && landofileNameSource(target.landofile);
  const verb = named?.kind === "folder" && named.reset !== true ? "add" : "change";
  if (source !== undefined) {
    const file = source.kind === "file" ? source.name : "the Landofile you passed";
    return { verb, file, line: file.endsWith(".ts") ? typescript : yaml } satisfies NameEdit;
  }
  const provenance = provenanceOf(target.landofile);
  const origin = provenance === undefined ? undefined : valueOriginAt(provenance.origins, ["name"]).source;
  if (origin !== undefined && (origin.layer === "local" || origin.layer === "user")) {
    const file = basename(origin.file);
    return { verb, file, line: file.endsWith(".ts") ? typescript : yaml } satisfies NameEdit;
  }
  // The YAML and TypeScript forms of one layer cannot exist together.
  const local = yield* pathExists(join(target.root, ".lando.local.ts"), false);
  return (
    local
      ? { verb: "add", file: ".lando.local.ts", line: typescript }
      : { verb: "add", file: ".lando.local.yml", line: yaml }
  ) satisfies NameEdit;
});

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

interface CollisionAdvice {
  readonly remediation: string;
  /** Set only when a new name alone fixes the collision, so a caller can apply it. */
  readonly suggested?: string;
}

const collisionAdvice = (facts: CollisionFacts): CollisionAdvice => {
  const { appId, ownerRoot, ownerDataRoot, pinned, rename } = facts;
  const sameFolder = ownerRoot === facts.appRoot;
  const otherInstallation =
    ownerDataRoot === undefined || !facts.ownerDataRootExists
      ? undefined
      : `with LANDO_USER_DATA_ROOT=${shellArg(ownerDataRoot)} set`;
  const retry = "Then run `lando start` again.";
  const renameSteps =
    rename === undefined
      ? undefined
      : `${nameEditStep(rename.edit)}, then run \`lando start\` again.\n${rename.edit.line}`;

  // Both installations read this folder's Landofile, so a new name would reach the other one too.
  if (sameFolder && otherInstallation !== undefined)
    return {
      remediation: `To use that installation, run \`lando start\` ${otherInstallation}.\nTo run this folder's app here instead, first run \`lando destroy\` ${otherInstallation}, which deletes its data. ${retry}`,
    };
  if (
    !sameFolder &&
    facts.ownerFolderNow !== ownerRoot &&
    (ownerDataRoot === undefined || otherInstallation !== undefined)
  ) {
    const now = facts.ownerFolderNow;
    const destroy = `run \`lando destroy --root ${shellArg(ownerRoot)} --volumes\`${otherInstallation === undefined ? "" : ` ${otherInstallation}`}`;
    return {
      remediation: [
        now === undefined
          ? "That folder no longer exists. If you moved or renamed this app's folder, or its drive is not mounted, put it back to keep its data."
          : `That path now leads to ${now}. If you moved or renamed this app's folder, put it back, in place of any link you left there, to keep its data.`,
        ...(renameSteps === undefined || pinned
          ? []
          : [`If this is a different app, give it its own name: ${renameSteps}`]),
        `To delete what the app in that folder left behind, including its data, ${now === undefined ? "" : "remove that link and "}${destroy}. ${retry}`,
      ].join("\n"),
    };
  }
  if (pinned || rename === undefined) {
    const cannotRename = `Renaming this app can't help, because this folder's data keeps the name "${appId}".`;
    return {
      remediation: sameFolder
        ? `${cannotRename} That data root no longer exists. Remove the volume ${facts.volume} with your container engine, which deletes its data. ${retry}`
        : `${cannotRename} Run \`lando destroy --volumes\` in this folder, which deletes this app's data and forgets that name. ${renameSteps === undefined ? retry : `Then give this app its own name: ${renameSteps}`}`,
    };
  }
  const giveName = `Give this app its own name: ${renameSteps}`;
  return {
    suggested: rename.name,
    remediation:
      otherInstallation === undefined
        ? giveName
        : `${giveName}\nTo manage the other app, run Lando in its folder ${otherInstallation}.`,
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
  const name =
    String(plan.id) === evidence.appId
      ? suggestedAppName(new Set([evidence.appId, ...(yield* idsInUse(provider, appRoot))]), plan)
      : undefined;
  const facts: CollisionFacts = {
    ...evidence,
    appRoot,
    unnamed: appIsUnnamed(target),
    ownerFolderNow: yield* folderNow(evidence.ownerRoot),
    // An unreadable data root is not worth naming.
    ownerDataRootExists:
      evidence.ownerDataRoot !== undefined && (yield* pathExists(evidence.ownerDataRoot, false)),
    pinned: evidence.volume !== undefined && (name === undefined || (yield* keepsRecordedName(plan))),
    ...(name === undefined ? {} : { rename: { name, edit: yield* nameEdit(target, name) } }),
  };
  return new AppIdCollisionError({
    message: collisionMessage(facts),
    appId: evidence.appId,
    appRoot: facts.appRoot,
    ownerRoot: evidence.ownerRoot,
    ...(evidence.ownerDataRoot === undefined ? {} : { ownerDataRoot: evidence.ownerDataRoot }),
    resource: evidence.resource,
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
