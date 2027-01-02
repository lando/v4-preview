import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import type { InfoAppPage, InfoAppResult } from "@lando/sdk/app";
import type { AppPlanBase, PagePlan, StartedService } from "@lando/sdk/schema";
import { REDACTED } from "@lando/sdk/secrets";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import {
  browserRewrite,
  defaultHttpListeners,
  hasDefaultRoute,
  hiddenPathUrl,
  joinOpenPath,
  pathHoldsSecret,
  resolveOpenTargets,
} from "./open-targets.ts";

/** The service a plain `lando open` tries first, before it knows what is running. */
const defaultOpenService = (plan: AppPlanBase): string | undefined => {
  const services = Object.values(plan.services).filter(
    (service) => defaultHttpListeners(service.endpoints, service.certs !== undefined).length > 0,
  );
  return (services.find((service) => hasDefaultRoute(plan, service)) ?? services[0])?.name;
};

const pageTarget = (plan: AppPlanBase, page: PagePlan, rows: readonly StartedService[]) => {
  const [target] = resolveOpenTargets(
    plan,
    page.service === undefined ? {} : { service: page.service },
    rows,
  );
  if (target?.routePath !== undefined && browserRewrite(target, target.routePath) !== undefined)
    return undefined;
  return target?.url;
};

const secretsRedactor = Effect.gen(function* () {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const options = { hostEnv: yield* HostEnvironment };
  return Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets", options)
    : createStandaloneRedactor("secrets", options);
});

/**
 * The plan's pages with the URL `lando open <name>` opens now, read from service rows already
 * observed. `selected` limits them to the pages of those services.
 */
export const infoPages = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  services: InfoAppResult["services"],
  selected: readonly string[],
): Effect.fn.Return<readonly InfoAppPage[]> {
  const fallback = selected.length === 0 ? undefined : defaultOpenService(plan);
  const pages = (plan.pages ?? []).filter(
    (page) => selected.length === 0 || selected.includes(page.service ?? fallback ?? ""),
  );
  if (pages.length === 0) return [];
  const rows = services.map(
    ({ service, status, connections, routes }): StartedService => ({
      name: service,
      state: status,
      connections,
      routes,
    }),
  );
  const redactor = yield* secretsRedactor;
  return pages.map((page) => {
    const target = pageTarget(plan, page, rows);
    const url = target === undefined || page.path === "" ? target : joinOpenPath(target, page.path);
    if (page.path === "" || !pathHoldsSecret(redactor, page.path, url === undefined ? [] : [url]))
      return url === undefined ? page : { ...page, url };
    return { ...page, path: REDACTED, ...(url === undefined ? {} : { url: hiddenPathUrl(url) }) };
  });
});
