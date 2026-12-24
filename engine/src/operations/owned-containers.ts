import { serviceContainerOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { type AbsolutePath, type AppCoordinate, type AppPlanBase, planAppKind } from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect } from "effect";

/** The app a container is matched against: its id, app root, provider, and Lando data root. */
export type ContainerOwner = Pick<AppPlanBase, "id" | "root" | "provider"> & {
  readonly identity?:
    | { readonly appRoot?: AbsolutePath | undefined; readonly dataRoot?: string | undefined }
    | undefined;
};

/** A container a caller can address by native id. */
export type OwnedContainer = ServiceRuntimeInfo & { readonly containerId: string };

const ownerRoot = (owner: ContainerOwner) => owner.identity?.appRoot ?? owner.root;

/** Observed containers of this app at its root on its provider, each addressable by native id. */
export const ownedContainers = (
  owner: ContainerOwner,
  observed: ReadonlyArray<ServiceRuntimeInfo>,
): ReadonlyArray<OwnedContainer> =>
  observed.filter(
    (service): service is OwnedContainer =>
      service.app === owner.id &&
      service.appRoot === ownerRoot(owner) &&
      service.providerId === owner.provider &&
      service.containerId !== undefined,
  );

/** Whether a container's own labels prove it runs this service of this app for this Lando data root. */
export const labelsProveOwner = (
  owner: ContainerOwner,
  container: Pick<ServiceRuntimeInfo, "service" | "labels">,
): boolean =>
  serviceContainerOwnershipLabels(container.labels, {
    app: owner.id,
    appRoot: ownerRoot(owner),
    service: container.service,
    providerId: owner.provider,
    dataRoot: owner.identity?.dataRoot,
  });

/**
 * The containers a selected operation may act on: a recorded service's own, and any other service's
 * only when its labels prove ownership, because no record vouches for it.
 */
export const actionableContainers = (
  owner: ContainerOwner,
  recorded: AppPlanBase["services"],
  observed: ReadonlyArray<ServiceRuntimeInfo>,
): ReadonlyArray<OwnedContainer> =>
  ownedContainers(owner, observed).filter(
    (container) => Object.hasOwn(recorded, container.service) || labelsProveOwner(owner, container),
  );

/**
 * This app's containers for services its plan does not name, by service name. Only a completed start
 * is recorded, so a start that failed partway leaves some, as does a service the Landofile dropped
 * before its removal finished. They can be shown and stopped; they never join the plan.
 */
export const listLeftovers = (
  owner: ContainerOwner & AppCoordinate & Pick<AppPlanBase, "services">,
  provider: Pick<RuntimeProviderShape, "list">,
) =>
  provider.list({ app: owner.id, kind: owner.kind ?? planAppKind(owner), includeUnplanned: true }).pipe(
    Effect.map((observed) =>
      actionableContainers(owner, owner.services, observed)
        .filter(
          // A container that vanished between the listing and its inspection left nothing behind.
          ({ service, publications }) =>
            !Object.hasOwn(owner.services, service) && publications.status !== "missing",
        )
        .sort((left, right) => left.service.localeCompare(right.service)),
    ),
  );
