/**
 * Planned-user home persistence.
 *
 * A service keeps its home directory across rebuilds only when the planner can
 * say where that home is. The service type declares the identities inside the
 * image it ships. An `image:` from the same repository at another tag keeps the
 * homes that don't depend on the tag; any other image or a Compose `build:`
 * keeps none. When neither the type nor the author names a home for the planned
 * user, no home store is planned rather than guessing a path.
 */
import { LandofileValidationError } from "@lando/sdk/errors";
import type { ServiceConfig, ServiceHomePlan, ServicePlan, ServiceProjectUser } from "@lando/sdk/schema";
import {
  AbsoluteContainerPath,
  canonicalImageRepository,
  landoServiceHomeStoreName,
  sameImageReference,
} from "@lando/sdk/schema";
import type { ServiceImageIdentity, ServiceType } from "@lando/sdk/services";

import { plannedContainerDestination } from "./storage.ts";

type HomeMountKind = Extract<ServiceHomePlan, { readonly state: "authored" }>["mount"];

/** Providers realize an inline file as a read-only bind. */
const homeMountKind = (mount: ServicePlan["mounts"][number]): HomeMountKind => {
  switch (mount.type) {
    case "bind":
    case "inline":
      return "bind";
    case "volume":
    case "tmpfs":
      return mount.type;
    default:
      return mount satisfies never;
  }
};

/** `defaultUser` is absent when only the exact image says which user it runs as. */
type KnownHomes = Pick<ServiceImageIdentity, "homes"> & Partial<Pick<ServiceImageIdentity, "defaultUser">>;

/** What planning knows about one service's home before the plan is finalized. */
export interface ServiceHomeIntent {
  /** Service type id. */
  readonly serviceType: string;
  /** Identities declared by the service type, absent for a custom image. */
  readonly identity?: ServiceImageIdentity;
  /** Authored `home:` value; `undefined` means enabled with no explicit path. */
  readonly home?: ServiceConfig["home"];
  /** True when the effective image is custom, so `identity` cannot describe it. */
  readonly customImage?: boolean;
  /** Homes that still hold on a custom image from the service type's own repository. */
  readonly repositoryHomes?: KnownHomes;
}

/**
 * True when the Landofile supplies the image instead of the service type.
 *
 * Planning writes the service type's own published artifact tag onto the config
 * as `image` before this runs, so that tag is passed in and ignored: it is
 * Lando's image and the type's identity still describes it.
 */
export const hasCustomImage = (service: ServiceConfig, pinnedArtifactTag?: string | undefined): boolean => {
  if (
    service.image !== undefined &&
    (pinnedArtifactTag === undefined || !sameImageReference(service.image, pinnedArtifactTag))
  )
    return true;
  const build = service.build;
  return build !== undefined && "context" in build;
};

/** The user principal a home is keyed by: the identity without its `:group`. */
const userPrincipal = (user: string): string => {
  const separator = user.indexOf(":");
  return separator === -1 ? user : user.slice(0, separator);
};

/**
 * The homes a service type's repository keeps at every tag. Official images
 * agree on root's home. They don't agree on the account an image runs as, whose
 * home can also be the versioned install directory, or on an account whose home
 * Lando prepares for one build (`php` moves `www-data` between Debian and Alpine).
 */
const homesAtAnyTag = ({ defaultUser, homes, preparedHomes = [] }: ServiceImageIdentity): KnownHomes => {
  const runsAsRoot = userPrincipal(defaultUser) === "root";
  const tagSpecific = new Set([...preparedHomes, ...(runsAsRoot ? [] : [userPrincipal(defaultUser)])]);
  return {
    ...(runsAsRoot ? { defaultUser } : {}),
    homes: Object.fromEntries(Object.entries(homes).filter(([principal]) => !tagSpecific.has(principal))),
  };
};

const isOwnRepository = (service: ServiceConfig, ownImages: ReadonlyArray<string>): boolean => {
  const { build, image } = service;
  if (image === undefined || (build !== undefined && "context" in build)) return false;
  const repository = canonicalImageRepository(image);
  return ownImages.some((own) => canonicalImageRepository(own) === repository);
};

export const serviceHomeIntent = (input: {
  readonly service: ServiceConfig;
  readonly serviceTypeId: string;
  readonly identity: ServiceImageIdentity | undefined;
  readonly artifacts?: ServiceType["artifacts"];
  readonly pinnedArtifactTag?: string | undefined;
}): ServiceHomeIntent => {
  const customImage = hasCustomImage(input.service, input.pinnedArtifactTag);
  const known = customImage ? undefined : input.identity;
  const ownImages =
    input.pinnedArtifactTag === undefined ? Object.values(input.artifacts ?? {}) : [input.pinnedArtifactTag];
  return {
    serviceType: input.serviceTypeId,
    customImage,
    ...(known === undefined ? {} : { identity: known }),
    ...(customImage && input.identity !== undefined && isOwnRepository(input.service, ownImages)
      ? { repositoryHomes: homesAtAnyTag(input.identity) }
      : {}),
    ...(input.service.home === undefined ? {} : { home: input.service.home }),
  };
};

export const homeIntentForArtifact = (
  intent: ServiceHomeIntent,
  artifact: ServicePlan["artifact"],
): ServiceHomeIntent => {
  const stockImage = intent.identity?.projectUserDefault?.launcherImage;
  if (stockImage === undefined || (artifact?.kind === "ref" && sameImageReference(stockImage, artifact.ref)))
    return intent;
  const { identity: _identity, ...home } = intent;
  return { ...home, customImage: true };
};

const knownHomes = (intent: ServiceHomeIntent): KnownHomes | undefined =>
  intent.customImage ? intent.repositoryHomes : intent.identity;

/**
 * Resolves the home destination for one service. Returns `undefined` when home
 * persistence is off or the destination is unknown.
 */
export const resolveHomePath = (input: {
  readonly serviceName: string;
  readonly intent: ServiceHomeIntent;
  readonly plannedUser: string | undefined;
}): string | undefined => {
  const home = input.intent.home;
  if (home === false) return undefined;
  if (home?.path !== undefined) return home.path;

  const known = knownHomes(input.intent);
  const user = input.plannedUser ?? known?.defaultUser;
  if (known === undefined || user === undefined) return undefined;

  const principal = userPrincipal(user);
  return Object.hasOwn(known.homes, principal) ? known.homes[principal] : undefined;
};

/**
 * Adds the generated home store to a finalized service plan. An authored
 * mount already covering the same destination keeps its own intent;
 * nothing is generated on top of it.
 */
export const applyServiceHome = (input: {
  readonly servicePlan: ServicePlan;
  readonly serviceName: string;
  /** Service whose name keys the home store; defaults to `serviceName`. */
  readonly storeOwner?: string;
  readonly appSlug: string;
  readonly appRoot: string;
  readonly intent: ServiceHomeIntent;
  /**
   * The realized project user, whose home a user command runs in. It wins over
   * the planned process user because the process may still be root (Apache).
   */
  readonly projectUser?: ServiceProjectUser;
}): LandofileValidationError | (ServicePlan & { readonly home: ServiceHomePlan }) => {
  const commandUser = input.projectUser?.name ?? input.servicePlan.user;
  const user = commandUser ?? knownHomes(input.intent)?.defaultUser;
  const principal = user === undefined ? undefined : userPrincipal(user);
  const knownUser = principal === undefined ? {} : { user: principal };
  const resolved = resolveHomePath({
    serviceName: input.serviceName,
    intent: input.intent,
    plannedUser: commandUser,
  });
  if (resolved === undefined)
    return {
      ...input.servicePlan,
      home:
        input.intent.home === false
          ? { state: "disabled" }
          : {
              state: "unknown",
              reason: input.intent.customImage
                ? "custom-image"
                : input.intent.identity === undefined
                  ? "no-identity"
                  : "undeclared-user",
              ...knownUser,
            },
    };

  const target = plannedContainerDestination(resolved, input.appRoot, [
    "services",
    input.serviceName,
    "home",
    "path",
  ]);
  if (target instanceof LandofileValidationError) return target;

  const homeTarget = AbsoluteContainerPath.make(target);
  const matches = (destination: string): boolean =>
    plannedContainerDestination(destination, input.appRoot, [
      "services",
      input.serviceName,
      "home",
      "path",
    ]) === target;
  const occupied = input.servicePlan.mounts.find((mount) => matches(mount.target));
  if (occupied !== undefined)
    return {
      ...input.servicePlan,
      home: { state: "authored", target: homeTarget, mount: homeMountKind(occupied) },
    };

  const store = landoServiceHomeStoreName(input.appSlug, input.storeOwner ?? input.serviceName, principal);

  return {
    ...input.servicePlan,
    home: { state: "persisted", target: homeTarget, store, ...knownUser },
    mounts: [
      ...input.servicePlan.mounts,
      {
        type: "volume",
        origin: "derived",
        store,
        target,
        readOnly: false,
      },
    ],
  };
};
