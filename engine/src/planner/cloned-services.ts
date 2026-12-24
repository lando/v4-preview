import { AppFeatureCloneError } from "@lando/sdk/errors";
import {
  HostAliasName,
  type LandofileShape,
  type ProviderCapabilities,
  type ServiceConfig,
  serviceInternalAlias,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import type { RecordedClonedService } from "../services/app-feature-types.ts";
import { appFeatureError } from "./app-feature-error.ts";
import { clonePlannedDraft, networksWithoutAliases } from "./clone-draft.ts";
import { imageLacksInstallShell, parentImage } from "./clone-image.ts";
import { materializeDerivedServiceDrafts } from "./derived-service-drafts.ts";
import { type DnsNameClaim, type InternalNameApp, dnsNameClaims } from "./dns-name-validation.ts";
import type { PlannedServiceDraft, ResolvedService } from "./service-types.ts";

const claimKind = (claim: DnsNameClaim): string => {
  // The claim kind is the service field that holds the name, never a segment
  // value: a service may itself be named hostnames or networks.
  const field = claim.path[2];
  if (field === "hostnames") return "hostname";
  if (field === "networks") return "network alias";
  return "service name";
};

export interface MaterializedClones {
  readonly drafts: ReadonlyArray<PlannedServiceDraft>;
  readonly parentNetworks: ReadonlyMap<string, ServiceConfig["networks"] | undefined>;
}

export const materializeClonedServices = (input: {
  readonly plannedServiceDrafts: ReadonlyArray<PlannedServiceDraft>;
  readonly clones: ReadonlyArray<RecordedClonedService>;
  readonly parentNetworksByName: ReadonlyMap<string, ServiceConfig["networks"]>;
  /** App whose slug and kind derive each clone's internal DNS name. */
  readonly app?: InternalNameApp | undefined;
  /** Every DNS name the app already claims, for case-insensitive clone-name rejection. */
  readonly reservedDnsNames?: ReadonlyArray<DnsNameClaim>;
  readonly capabilities?: Pick<ProviderCapabilities, "composeSpec" | "composeKnobs">;
}): MaterializedClones => {
  if (input.clones.length === 0) return { drafts: [], parentNetworks: new Map() };
  const byName = new Map(input.plannedServiceDrafts.map((entry) => [entry.name, entry]));
  const reserved = new Map<string, DnsNameClaim>();
  const reserve = (claim: DnsNameClaim) => {
    const key = claim.name.toLowerCase();
    if (!reserved.has(key)) reserved.set(key, claim);
  };
  for (const claim of input.reservedDnsNames ?? []) reserve(claim);
  const seenCloneNames = new Set<string>();
  const drafts: PlannedServiceDraft[] = [];
  const parentNetworks = new Map<string, ServiceConfig["networks"] | undefined>();
  const isHostAliasName = Schema.is(HostAliasName);
  for (const request of input.clones) {
    const derived = input.app === undefined ? undefined : serviceInternalAlias(request.name, input.app);
    if (!isHostAliasName(request.name) || (derived !== undefined && derived.length > 253)) {
      throw new AppFeatureCloneError({
        feature: request.feature,
        service: request.name,
        from: request.from,
        reason: "invalid-name",
        message: `Cannot clone service ${request.from} to ${request.name}: the clone key or its internal DNS name is invalid.`,
        remediation:
          "Choose a clone name with DNS labels of at most 63 characters and a full internal name of at most 253 characters.",
      });
    }
    if (seenCloneNames.has(request.name.toLowerCase()) || byName.has(request.name)) {
      throw new AppFeatureCloneError({
        feature: request.feature,
        service: request.name,
        from: request.from,
        reason: byName.has(request.name) ? "name-collision" : "duplicate-clone",
        message: byName.has(request.name)
          ? `Cannot clone service ${request.from} to ${request.name}: that name is already a service.`
          : `Cannot clone service ${request.from} to ${request.name}: that clone name was already requested.`,
        remediation: `Choose a free service name for the clone, or remove the extra ${request.name} service.`,
      });
    }
    const collision = [request.name, ...(derived === undefined ? [] : [derived])]
      .map((name) => reserved.get(name.toLowerCase()))
      .find((claim) => claim !== undefined);
    if (collision !== undefined) {
      throw new AppFeatureCloneError({
        feature: request.feature,
        service: request.name,
        from: request.from,
        reason: "name-collision",
        message: `Cannot clone service ${request.from} to ${request.name}: ${collision.name} is already the ${claimKind(collision)} of service ${collision.service}.`,
        remediation: `Choose a clone name other than ${collision.name}; a service key, hostname, and network alias must each identify exactly one service.`,
      });
    }
    const parent = byName.get(request.from);
    if (parent === undefined) {
      throw new AppFeatureCloneError({
        feature: request.feature,
        service: request.name,
        from: request.from,
        reason: "missing-parent",
        message: `Cannot clone service ${request.from} to ${request.name}: ${request.from} is not a resolved service.`,
        remediation: `Clone an existing service name, not ${request.from}.`,
      });
    }
    const image = parentImage(parent.draft);
    const addsBuildSteps = (request.extraBuildSteps?.length ?? 0) > 0;
    if ((addsBuildSteps || request.requiresShell === true) && imageLacksInstallShell(image)) {
      throw new AppFeatureCloneError({
        feature: request.feature,
        service: request.name,
        from: request.from,
        reason: "unsupported-image",
        ...(image === undefined ? {} : { image }),
        message: addsBuildSteps
          ? `Cannot add build steps to cloned service ${request.name}: parent image ${image ?? "(none)"} has no shell.`
          : `Cannot clone service ${request.from} to ${request.name}: ${request.name} runs a shell command, but parent image ${image ?? "(none)"} has no shell.`,
        remediation: addsBuildSteps
          ? `Use an image that includes a shell, not distroless or scratch, or omit extra build steps on the clone of ${request.from}.`
          : `Use an image that includes a shell, not distroless or scratch, or give ${request.name} only commands that run without a shell.`,
      });
    }
    seenCloneNames.add(request.name.toLowerCase());
    reserve({
      network: "default",
      name: request.name,
      service: request.name,
      path: ["services", request.name],
      concrete: true,
      authored: true,
    });
    if (derived !== undefined)
      reserve({
        network: "default",
        name: derived,
        service: request.name,
        path: ["services", request.name],
        concrete: true,
        authored: false,
      });
    drafts.push(clonePlannedDraft(parent, request, input.capabilities));
    parentNetworks.set(request.name, networksWithoutAliases(input.parentNetworksByName.get(request.from)));
  }
  return { drafts, parentNetworks };
};

export const materializeClonedServiceDrafts = Effect.fnUntraced(function* (
  plannedServiceDrafts: ReadonlyArray<PlannedServiceDraft>,
  {
    clones,
    resolvedServices,
    appRoot,
    app,
    capabilities,
    authoredServices,
    primary,
  }: {
    readonly clones: ReadonlyArray<RecordedClonedService>;
    readonly resolvedServices: ReadonlyArray<Pick<ResolvedService, "name" | "service">>;
    readonly appRoot: string;
    readonly app: InternalNameApp;
    readonly capabilities: ProviderCapabilities;
    readonly authoredServices: LandofileShape["services"];
    readonly primary: string | undefined;
  },
) {
  const parentNetworksByName = new Map(resolvedServices.map((entry) => [entry.name, entry.service.networks]));
  const generated = yield* Effect.try({
    try: () =>
      materializeClonedServices({
        plannedServiceDrafts,
        clones,
        parentNetworksByName,
        app,
        capabilities,
        reservedDnsNames: dnsNameClaims({
          services: {
            ...authoredServices,
            ...Object.fromEntries(resolvedServices.map((entry) => [entry.name, entry.service])),
          },
          app,
        }),
      }),
    catch: (error) => appFeatureError(appRoot, error),
  });
  const derived = Object.values(authoredServices ?? {}).some(({ from }) => from !== undefined)
    ? yield* materializeDerivedServiceDrafts({
        services: authoredServices,
        byName: new Map(plannedServiceDrafts.map((entry) => [entry.name, entry])),
        parentNetworksByName,
        appRoot,
        capabilities,
        primary,
      })
    : undefined;
  const cloned =
    derived === undefined
      ? generated
      : {
          drafts: [...generated.drafts, ...derived.drafts],
          parentNetworks: new Map([...generated.parentNetworks, ...derived.parentNetworks]),
        };
  return {
    cloned,
    plannedWithClones:
      cloned.drafts.length === 0 ? plannedServiceDrafts : [...plannedServiceDrafts, ...cloned.drafts],
  };
});

export const networkServicesWithClones = (
  resolvedServices: ReadonlyArray<Pick<ResolvedService, "name" | "service">>,
  cloned: MaterializedClones,
  serviceNames: ReadonlyArray<string>,
): Readonly<Record<string, Pick<ServiceConfig, "networks">>> =>
  Object.fromEntries([
    ...resolvedServices
      .filter(({ name }) => serviceNames.includes(name))
      .map(({ name, service }) => [name, service] as const),
    ...cloned.drafts
      .filter((draft) => serviceNames.includes(draft.name))
      .map((draft) => [draft.name, { networks: cloned.parentNetworks.get(draft.name) }] as const),
  ]);
