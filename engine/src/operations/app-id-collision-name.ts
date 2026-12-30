import { basename, dirname } from "node:path";
import { APP_LABEL, APP_ROOT_LABEL, VOLUME_OWNER_LABEL } from "@lando/container-runtime/labels";
import { reservedAppNameError } from "@lando/landofile/app-resolution";
import { provenanceOf } from "@lando/landofile/provenance";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { shellArg } from "@lando/paths/shell-quote";
import type { AppIdCollisionRename } from "@lando/sdk/errors";
import { APP_SLUG_MAX_LENGTH, type AppPlanBase, normalizeAppSlug, planAppIdentity } from "@lando/sdk/schema";
import { FileSystem, type RuntimeProviderShape } from "@lando/sdk/services";
import { LANDOFILE_YAML_POLICY, yamlScalarText } from "@lando/sdk/yaml";
import { Effect, Result } from "effect";
import { appConfigTarget } from "../config-write/app-config-file.ts";
import { locateYamlEdit, readEditDocument } from "../config-write/yaml-locate.ts";
import type { DesiredAppTarget } from "../landofile/app-resolution.ts";

export type EngineInventory = Pick<RuntimeProviderShape, "list" | "listVolumes">;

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
  const available = (candidate: string) =>
    !taken.has(candidate) && reservedAppNameError(candidate) === undefined;
  // A cut name can end one character short, because a slug never ends in a hyphen.
  const cut = name.length >= APP_SLUG_MAX_LENGTH - 1;
  if (!cut && available(name)) return name;
  const hash = ownerKey.slice(0, 8);
  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? `-${hash}` : `-${hash}-${attempt}`;
    const candidate = `${name.slice(0, APP_SLUG_MAX_LENGTH - suffix.length).replace(/-+$/u, "")}${suffix}`;
    if (available(candidate)) return candidate;
  }
};

export interface CollisionNameAdvice {
  readonly name: string;
  readonly edit: AppIdCollisionRename;
  readonly steps: string;
}

const startAgain = "then run `lando start` again";

const manualNameEdit = (file: string | null, name: string, change: boolean) => {
  const typescript = file?.endsWith(".ts");
  const line = typescript ? `name: ${JSON.stringify(name)},` : `name: ${yamlScalarText(name)}`;
  const where = file ?? "the Landofile you supplied on stdin";
  const step = change
    ? `change \`name:\` in ${where} to this line`
    : typescript
      ? `add this line to the object that ${where} exports`
      : `set \`name:\` in ${where} to this line`;
  return { step, edit: { kind: "manual", file, line } as const };
};

type LocalNameFile = "missing" | "file" | "loaded-link" | "symlink" | "inaccessible";

const inspectLocalNameFile = Effect.fnUntraced(function* (
  path: string,
  loaded: boolean,
): Effect.fn.Return<LocalNameFile, never, FileSystem> {
  const files = yield* FileSystem;
  const entry = yield* files.lstat(path).pipe(Effect.result);
  if (Result.isFailure(entry))
    return entry.failure._tag === "FileNotFoundError" && !loaded ? "missing" : "inaccessible";
  if (!entry.success.isSymbolicLink) return entry.success.isFile ? "file" : "inaccessible";
  if (!loaded) return "symlink";
  const target = yield* files.stat(path).pipe(Effect.result);
  if (Result.isFailure(target))
    return target.failure._tag === "FileNotFoundError" ? "symlink" : "inaccessible";
  return target.success.isFile ? "loaded-link" : "inaccessible";
});

/** Diagnose against the captured configuration; do not load or evaluate its sources again. */
export const collisionNameAdvice = Effect.fnUntraced(function* (
  target: DesiredAppTarget,
  provider: EngineInventory,
  appId: string,
): Effect.fn.Return<CollisionNameAdvice | undefined, never, FileSystem> {
  if (String(target.plan.id) !== appId) return undefined;
  const { appRoot } = planAppIdentity(target.plan);
  const name = suggestedAppName(new Set([appId, ...(yield* idsInUse(provider, appRoot))]), target.plan);
  const provenance = provenanceOf(target.landofile);
  const nameOrigin = provenance?.origins.children.get("name");
  const origin = nameOrigin?.source;
  // A reset keeps the key, even though the effective name comes from the folder.
  const hasKey = origin !== undefined && (origin.path.length > 0 || nameOrigin?.replaced === true);
  const { source } = target;
  if (source !== undefined) {
    const { step, edit } = manualNameEdit(source.kind === "file" ? source.name : null, name, hasKey);
    return { name, edit, steps: `${step}, then retry with the updated input.\n${edit.line}` };
  }
  if (origin?.layer === "user" && hasKey) {
    const { step, edit } = manualNameEdit(origin.file, name, true);
    return { name, edit, steps: `${step}, ${startAgain}.\n${edit.line}` };
  }

  const local = provenance?.documents.find((document) => document.layer === "local" && !document.include);
  const { file: yamlPath, typescriptFile: typescriptPath } = appConfigTarget(target.root, "local");
  const typescript = yield* inspectLocalNameFile(typescriptPath, local?.file === typescriptPath);
  const hasTypescript =
    typescript !== "missing" || (origin?.layer === "local" && origin.file === typescriptPath);
  const localFile = basename(hasTypescript ? typescriptPath : yamlPath);
  const observed = hasTypescript
    ? typescript
    : yield* inspectLocalNameFile(yamlPath, local?.file === yamlPath);
  if (observed === "symlink" || observed === "inaccessible") {
    const check =
      observed === "symlink"
        ? `check the symlink ${localFile} and repair or remove it if broken`
        : `check ${localFile}`;
    return {
      name,
      edit: { kind: "check-file", file: localFile, reason: observed, name },
      steps: `${check} before setting this app's name to \`${name}\`, ${startAgain}.`,
    };
  }
  const templated = local?.form === "yaml" && detectTemplateDirective(local.content) !== undefined;
  const localOrigin = origin?.layer === "local" && hasKey ? origin : undefined;
  const localSource =
    localOrigin !== undefined && basename(localOrigin.file) !== localFile ? localOrigin.file : localFile;

  if (!hasTypescript && !templated && observed !== "loaded-link") {
    const editableTarget = observed === "missing" || local?.form === "yaml";
    const editableName =
      local?.form !== "yaml" ||
      Result.isSuccess(
        Result.flatMap(readEditDocument(local.content, LANDOFILE_YAML_POLICY), (document) =>
          locateYamlEdit(document, ["name"], "set"),
        ),
      );
    if (editableTarget && editableName) {
      const argv = ["lando", "app:config", "set", "name", name, "--local"] as const;
      const command = argv.map((word) => shellArg(word)).join(" ");
      return {
        name,
        edit: { kind: "command", cwd: appRoot, argv },
        steps: `run \`${command}\` in this app's root, ${startAgain}.`,
      };
    }
  }
  const { step, edit } = manualNameEdit(localSource, name, localOrigin !== undefined);
  const editStep =
    templated && localSource === basename(yamlPath)
      ? `edit the template in ${localSource} to render this name`
      : step;
  const linkWarning =
    observed === "loaded-link" && localSource === localFile
      ? `check where ${localFile} points and, if the target is shared, replace the link with a checkout-local copy. To rename this app, `
      : "";
  return { name, edit, steps: `${linkWarning}${editStep}, ${startAgain}.\n${edit.line}` };
});
