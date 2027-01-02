import { compiledValueError, consumeSites } from "@lando/landofile/compiled-sites";
import { provenanceOf } from "@lando/landofile/provenance";
import { PLAN_SERVICE_EXPRESSION_SCOPES } from "@lando/landofile/recipe-expressions";
import type { InfoAppPage, InfoAppResult } from "@lando/sdk/app";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type AppPlanBase,
  LandofileShape,
  type LoadScopedLandofile,
  type StartedService,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { loadedScopeContext } from "../planner/landofile-scopes.ts";
import {
  browserRewrite,
  defaultHttpListeners,
  hasDefaultRoute,
  joinOpenPath,
  resolveOpenTargets,
} from "./open-targets.ts";

/** A page the Landofile names. Without `service` it follows what a plain `lando open` opens. */
export type AppPage = Omit<InfoAppPage, "url">;

const decodePages = Schema.decodeUnknownEffect(LandofileShape);

/** The Landofile's pages. A plan never carries them, so expressions that wait for one end here. */
export const appPages = Effect.fnUntraced(function* (landofile: LoadScopedLandofile, plan: AppPlanBase) {
  const { pages } = landofile.document;
  const pendingSites = landofile.pendingSites.filter(({ path }) => path[0] === "pages");
  const resolved =
    pendingSites.length === 0
      ? pages
      : yield* Effect.fromResult(
          consumeSites({
            document: { pages },
            pendingSites,
            context: loadedScopeContext(landofile, { plan }),
            scopes: PLAN_SERVICE_EXPRESSION_SCOPES,
            renderText: true,
          }),
        ).pipe(
          Effect.flatMap(({ document }) =>
            decodePages(document).pipe(
              mapFailures((cause) =>
                compiledValueError(cause, {
                  filePath: provenanceOf(landofile)?.landofilePath ?? landofile.context.appRoot,
                  value: document,
                  pendingSites,
                }),
              ),
            ),
          ),
          Effect.map((document) => document.pages),
        );
  return Object.entries(resolved ?? {}).map(
    ([name, page]): AppPage =>
      typeof page === "string"
        ? { name, path: page }
        : { name, service: page.service, path: page.path ?? "" },
  );
});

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
export const infoPages = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  landofile: LoadScopedLandofile | undefined,
  services: InfoAppResult["services"],
  selected: readonly string[],
): Effect.fn.Return<readonly InfoAppPage[]> {
  if (landofile?.document.pages === undefined) return [];
  const pages = yield* appPages(landofile, plan).pipe(Effect.catch(() => Effect.succeed([])));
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
});
