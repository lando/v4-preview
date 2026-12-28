import { type ServicePlan, landoServiceContainerName } from "@lando/sdk/schema";
import { containerNoProxy } from "../services/no-proxy.ts";
import { plannedDnsNameClaims } from "./dns-name-validation.ts";
import type { PlannedServiceDraft } from "./service-types.ts";

const NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"] as const;

/**
 * Keeps requests between the app's containers off the proxy its services take: adds every name a
 * service of the app answers to, and the reader's own host aliases, to the `NO_PROXY` value
 * `lando.security` planned. That runs after generated services exist, so their names count too. A
 * variable holding any other value is the author's and stays as it is.
 */
export const withAppNoProxy = (
  services: ReadonlyMap<string, ServicePlan>,
  input: {
    /** The entries `lando.security` was given for every service. */
    readonly serviceNoProxy: readonly string[];
    readonly appSlug: string;
    readonly nativeSlug?: string;
    readonly plannedServiceDrafts: readonly PlannedServiceDraft[];
  },
): ReadonlyMap<string, ServicePlan> => {
  const plannedValue = input.serviceNoProxy.join(",");
  const configs = new Map(
    input.plannedServiceDrafts.map((entry) => [entry.name, entry.draft.normalizedConfig]),
  );
  const names = [
    ...plannedDnsNameClaims(input.plannedServiceDrafts, input.appSlug).map((claim) => claim.name),
    ...[...services.keys()].flatMap((name) => [
      name,
      `${name}.${input.appSlug}.internal`,
      landoServiceContainerName(input.nativeSlug ?? input.appSlug, name),
    ]),
  ];
  return new Map(
    [...services].map(([name, service]): [string, ServicePlan] => {
      const keys = NO_PROXY_KEYS.filter((key) => service.environment[key] === plannedValue);
      if (keys.length === 0) return [name, service];
      const value = containerNoProxy([
        ...input.serviceNoProxy,
        ...names,
        ...service.hostAliases.map((alias) => alias.hostname),
        ...Object.keys(configs.get(name)?.extra_hosts ?? {}),
      ]).join(",");
      return [
        name,
        {
          ...service,
          environment: { ...service.environment, ...Object.fromEntries(keys.map((key) => [key, value])) },
        },
      ];
    }),
  );
};
