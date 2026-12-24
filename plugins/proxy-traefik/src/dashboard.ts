import { ROUTE_PRIORITY_MAX } from "@lando/sdk/schema";
import { Effect } from "effect";

import { renderDynamicYaml } from "./dynamic-yaml.ts";
import { ENTRYPOINTS } from "./entrypoints.ts";
import { dashboardConfigFile, dynamicConfigDir } from "./proxy-paths.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { quoteRuleArgument } from "./routing.ts";
import { normalizeDefaultDomain } from "./tls.ts";

// Router-owned hostnames cannot be captured by an app route.
export const TRAEFIK_DASHBOARD_PRIORITY = ROUTE_PRIORITY_MAX + 1;

export const renderTraefikDashboardConfig = (defaultDomain: string): string => {
  const router = {
    rule: `Host(${quoteRuleArgument(`traefik.${normalizeDefaultDomain(defaultDomain)}`)})`,
    priority: TRAEFIK_DASHBOARD_PRIORITY,
    service: "api@internal",
  };
  return renderDynamicYaml({
    http: {
      routers: {
        dashboard: { ...router, entryPoints: ENTRYPOINTS.http },
        "dashboard-https": { ...router, entryPoints: ENTRYPOINTS.https, tls: {} },
      },
    },
  });
};

export const ensureDashboardFile = Effect.fn("TraefikRouter.ensureDashboardFile")(function* (
  dependencies: TraefikProxyDependencies,
  defaultDomain: string,
) {
  const file = dashboardConfigFile(dependencies.paths);
  const content = renderTraefikDashboardConfig(defaultDomain);
  if (yield* dependencies.fileSystem.exists(file)) {
    if ((yield* dependencies.fileSystem.readText(file)) === content) return;
  }
  yield* dependencies.fileSystem.mkdir(dynamicConfigDir(dependencies.paths));
  yield* dependencies.fileSystem.writeAtomic(file, content);
});
