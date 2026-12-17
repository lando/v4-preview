/**
 * Ownership of the volume-backed data trees a service writes to at start.
 *
 * A service that mounts a named volume over a tree it writes to — Solr's
 * `/var/solr`, MinIO's `/data`, a catalog prepared home, a project-user volume,
 * or a derived exclude shadow — can only write there when its effective user
 * owns that tree (or, for `each-writer` shared caches, when the root is `0:0`
 * mode `1777`). Planning validates capability requirements up front and stamps
 * each writable whole-volume mount with a declarative `VolumeRootInitialization`
 * intent, which the provider applies once on creation before any consumer
 * starts, without requiring an image build step.
 *
 * When the planner cannot know that the planned user exists inside the image,
 * planning fails before any provider action rather than letting a container
 * fail at startup.
 */
import { posix } from "node:path";
import { DataTreeOwnershipCapabilityError } from "@lando/sdk/errors";
import {
  type MountPlan,
  PortablePath,
  type ServicePlan,
  type ServiceProjectUser,
  type VolumeRootInitialization,
  clonedServiceParent,
  formatValidationIssuePath,
  parseContainerDestination,
  serviceAppMount,
} from "@lando/sdk/schema";
import type { ServiceImageIdentity } from "@lando/sdk/services";
import type { StorageOwnership } from "../services/draft.ts";

/**
 * The mode of an initialized volume's root. The planned user and its group
 * write a data tree; an app tree another service may serve, such as an nginx
 * edge, stays readable to it; a home is writable by its user alone, because
 * sshd's `StrictModes` refuses keys under a group-writable home.
 */
export const TREE_ROOT_MODES = { data: 0o770, shared: 0o775, home: 0o755 } as const;

/** Default mode for a derived exclude shadow owned by the service's effective non-root user. */
export const SHADOW_ROOT_MODE = 0o755 as const;

/** A tree that has to be initialized on a fresh volume, and the principal to give it to. */
export interface DataTreeOwnership {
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
 * Resolves which planned-user data trees this service needs initialized on
 * fresh volumes.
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

const mountParentsUnder = (target: string, mounts: ReadonlyArray<MountPlan>): ReadonlyArray<PortablePath> => {
  const parents = new Set<string>();
  for (const other of mounts) {
    const child = nestedTarget(target, other.target);
    if (child !== undefined) {
      const parent = posix.dirname(child);
      if (parent !== target) parents.add(parent);
    }
  }
  return [...parents].sort().map((parent) => PortablePath.make(parent));
};

/**
 * Volume trees a realized project user writes to on fresh volumes, including
 * nested mount parents so the container runtime does not create them as root.
 * Each-writer roots stay open to every writer instead of one project user.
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
    const parents = mountParentsUnder(mount.target, mounts);
    return [
      {
        target: mount.target,
        owner,
        ...(parents.length === 0 ? {} : { mountParents: parents }),
        ...(enclosesApp ? { access: "shared" as const } : {}),
      },
    ];
  });
};

/**
 * Attach declarative fresh-volume root initialization intent onto every
 * eligible writable whole-volume mount of a service.
 *
 * Precedence per target:
 * 1. `each-writer` shared roots (0:0 mode 1777, never given to one user)
 * 2. Explicit user claims (feature `planned-user`, catalog `preparedHomes`,
 *    or realized `projectUser` volume trees) — first owner wins, keeping
 *    nested mount parents from any matching claim (`{ owner: "user", user, mode, mountParents? }`)
 * 3. Remaining derived exclude shadows (`origin: "derived"`, excluding the
 *    persisted home store) — initialized for the service container's effective
 *    non-root process identity at runtime (`{ owner: "user", mode, mountParents? }` with `user` omitted)
 */
export const applyVolumeRootInitializations = (input: {
  readonly mounts: ReadonlyArray<MountPlan>;
  readonly ownedTrees: ReadonlyArray<DataTreeOwnership>;
  readonly declaredOwnership?: ReadonlyArray<StorageOwnership>;
  readonly homeStore?: string | undefined;
  readonly homeTarget?: string | undefined;
}): ReadonlyArray<MountPlan> => {
  const sharedRoots = eachWriterRoots(input.declaredOwnership);
  const ownedByTarget = new Map<string, DataTreeOwnership>();
  const extraParentsByTarget = new Map<string, Set<string>>();
  for (const tree of input.ownedTrees) {
    if (sharedRoots.has(tree.target)) continue;
    if (!ownedByTarget.has(tree.target)) ownedByTarget.set(tree.target, tree);
    if (tree.mountParents !== undefined && tree.mountParents.length > 0) {
      const existing = extraParentsByTarget.get(tree.target) ?? new Set<string>();
      for (const parent of tree.mountParents) existing.add(parent);
      extraParentsByTarget.set(tree.target, existing);
    }
  }
  return input.mounts.map((mount) => {
    if (mount.type !== "volume" || mount.readOnly || mount.subpath !== undefined) return mount;
    let initialization: VolumeRootInitialization | undefined;
    if (sharedRoots.has(mount.target)) {
      initialization = { owner: "each-writer" };
    } else {
      const owned = ownedByTarget.get(mount.target);
      if (owned !== undefined) {
        const mode =
          mount.target === input.homeTarget ? TREE_ROOT_MODES.home : TREE_ROOT_MODES[owned.access ?? "data"];
        const mergedParents = new Set<string>(mountParentsUnder(mount.target, input.mounts));
        for (const parent of extraParentsByTarget.get(mount.target) ?? []) {
          if (parent !== mount.target) mergedParents.add(parent);
        }
        const mountParents = [...mergedParents].sort().map((parent) => PortablePath.make(parent));
        initialization = {
          owner: "user",
          user: owned.owner,
          mode,
          ...(mountParents.length === 0 ? {} : { mountParents }),
        };
      } else if (mount.origin === "derived" && mount.store !== input.homeStore) {
        const mountParents = mountParentsUnder(mount.target, input.mounts);
        initialization = {
          owner: "user",
          mode: SHADOW_ROOT_MODE,
          ...(mountParents.length === 0 ? {} : { mountParents }),
        };
      }
    }
    return initialization === undefined ? mount : { ...mount, initialization };
  });
};

/**
 * Propagate `each-writer` store ownership across every non-companion service
 * mounting that store, so a cold selected start of any consumer initializes
 * the shared cache as 0:0 mode 1777 instead of giving it to one user.
 */
export const reconcileEachWriterStoreInitializations = (consumers: Map<string, ServicePlan>): void => {
  const eachWriterStores = new Set<string>();
  for (const service of consumers.values()) {
    if (clonedServiceParent(service) !== undefined) continue;
    for (const mount of service.mounts) {
      if (
        mount.type === "volume" &&
        !mount.readOnly &&
        mount.subpath === undefined &&
        mount.initialization?.owner === "each-writer"
      ) {
        eachWriterStores.add(mount.store);
      }
    }
  }
  if (eachWriterStores.size === 0) return;
  for (const [name, service] of consumers) {
    if (clonedServiceParent(service) !== undefined) continue;
    let changed = false;
    const mounts = service.mounts.map((mount) => {
      if (
        mount.type !== "volume" ||
        mount.readOnly ||
        mount.subpath !== undefined ||
        !eachWriterStores.has(mount.store) ||
        mount.initialization?.owner === "each-writer"
      ) {
        return mount;
      }
      changed = true;
      return { ...mount, initialization: { owner: "each-writer" as const } };
    });
    if (changed) consumers.set(name, { ...service, mounts });
  }
};
