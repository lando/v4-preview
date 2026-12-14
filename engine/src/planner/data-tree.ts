/**
 * Ownership of the volume-backed data trees a service writes to at start.
 *
 * A service that mounts a named volume over a tree it writes to — Solr's
 * `/var/solr`, MinIO's `/data` — can only write there when the planned user
 * owns that tree. A container runtime seeds a fresh named volume from the
 * image directory at the mount point, ownership included, so ownership is
 * decided in the image and not at start: one root build step creates the tree
 * and gives it to the planned user, and the runtime carries that onto the
 * volume the first time it is created.
 *
 * When the planner cannot know that the planned user exists inside the image,
 * planning fails before any provider action rather than shipping an image
 * whose build would fail, or a container that would exit on its own launcher.
 */
import { posix } from "node:path";
import { DataTreeOwnershipCapabilityError } from "@lando/sdk/errors";
import {
  type MountPlan,
  type ServiceProjectUser,
  formatValidationIssuePath,
  parseContainerDestination,
  serviceAppMount,
} from "@lando/sdk/schema";
import type { ServiceBuildStepIntent, ServiceImageIdentity } from "@lando/sdk/services";
import type { StorageOwnership } from "../services/draft.ts";
import { quoteShellPath } from "../services/shell-quote.ts";

/**
 * The mode of a prepared tree's root. The planned user and its group write a
 * data tree; an app tree another service may serve, such as an nginx edge,
 * stays readable to it; a home is writable by its user alone, because sshd's
 * `StrictModes` refuses keys under a group-writable home.
 */
const TREE_ROOT_MODES = { data: "0770", shared: "0775", home: "0755" } as const;

/** A tree that has to be prepared in the image, and the principal to give it to. */
interface DataTreeOwnership {
  readonly target: string;
  readonly owner: string;
  readonly mountParents?: ReadonlyArray<string>;
  /** Absent means `data`. */
  readonly access?: Exclude<keyof typeof TREE_ROOT_MODES, "data">;
}

const ROOT_PRINCIPALS = new Set(["root", "0"]);
const NUMERIC_PRINCIPAL = /^[0-9]+$/u;

/** The user principal ownership is keyed by: the identity without its `:group`. */
const userPrincipal = (user: string): string => {
  const separator = user.indexOf(":");
  return separator === -1 ? user : user.slice(0, separator);
};

const refusal = (input: {
  readonly serviceName: string;
  readonly serviceType: string;
  readonly target: string;
  readonly option: string;
  readonly user: string;
  readonly reason: string;
}): DataTreeOwnershipCapabilityError =>
  new DataTreeOwnershipCapabilityError({
    message: `Service ${input.serviceName} writes to ${input.target} at start, but ${input.reason}`,
    service: input.serviceName,
    serviceType: input.serviceType,
    target: input.target,
    path: ["services", input.serviceName, input.option],
    user: input.user,
    remediation: `Set ${formatValidationIssuePath(["services", input.serviceName, "user"])} to root, to a numeric uid such as "10001", or to a user service type ${input.serviceType} declares.`,
  });

/**
 * Resolves which data trees this service needs prepared in its image.
 *
 * Resolve only planned-user claims. A shared root takes precedence before
 * principal validation, even if another feature claimed the same target first.
 */
export const resolveDataTreeOwnership = (input: {
  readonly serviceName: string;
  readonly serviceType: string;
  readonly identity: ServiceImageIdentity | undefined;
  readonly hasCustomImage: boolean;
  readonly trees: ReadonlyArray<StorageOwnership>;
  readonly plannedUser: string | undefined;
}): DataTreeOwnershipCapabilityError | ReadonlyArray<DataTreeOwnership> => {
  // No planned user means the image runs as its own identity, which owns the
  // tree the image shipped. Nothing to establish and nothing to refuse.
  if (input.plannedUser === undefined || input.trees.length === 0) return [];

  const principal = userPrincipal(input.plannedUser);
  if (ROOT_PRINCIPALS.has(principal)) return [];

  const prepared: Array<DataTreeOwnership> = [];
  const sharedRoots = eachWriterRoots(input.trees);
  for (const tree of input.trees) {
    if (tree.owner === "each-writer" || sharedRoots.has(tree.target)) continue;
    // Catalog ownership doesn't describe a custom image.
    if (!input.hasCustomImage && tree.seededOwners.includes(principal)) continue;
    if (NUMERIC_PRINCIPAL.test(principal)) {
      // Keep both ids when the author supplied them: `chown 1000` would pick a
      // fresh group while `chown 1000:1001` preserves the authored pair.
      prepared.push({ target: tree.target, owner: input.plannedUser });
      continue;
    }
    if (input.hasCustomImage) {
      return refusal({
        serviceName: input.serviceName,
        serviceType: input.serviceType,
        target: tree.target,
        option: "image",
        user: input.plannedUser,
        reason: `its custom image has no catalog identity, so Lando does not know whether user ${principal} exists inside it.`,
      });
    }
    if (input.identity === undefined) {
      return refusal({
        serviceName: input.serviceName,
        serviceType: input.serviceType,
        target: tree.target,
        option: "type",
        user: input.plannedUser,
        reason: `service type ${input.serviceType} declares no image identities, so Lando does not know whether user ${principal} exists inside it.`,
      });
    }
    if (!Object.hasOwn(input.identity.homes, principal)) {
      return refusal({
        serviceName: input.serviceName,
        serviceType: input.serviceType,
        target: tree.target,
        option: "user",
        user: input.plannedUser,
        reason: `service type ${input.serviceType} does not declare user ${principal}, so Lando cannot give that user the tree.`,
      });
    }
    prepared.push({ target: tree.target, owner: principal });
  }
  return prepared;
};

const eachWriterRoots = (declared: ReadonlyArray<StorageOwnership> = []) =>
  new Set(declared.filter((tree) => tree.owner === "each-writer").map((tree) => tree.target));

const nestedTarget = (tree: string, target: string): string | undefined => {
  const parent = parseContainerDestination(tree);
  const child = parseContainerDestination(target);
  return parent.ok && child.ok && child.value.startsWith(`${parent.value}/`) ? child.value : undefined;
};

/**
 * A fresh volume copies up the image tree with ownership intact. Prepare
 * nested mount parents there so the runtime does not create them as root.
 * Each-writer roots are prepared by their features, never by the project user.
 */
export const projectUserVolumeTrees = (input: {
  readonly mounts: ReadonlyArray<MountPlan>;
  readonly projectUser?: ServiceProjectUser;
  readonly homeStore?: string | undefined;
  readonly cacheStores?: ReadonlySet<string>;
  readonly dependencyEnvironmentStores?: ReadonlyMap<string, unknown>;
  /** Feature ownership declarations; an each-writer root never goes to one user. */
  readonly declaredOwnership?: ReadonlyArray<StorageOwnership>;
}): ReadonlyArray<DataTreeOwnership> => {
  const { mounts, projectUser, homeStore } = input;
  if (projectUser === undefined) return [];
  const owner = `${projectUser.uid}:${projectUser.gid}`;
  const appMount = serviceAppMount(input);
  const sharedRoots = eachWriterRoots(input.declaredOwnership);
  return mounts.flatMap((mount) => {
    if (mount.type !== "volume" || mount.readOnly || mount.store === homeStore) return [];
    if (sharedRoots.has(mount.target)) return [];
    const enclosesApp =
      mount.origin === "authored" &&
      appMount !== undefined &&
      nestedTarget(mount.target, appMount.target) !== undefined;
    const insideApp =
      mount.origin === "authored" &&
      appMount !== undefined &&
      nestedTarget(appMount.target, mount.target) !== undefined;
    const serviceStore =
      mount.origin === "service" &&
      (input.cacheStores?.has(mount.store) === true ||
        input.dependencyEnvironmentStores?.has(mount.store) === true);
    if (mount.origin !== "derived" && !enclosesApp && !insideApp && !serviceStore) return [];
    const parents = new Set<string>();
    for (const other of mounts) {
      const child = nestedTarget(mount.target, other.target);
      if (child !== undefined) parents.add(posix.dirname(child));
    }
    return [
      {
        target: mount.target,
        owner,
        ...(parents.size === 0 ? {} : { mountParents: [...parents] }),
        ...(enclosesApp ? { access: "shared" as const } : {}),
      },
    ];
  });
};

export const DATA_TREE_OWNERSHIP_STEP_ID = "lando.storage:own-data-trees" as const;

/**
 * Prepare resolved trees and restore feature-owned roots affected by a recursive chown.
 *
 * It runs during the image build, not as PID 1, so the planned user never
 * needs write permission anywhere to get it. Both the path and the principal
 * are single-quoted: a container path and a container user are validated
 * shapes, and quoting keeps the rendered `RUN` a single shell word each.
 *
 * `phase` is `"build"` because derived-image materialization (`parseStep` in
 * `@lando/container-runtime`) drops every other phase.
 */
export const dataTreeOwnershipStep = (
  trees: ReadonlyArray<DataTreeOwnership>,
  declaredOwnership: ReadonlyArray<StorageOwnership> = [],
): ServiceBuildStepIntent | undefined => {
  if (trees.length === 0) return undefined;
  const sharedRoots = eachWriterRoots(declaredOwnership);
  // A feature and project-user intent can claim the same target. The first
  // owner wins, but its mkdir still needs the project-user mount parents.
  const parentsByTarget = new Map(
    trees.flatMap((tree) =>
      tree.mountParents === undefined ? [] : [[tree.target, tree.mountParents] as const],
    ),
  );
  const chowned = new Set<string>();
  const commands = trees.flatMap((tree) => {
    if (sharedRoots.has(tree.target) || chowned.has(tree.target)) return [];
    chowned.add(tree.target);
    const target = quoteShellPath(tree.target);
    const parents = (parentsByTarget.get(tree.target) ?? []).filter((parent) => parent !== tree.target);
    const directories = [target, ...parents.map(quoteShellPath)];
    return [
      `mkdir -p ${directories.join(" ")}`,
      `chown -R '${tree.owner}' ${target}`,
      `chmod ${TREE_ROOT_MODES[tree.access ?? "data"]} ${target}`,
    ];
  });
  for (const target of sharedRoots) {
    if (![...chowned].some((parent) => nestedTarget(parent, target) !== undefined)) continue;
    const quoted = quoteShellPath(target);
    commands.push(`chown 0:0 ${quoted}`, `chmod 1777 ${quoted}`);
  }
  if (commands.length === 0) return undefined;
  return {
    id: DATA_TREE_OWNERSHIP_STEP_ID,
    phase: "build",
    user: "root",
    command: ["sh", "-c", ["set -eu", ...commands].join("; ")],
  };
};
