import type { ServicePlan } from "@lando/sdk/schema";

export type HostAliasMap = Readonly<Record<string, string | ReadonlyArray<string>>>;

export const realizeHostAliases = (
  planned: ServicePlan["hostAliases"],
  authored: HostAliasMap = {},
): HostAliasMap => {
  const hosts = new Map<string, string | ReadonlyArray<string>>();
  const plannedNames = new Set(planned.map(({ hostname }) => hostname.toLowerCase()));
  for (const { hostname, ip } of planned) {
    const addresses = hosts.get(hostname);
    hosts.set(
      hostname,
      addresses === undefined ? ip : typeof addresses === "string" ? [addresses, ip] : [...addresses, ip],
    );
  }
  for (const [hostname, addresses] of Object.entries(authored)) {
    if (plannedNames.has(hostname.toLowerCase())) continue;
    if (typeof addresses === "string" || addresses.length > 0) hosts.set(hostname, addresses);
  }
  return Object.fromEntries(hosts);
};

export const extraHostEntries = (hosts: HostAliasMap | undefined): ReadonlyArray<string> | undefined => {
  const entries = Object.entries(hosts ?? {}).flatMap(([hostname, addresses]) =>
    (typeof addresses === "string" ? [addresses] : addresses).map((ip) => `${hostname}:${ip}`),
  );
  return entries.length === 0 ? undefined : entries;
};
