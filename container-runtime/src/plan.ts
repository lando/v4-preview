import { canonicalJson } from "@lando/sdk/digest";
import {
  type AppPlan,
  type AppliedAppPlan,
  type PublishedEndpoint,
  canonicalBindAddress,
} from "@lando/sdk/schema";
import { ContainerPlanError } from "./container-plan-error.ts";
import { normalizeCommand, normalizeEntrypoint } from "./create-values.ts";
import { containerPortBindings } from "./service-create-request.ts";

export { bindMountStrings, mountSuffix } from "./container-mounts.ts";
export { serviceContainerName } from "./container-name.ts";
export { commonContainerLabels, containerHostConfigFragment } from "./service-create-request.ts";
export { ContainerPlanError, normalizeCommand, normalizeEntrypoint };

export interface MergeAppliedPlanOptions {
  /**
   * The incoming plan names every service of the app, so it becomes the whole applied record.
   * Without it the record merges, carrying previous services the incoming plan does not name.
   */
  readonly complete?: boolean;
}

const appliedWithoutEvents = (plan: AppPlan): plan is AppliedAppPlan => !("events" in plan);

const retainRecordedPrimary = (plan: AppliedAppPlan): AppliedAppPlan => {
  const { primaryService } = plan;
  if (primaryService === undefined || Object.hasOwn(plan.services, primaryService)) return plan;
  const { primaryService: _primaryService, ...record } = plan;
  return record;
};

/** Retain earlier service metadata when a provider applies only a subset of the app. */
export const mergeAppliedPlan = (
  previous: AppPlan | undefined,
  desired: AppPlan,
  options: MergeAppliedPlanOptions = {},
): AppliedAppPlan => {
  const { events: _events, ...projected } = desired;
  const incoming = appliedWithoutEvents(desired) ? desired : projected;
  if (options.complete === true || previous === undefined || previous.id !== incoming.id)
    return retainRecordedPrimary(incoming);
  const carried = Object.entries(previous.services).filter(
    ([name]) => !Object.hasOwn(incoming.services, name),
  );
  // Carried routes are appended when the incoming plan does not name them, so an
  // untouched container keeps the route refs and backend binding it was created
  // with even beside new per-scheme routes for the selected services.
  const routes = [...incoming.routes];
  const routeKeys = routes.map(canonicalJson);
  const resolveCarriedRouteIndex = (route: AppPlan["routes"][number]): number => {
    const key = canonicalJson(route);
    const existing = routeKeys.indexOf(key);
    if (existing >= 0) return existing;
    routes.push(route);
    routeKeys.push(key);
    return routes.length - 1;
  };
  const services = Object.fromEntries(
    carried.map(([name, service]) => {
      if (service.routes.length === 0) return [name, service];
      const carriedRefs = service.routes.flatMap((ref) => {
        const route = previous.routes[ref.index];
        return route === undefined ? [] : [{ index: resolveCarriedRouteIndex(route) }];
      });
      return [name, { ...service, routes: carriedRefs }];
    }),
  );
  const mountedStores = new Set(
    carried.flatMap(([, service]) =>
      service.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : [])),
    ),
  );
  const incomingStores = new Set(incoming.stores.map((store) => store.name));
  const stores = [
    ...incoming.stores,
    ...previous.stores.filter((store) => mountedStores.has(store.name) && !incomingStores.has(store.name)),
  ];
  // A carried service keeps its sync session and policy, so an accelerated record stays complete.
  const carriedNames = new Set(carried.map(([name]) => name));
  const sessionKey = (entry: AppPlan["fileSync"][number]) =>
    `${entry.session.service}/${entry.session.mountKey}`;
  const incomingSessions = new Set(incoming.fileSync.map(sessionKey));
  const fileSync = [
    ...incoming.fileSync,
    ...previous.fileSync.filter(
      (entry) => carriedNames.has(String(entry.session.service)) && !incomingSessions.has(sessionKey(entry)),
    ),
  ];
  const carriedPolicies = Object.entries(previous.fileSyncPolicy?.services ?? {}).filter(([name]) =>
    carriedNames.has(name),
  );
  const merged = retainRecordedPrimary({
    ...incoming,
    routes,
    stores,
    fileSync,
    ...(incoming.fileSyncPolicy === undefined || carriedPolicies.length === 0
      ? {}
      : {
          fileSyncPolicy: {
            ...incoming.fileSyncPolicy,
            services: { ...Object.fromEntries(carriedPolicies), ...incoming.fileSyncPolicy.services },
          },
        }),
    services: { ...services, ...incoming.services },
  });
  if (previous.valueModel !== 1 && carried.length > 0) {
    const { valueModel: _valueModel, ...observed } = merged;
    return observed;
  }
  return merged;
};

export const fingerprintPortBindings = (
  bindings: Record<string, ReadonlyArray<Readonly<Record<string, string>>>>,
): string => {
  const parts: string[] = [];
  for (const [key, list] of Object.entries(bindings)) {
    for (const item of list) {
      parts.push(`${key}@${canonicalBindAddress(item.HostIp ?? "")}:${item.HostPort ?? ""}`);
    }
  }
  return [...new Set(parts)].sort().join("|");
};

export const fingerprintPlannedPublishPorts = (endpoints: ReadonlyArray<PublishedEndpoint>): string => {
  if (endpoints.some((endpoint) => endpoint.publication.hostPort === undefined)) return "";
  return fingerprintPortBindings(containerPortBindings(endpoints));
};

export const fingerprintInspectPublishPorts = (inspect: unknown): string => {
  if (typeof inspect !== "object" || inspect === null || !("HostConfig" in inspect)) return "";
  const hostConfig = inspect.HostConfig;
  if (typeof hostConfig !== "object" || hostConfig === null || !("PortBindings" in hostConfig)) return "";
  const bindings = hostConfig.PortBindings;
  if (typeof bindings !== "object" || bindings === null) return "";
  const normalized: Record<string, Array<Record<string, string>>> = {};
  for (const [key, value] of Object.entries(bindings)) {
    if (!Array.isArray(value)) continue;
    normalized[key] = value.flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const hostIp = "HostIp" in item && typeof item.HostIp === "string" ? item.HostIp : "";
      const hostPort = "HostPort" in item && typeof item.HostPort === "string" ? item.HostPort : "";
      return [{ HostIp: hostIp, HostPort: hostPort }];
    });
  }
  return fingerprintPortBindings(normalized);
};
