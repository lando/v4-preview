import { basename, dirname, join } from "node:path";
import { landofileNameSource } from "@lando/landofile/app-name";
import {
  AbsolutePath,
  type AppPlanBase,
  type LoadScopedLandofile,
  isLandoScratchSlug,
} from "@lando/sdk/schema";
import { Option, Schema } from "effect";
import { FOLDER_NAMED_PLAN_EXTENSION_KEY } from "../planner/naming.ts";

export const SCRATCH_EXTENSION_KEY = "@lando/core/scratch";

/** Reject ids that `join` could use to escape `<userDataRoot>/scratch/<id>/`. */
export const isUnsafeScratchId = (id: string): boolean =>
  id.length === 0 || /[/\\\0]/u.test(id) || /^\.+$/u.test(id);

/** Project the scratch identity for planning and replay without changing the retained load. */
export const scratchNamedLandofile = (landofile: LoadScopedLandofile, id: string): LoadScopedLandofile => ({
  ...landofile,
  document: { ...landofile.document, name: id },
  pendingSites: landofile.pendingSites.filter((site) => site.path[0] !== "name"),
});

export type ScratchPaths = {
  readonly instanceRoot: AbsolutePath;
  readonly root: AbsolutePath;
  readonly planCache: AbsolutePath;
};

export const scratchPathsFor = (scratchDir: string, id: string): ScratchPaths => {
  const instanceRoot = AbsolutePath.make(join(scratchDir, id));
  return {
    instanceRoot,
    root: AbsolutePath.make(join(instanceRoot, "root")),
    planCache: AbsolutePath.make(join(instanceRoot, "plan.bin")),
  };
};

/**
 * The scratch whose managed instance root is `root`, or undefined for any other root. Both
 * paths must be canonical: an inventory records the realpath of the root it owns.
 */
export const scratchIdForInstanceRoot = (scratchDir: string, root: string): string | undefined => {
  const id = basename(dirname(root));
  return isLandoScratchSlug(id) && scratchPathsFor(scratchDir, id).root === root ? id : undefined;
};

export const ScratchPlanExtension = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  projectRoot: Schema.optionalKey(AbsolutePath),
  projectIdentity: Schema.optionalKey(Schema.String),
  shareGlobalStorage: Schema.optionalKey(Schema.Boolean),
});
export type ScratchPlanExtension = typeof ScratchPlanExtension.Type;

export const decodeScratchExtension = (
  plan: Pick<AppPlanBase, "extensions">,
): ScratchPlanExtension | undefined =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(ScratchPlanExtension)(plan.extensions[SCRATCH_EXTENSION_KEY]),
  );

/** New plans carry `projectRoot`. Historical `{ id }` plans do not. */
export const isManagedScratchPlan = (plan: Pick<AppPlanBase, "extensions">): boolean =>
  decodeScratchExtension(plan)?.projectRoot !== undefined;

export const scratchProjectRoot = (plan: Pick<AppPlanBase, "root" | "extensions">): string =>
  decodeScratchExtension(plan)?.projectRoot ?? String(plan.root);

/**
 * What two copies of one project share: its authored name. Unrelated projects can sit in folders with
 * the same name, so a name taken from the folder identifies nothing and the root is used instead.
 */
export const projectIdentity = (
  landofile: Pick<LoadScopedLandofile, "document" | "provenance">,
  root: string,
): string => (landofileNameSource(landofile).kind === "folder" ? root : landofile.document.name);

/** The identity of the project a plan runs; a scratch plan itself is named for the scratch id. */
export const planProjectIdentity = (plan: Pick<AppPlanBase, "name" | "root" | "extensions">): string =>
  decodeScratchExtension(plan)?.projectIdentity ??
  (plan.extensions[FOLDER_NAMED_PLAN_EXTENSION_KEY] === true ? plan.root : plan.name);

export const stampScratchExtension = <P extends AppPlanBase>(
  plan: P,
  input: {
    readonly id: string;
    readonly projectRoot: AbsolutePath;
    readonly projectIdentity: string;
  },
): P => {
  const existing = decodeScratchExtension(plan);
  return {
    ...plan,
    extensions: {
      ...plan.extensions,
      [SCRATCH_EXTENSION_KEY]: {
        ...(existing?.shareGlobalStorage === true ? { shareGlobalStorage: true } : {}),
        id: input.id,
        projectRoot: input.projectRoot,
        projectIdentity: input.projectIdentity,
      },
    },
  };
};
