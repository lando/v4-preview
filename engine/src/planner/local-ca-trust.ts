/**
 * Trust in the local Lando root for an app's own containers.
 *
 * The router serves an app's HTTPS routes, and a service serves its generated
 * leaf, with certificates signed by the local Lando root. Whenever an app has
 * either, every one of its services sees a copy of that root at
 * `LOCAL_CA_CONTAINER_PATH`, named by `LANDO_LOCAL_CA_CERT` and, for a `lando`
 * service that does not set its own, by `NODE_EXTRA_CA_CERTS`. Planning records only the
 * Lando-owned copy's path; apply writes the copy and stamps its digest on the
 * bind, so planning never reads the root and the root never enters an image.
 *
 * Node reads `NODE_EXTRA_CA_CERTS` once, when it starts, and the local root
 * joins the injected CA bundle only after the container is running. A `lando`
 * service whose Node reads that bundle therefore gets a file apply writes from
 * the root and the CAs its image build installs, at
 * `LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH`.
 *
 * The decision is made once, before service features apply, from the same
 * route intent and endpoint projection the planner later turns into routes, so
 * `lando.security` and the engine act on one answer.
 */
import type { NormalizedRoute } from "@lando/landofile/route-normalize";
import type { NetworkTrustPlan } from "@lando/sdk/network-trust";
import {
  type EndpointPlan,
  type MountPlan,
  PortablePath,
  type ServicePlan,
  defaultRouteHostname,
  routeListenerPreference,
  selectHttpEndpoint,
} from "@lando/sdk/schema";

import { localCaBundlePath, localCaCertificatePath } from "../lifecycle/service-certificate-paths.ts";
import { sortRecord } from "../services/draft.ts";
import { containerNoProxy } from "../services/no-proxy.ts";
import type { KnownEventSetResolution } from "./event-set.ts";
import {
  SERVICE_FEATURES_EXTENSION_KEY,
  serviceFeatureBuildSteps,
  serviceFeatureExtension,
} from "./extensions.ts";

export const LOCAL_CA_CONTAINER_PATH = PortablePath.make("/etc/lando/certs/lando-local-ca.pem");
export const LOCAL_CA_CERT_ENV = "LANDO_LOCAL_CA_CERT";
export const LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH = PortablePath.make(
  "/etc/lando/certs/lando-node-extra-ca.pem",
);
const NODE_EXTRA_CA_CERTS_ENV = "NODE_EXTRA_CA_CERTS";
const INJECTED_CA_BUNDLE_PATH = "/etc/lando/certs/ca-bundle.pem";

export interface InjectedCaFile {
  readonly path: string;
  readonly digest: string;
}

/** The host CA files the service's image build installs, once each, in digest order. */
export const injectedCaFiles = (extensions: ServicePlan["extensions"]): ReadonlyArray<InjectedCaFile> => {
  const byDigest = new Map<string, InjectedCaFile>();
  for (const step of serviceFeatureBuildSteps(extensions)) {
    if (step.phase !== "build") continue;
    for (const { path, digest } of step.caFiles ?? [])
      if (!byDigest.has(digest)) byDigest.set(digest, { path, digest });
  }
  return [...byDigest.values()].sort((left, right) =>
    left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0,
  );
};

export interface RouteTrustService {
  readonly name: string;
  /** The service's effective `certs` is `true`, so it holds a generated leaf. */
  readonly generatedCertificate: boolean;
  /** Authored routes; `undefined` means the planner discovers the service's default HTTPS route. */
  readonly routes: readonly NormalizedRoute[] | undefined;
  /** The service's projected endpoints, the ones route discovery selects from. */
  readonly endpoints: readonly EndpointPlan[];
}

export interface RouteTrustInput {
  /** The configured `outboundProxy.noProxy` entries. */
  readonly noProxy: readonly string[];
  /** The router is enabled and a router implementation is selected. */
  readonly routable: boolean;
  readonly appSlug: string;
  readonly defaultDomain: string;
  readonly services: readonly RouteTrustService[];
}

export interface RouteTrust {
  /** The app's containers trust the local Lando root. */
  readonly localCa: boolean;
  /**
   * `NO_PROXY` entries every service of the app shares: the configured and container-local ones, and
   * the hostnames the router answers. Those are the default-domain suffix, which covers every app's
   * default and scratch hostnames, and this app's routes outside that domain. Planning adds the
   * app's own names later.
   */
  readonly noProxy: readonly string[];
}

const servicePublishedRoutes = (
  service: RouteTrustService,
  input: RouteTrustInput,
): ReadonlyArray<{ readonly hostname: string; readonly https: boolean }> => {
  if (service.routes !== undefined)
    return service.routes.map((route) => ({ hostname: route.hostname, https: route.scheme !== "http" }));
  const discovered = selectHttpEndpoint(
    service.endpoints,
    undefined,
    routeListenerPreference("https", service.generatedCertificate),
  );
  return discovered.status === "none"
    ? []
    : [{ hostname: defaultRouteHostname(service.name, input.appSlug, input.defaultDomain), https: true }];
};

/** A wildcard route covers a domain suffix, which `NO_PROXY` spells with a leading dot. */
const noProxyEntry = (hostname: string): string =>
  hostname.startsWith("*.") ? hostname.slice(1).toLowerCase() : hostname.toLowerCase();

export const routeTrust = (input: RouteTrustInput): RouteTrust => {
  const routes = input.routable
    ? input.services.flatMap((service) => servicePublishedRoutes(service, input))
    : [];
  const domain = `.${input.defaultDomain.toLowerCase()}`;
  return {
    localCa:
      input.services.some((service) => service.generatedCertificate) || routes.some((route) => route.https),
    noProxy: containerNoProxy([
      ...input.noProxy,
      domain,
      ...routes.map((route) => noProxyEntry(route.hostname)).filter((entry) => !entry.endsWith(domain)),
    ]),
  };
};

/** The trust answer for an app, from the route intent and endpoint projection the planner turns into routes. */
export const appRouteTrust = (
  known: Pick<
    KnownEventSetResolution,
    "appSlug" | "defaultDomain" | "services" | "routes" | "endpointProjection"
  >,
  networkPlan: NetworkTrustPlan,
  routable: boolean,
): RouteTrust =>
  routeTrust({
    noProxy: networkPlan.proxy.noProxy,
    routable,
    appSlug: known.appSlug,
    defaultDomain: known.defaultDomain,
    services: known.services.map((seed) => {
      const endpoints = known.endpointProjection.services.get(seed.name)?.endpoints;
      return {
        name: seed.name,
        generatedCertificate:
          seed.resolution.base === "lando" &&
          (seed.resolution.normalizedConfig.tls?.cert ?? seed.service.tls?.cert) === true,
        routes: known.routes.get(seed.name),
        endpoints: endpoints?._tag === "Available" ? endpoints.value : [],
      };
    }),
  });

/** Host path of the owner's local-root copy when the app's containers trust that root. */
export const localCaSource = (
  trust: RouteTrust,
  leaf: { readonly certsDir: string; readonly ownerKey: string },
): string | undefined => (trust.localCa ? localCaCertificatePath(leaf.certsDir, leaf.ownerKey) : undefined);

/**
 * Bind the Lando-owned copy of the local root, when `source` names one, and name it in the
 * environment; either way the environment comes back sorted. An existing mount at the target and
 * an existing variable win. Only a `lando`
 * service gets `NODE_EXTRA_CA_CERTS`: a compose or l337 image may set its own
 * value, which the plan cannot see and a planned value would replace.
 */
export const withLocalCaTrust = <S extends Pick<ServicePlan, "mounts" | "environment" | "extensions">>(
  service: S,
  source: string | undefined,
  base: "lando" | "l337",
): S => {
  if (source === undefined) return { ...service, environment: sortRecord(service.environment) };
  const bind = (from: string, target: PortablePath): MountPlan => ({
    type: "bind",
    origin: "derived",
    source: from,
    target,
    readOnly: true,
    createHostPath: false,
    realization: "passthrough",
  });
  const mounted = (target: PortablePath) => service.mounts.some((mount) => mount.target === target);
  const mounts: MountPlan[] = mounted(LOCAL_CA_CONTAINER_PATH)
    ? [...service.mounts]
    : [...service.mounts, bind(source, LOCAL_CA_CONTAINER_PATH)];
  const environment = { ...service.environment };
  const injected =
    base === "lando" &&
    environment[NODE_EXTRA_CA_CERTS_ENV] === INJECTED_CA_BUNDLE_PATH &&
    !mounted(LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH)
      ? injectedCaFiles(service.extensions)
      : [];
  if (injected.length > 0) {
    const bundle = localCaBundlePath(
      source,
      injected.map(({ digest }) => digest),
    );
    mounts.push(bind(bundle, LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH));
    environment[NODE_EXTRA_CA_CERTS_ENV] = LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH;
  }
  for (const name of base === "lando" ? [LOCAL_CA_CERT_ENV, NODE_EXTRA_CA_CERTS_ENV] : [LOCAL_CA_CERT_ENV]) {
    if (!Object.hasOwn(environment, name)) environment[name] = LOCAL_CA_CONTAINER_PATH;
  }
  return { ...service, mounts, environment: sortRecord(environment) };
};

const isLocalRootBind = (mount: MountPlan): boolean =>
  mount.type === "bind" &&
  mount.origin === "derived" &&
  (mount.target === LOCAL_CA_CONTAINER_PATH || mount.target === LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH);

/**
 * The service without the trust `withLocalCaTrust` and `lando.security` planned, for an apply
 * that has no local root to give it: no root binds, no variables naming them, and no step that
 * installs the root.
 */
export const withoutLocalCaTrust = (service: ServicePlan): ServicePlan => {
  if (!service.mounts.some(isLocalRootBind)) return service;
  const environment = Object.fromEntries(
    Object.entries(service.environment).flatMap(([name, value]): Array<[string, typeof value]> => {
      if (name === NODE_EXTRA_CA_CERTS_ENV && value === LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH)
        return [[name, INJECTED_CA_BUNDLE_PATH]];
      return value === LOCAL_CA_CONTAINER_PATH &&
        (name === LOCAL_CA_CERT_ENV || name === NODE_EXTRA_CA_CERTS_ENV)
        ? []
        : [[name, value]];
    }),
  );
  const features = serviceFeatureExtension(service.extensions);
  const steps = serviceFeatureBuildSteps(service.extensions);
  const kept = steps.filter((step) => step.advisory?.code !== "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED");
  return {
    ...service,
    mounts: service.mounts.filter((mount) => !isLocalRootBind(mount)),
    environment,
    ...(features === undefined || kept.length === steps.length
      ? {}
      : {
          extensions: {
            ...service.extensions,
            [SERVICE_FEATURES_EXTENSION_KEY]: { ...features, buildSteps: kept },
          },
        }),
  };
};
