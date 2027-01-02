import type { InfoAppPage, InfoAppResult } from "@lando/sdk/app";
import type { AppPlanBase, LoadScopedLandofile, StartedService } from "@lando/sdk/schema";
import {
  browserRewrite,
  defaultHttpListeners,
  hasDefaultRoute,
  joinOpenPath,
  resolveOpenTargets,
} from "./open-targets.ts";

/** A page the Landofile names. Without `service` it follows what a plain `lando open` opens. */
export type AppPage = Omit<InfoAppPage, "url">;

export const appPages = (landofile: LoadScopedLandofile): readonly AppPage[] =>
  Object.entries(landofile.document.pages ?? {}).map(([name, page]) =>
    typeof page === "string" ? { name, path: page } : { name, service: page.service, path: page.path ?? "" },
  );

/** The service a plain `lando open` tries first, before it knows what is running. */
const defaultOpenService = (plan: AppPlanBase): string | undefined => {
  const services = Object.values(plan.services).filter(
    (service) => defaultHttpListeners(service.endpoints, service.certs !== undefined).length > 0,
  );
  return (services.find((service) => hasDefaultRoute(plan, service)) ?? services[0])?.name;
};

const pageUrl = (plan: AppPlanBase, page: AppPage, rows: readonly StartedService[]): string | undefined => {
  const [target] = resolveOpenTargets(
    plan,
    page.service === undefined ? {} : { service: page.service },
    rows,
  );
  if (target === undefined) return undefined;
  if (target.routePath !== undefined && browserRewrite(target, target.routePath) !== undefined)
    return undefined;
  return page.path === "" ? target.url : joinOpenPath(target.url, page.path);
};

/**
 * The app's pages with the URL `lando open <name>` opens now, read from service rows already
 * observed. `selected` limits them to the pages of those services.
 */
export const infoPages = (
  plan: AppPlanBase,
  landofile: LoadScopedLandofile | undefined,
  services: InfoAppResult["services"],
  selected: readonly string[],
): readonly InfoAppPage[] => {
  const pages = landofile === undefined ? [] : appPages(landofile);
  if (pages.length === 0) return [];
  const rows = services.map(
    ({ service, status, connections, routes }): StartedService => ({
      name: service,
      state: status,
      connections,
      routes,
    }),
  );
  const fallback = selected.length === 0 ? undefined : defaultOpenService(plan);
  return pages
    .filter((page) => selected.length === 0 || selected.includes(page.service ?? fallback ?? ""))
    .map((page) => {
      const url = pageUrl(plan, page, rows);
      return url === undefined ? page : { ...page, url };
    });
};
