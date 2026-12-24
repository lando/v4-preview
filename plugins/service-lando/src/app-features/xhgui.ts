import { ServiceFeatureError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
import { Effect } from "effect";

import { PHP_XHPROF_URL_ENV } from "../services/_xhprof-collector.ts";
import { PHP_FEATURE_ID } from "../services/php-feature.ts";
import { XHGUI_FEATURE_ID, XHGUI_LISTENER } from "../services/xhgui.ts";

/** Tells every PHP service with `xhprof: true` where to send its profiles. */
export const xhguiWireFeature: AppFeatureDefinition = {
  id: "service-lando.xhgui.wire",
  priority: 100,
  // Not triggered by XHGui, so that a profiled app without one is an error. Naming PHP as the trigger
  // would form a cycle with the other features that write PHP services.
  activatedBy: { services: {} },
  mutates: { hasFeature: [PHP_FEATURE_ID] },
  apply: Effect.fn("XhguiWireFeature.apply")(function* (ctx) {
    const profiled = ctx.selected
      .filter(
        ({ featureIds, normalizedConfig }) =>
          featureIds.includes(PHP_FEATURE_ID) && normalizedConfig.xhprof === true,
      )
      .map(({ serviceName }) => serviceName);
    if (profiled.length === 0) return;
    const [xhgui, ...others] = ctx.selected.filter(({ featureIds }) => featureIds.includes(XHGUI_FEATURE_ID));
    if (xhgui === undefined || others.length > 0) {
      const found = [xhgui, ...others].flatMap((service) =>
        service === undefined ? [] : [service.serviceName],
      );
      const [message, remediation] =
        xhgui === undefined
          ? [
              "xhprof: true needs an XHGui service to send profiles to, and this app has none.",
              "Add one under services: in your Landofile, with any name:\n  xhgui:\n    type: xhgui",
            ]
          : [
              `xhprof: true cannot choose between this app's XHGui services: ${found.join(", ")}.`,
              "Keep one of them. One XHGui service shows the profiles of every PHP service in the app.",
            ];
      return yield* new ServiceFeatureError({
        feature: ctx.featureId,
        ...(profiled.length === 1 ? { service: profiled[0] } : {}),
        message,
        remediation,
        issues: profiled.map((name) => ({ path: ["services", name, "xhprof"], message })),
      });
    }
    const port = xhgui.normalizedConfig.port ?? XHGUI_LISTENER.port;
    ctx.forEachMutable((php) => {
      if (!profiled.includes(php.service.serviceName)) return;
      php.addEnv(PHP_XHPROF_URL_ENV, `http://${xhgui.serviceName}:${port}`);
      // Not required: a site must start and serve when XHGui does not.
      php.addDependency({
        service: ServiceName.make(xhgui.serviceName),
        condition: "service_started",
        required: false,
      });
    });
  }),
};
