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
import { recordedDataName } from "./data-identity-reconcile.ts";

/** What a container's or volume's labels say about the app that already uses the id. */
interface CollisionEvidence {
  readonly appId: string;
  readonly resource: "container" | "volume";
  readonly nativeName: string;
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
  /** This app's id comes from its folder, not from an authored `name:`. */
  readonly unnamed: boolean;
  readonly ownerFolderExists: boolean;
  readonly ownerDataRootExists: boolean;
  /** This folder's volumes keep the taken name whatever the app is called. */
  readonly dataNamePinned: boolean;
  /** Absent when this app's current name is not the taken one. */
  readonly rename?: { readonly name: string; readonly edit: NameEdit };
}

const appIsUnnamed = (target: DesiredAppTarget): boolean =>
  target.landofile !== undefined && landofileNameSource(target.landofile).kind === "folder";

type EngineInventory = Pick<RuntimeProviderShape, "list" | "listVolumes">;

/** The app ids that apps in other folders hold on this engine, as far as it answers. */
const idsInUse = Effect.fnUntraced(function* (provider: EngineInventory, appRoot: string) {
  const containers = yield* provider
    .list({ includeUnplanned: true })
    .pipe(Effect.catch(() => Effect.succeed([])));
  const volumes = yield* provider.listVolumes({}).pipe(Effect.catch(() => Effect.succeed([])));
  return [
    ...containers.map(({ app, labels }) => ({ id: String(app), root: labels?.[APP_ROOT_LABEL] })),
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

const nameEdit = Effect.fnUntraced(function* (target: DesiredAppTarget, name: string) {
  const { source } = target;
  const verb = appIsUnnamed(target) ? "add" : "change";
  const yaml = `name: ${yamlScalarText(name)}`;
  const typescript = `name: ${JSON.stringify(name)},`;
  if (source !== undefined) {
    const file = source.kind === "file" ? source.name : "the Landofile you passed";
    return { verb, file, line: file.endsWith(".ts") ? typescript : yaml } satisfies NameEdit;
  }
  const provenance = provenanceOf(target.landofile);
  const origin =
    provenance === undefined || verb === "add"
      ? undefined
      : valueOriginAt(provenance.origins, ["name"]).source;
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

const collisionRemediation = (facts: CollisionFacts): string => {
  const { appId, nativeName, ownerRoot, ownerDataRoot, rename } = facts;
  const sameFolder = ownerRoot === facts.appRoot;
  const otherInstallation =
    ownerDataRoot === undefined || !facts.ownerDataRootExists
      ? undefined
      : `with LANDO_USER_DATA_ROOT=${shellArg(ownerDataRoot)} set`;
  const reachable = ownerDataRoot === undefined || otherInstallation !== undefined;
  const cannotRename = `Renaming this app can't help, because this folder's data keeps the name "${appId}".`;
  const renameSteps =
    rename === undefined
      ? "Then run `lando start` again."
      : `${rename.edit.verb === "add" ? `add this line to ${rename.edit.file}` : `change \`name:\` in ${rename.edit.file} to this line`}, then run \`lando start\` again.\n${rename.edit.line}`;

  if (!sameFolder && !facts.ownerFolderExists && reachable)
    return `That folder no longer exists. If you moved this app out of it, move it back to keep its data. Otherwise run \`lando destroy --root ${shellArg(ownerRoot)} --volumes\`${otherInstallation === undefined ? "" : ` ${otherInstallation}`}, which deletes what that app left behind, including its data. Then run \`lando start\` again.`;
  if (facts.dataNamePinned && sameFolder)
    return otherInstallation === undefined
      ? `${cannotRename} That data root no longer exists. Remove the volume ${nativeName} with your container engine, which deletes its data. Then run \`lando start\` again.`
      : `${cannotRename} To use that installation instead, run \`lando start\` ${otherInstallation}.`;
  if (facts.dataNamePinned)
    return `${cannotRename} Run \`lando destroy --volumes\` in this folder, which deletes this app's data and forgets that name. ${rename === undefined ? renameSteps : `Then give this app its own name: ${renameSteps}`}`;
  const giveName = `Give this app its own name: ${renameSteps}`;
  if (otherInstallation === undefined) return giveName;
  return `${giveName}\n${sameFolder ? "To use that installation instead, run `lando start`" : "To manage the other app, run Lando in its folder"} ${otherInstallation}.`;
};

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
    // An unreadable folder may still hold the app, and an unreadable data root is not worth naming.
    ownerFolderExists: yield* pathExists(evidence.ownerRoot, true),
    ownerDataRootExists:
      evidence.ownerDataRoot !== undefined && (yield* pathExists(evidence.ownerDataRoot, false)),
    dataNamePinned: evidence.resource === "volume" && (yield* recordedDataName(plan)) !== undefined,
    ...(name === undefined ? {} : { rename: { name, edit: yield* nameEdit(target, name) } }),
  };
  return new AppIdCollisionError({
    message: collisionMessage(facts),
    appId: evidence.appId,
    appRoot: facts.appRoot,
    ownerRoot: evidence.ownerRoot,
    ...(evidence.ownerDataRoot === undefined ? {} : { ownerDataRoot: evidence.ownerDataRoot }),
    resource: evidence.resource,
    ...(name === undefined || (facts.dataNamePinned && evidence.ownerRoot === facts.appRoot)
      ? {}
      : { suggested: name }),
    remediation: collisionRemediation(facts),
  });
});

/**
 * Refuses when another app's containers already use this app's id. Only labels that name another
 * folder or data root count: a container without them may be this app's own from an older version,
 * and a planned service without a container does not hold the name.
 */
export const refuseForeignContainers = Effect.fn("AppIdCollision.refuseForeignContainers")(function* (
  target: DesiredAppTarget,
  provider: EngineInventory,
) {
  if (target.app.kind !== "user") return;
  const { plan } = target;
  const { appRoot } = planAppIdentity(plan);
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
      nativeName: row.nativeName ?? row.containerId,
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
                  nativeName: owner.nativeName,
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
