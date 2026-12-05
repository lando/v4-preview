import { isPlainRecord } from "@lando/sdk/landofile";

export const projectHistoricalAppliedPlan = (raw: Readonly<Record<string, unknown>>) => {
  // Historical events are invocation intent, not part of the realized plan.
  const { events: _events, primaryService: _primaryService, ...plan } = raw;
  if (!isPlainRecord(plan.services)) return plan;
  const claims: string[] = [];
  const services = Object.fromEntries(
    Object.entries(plan.services).map(([name, service]) => {
      if (!isPlainRecord(service)) return [name, service];
      const { primary, ...recorded } = service;
      if (primary === true) claims.push(name);
      return [name, recorded];
    }),
  );
  const [primaryService] = claims;
  return {
    ...plan,
    services,
    ...(claims.length === 1 ? { primaryService } : {}),
  };
};
