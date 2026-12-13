import {
  type AppPlanBase,
  type LandoCommandWarning,
  clonedServiceParent,
  compareDataSeries,
} from "@lando/sdk/schema";
import { DateTime, Effect, Option, Predicate } from "effect";

const phpMinor = /^[1-9]\d*\.(?:0|[1-9]\d*)$/u;
const isSupportDay = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const date = DateTime.make(value);
  return Option.isSome(date) && DateTime.formatIsoDateUtc(date.value) === value;
};

export const phpEolWarnings = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const today = DateTime.formatIsoDateUtc(yield* DateTime.now);
  const warnings = [];
  for (const service of Object.values(plan.services)) {
    if (!service.type.startsWith("php:") || clonedServiceParent(service) !== undefined) continue;
    const support = service.extensions["@lando/php-security-support"];
    if (!Predicate.isObject(support)) continue;
    const version = service.type.slice("php:".length);
    const eolDate = support[version];
    if (!phpMinor.test(version) || !isSupportDay(eolDate) || today <= eolDate) continue;

    let next: string | undefined;
    for (const [candidate, through] of Object.entries(support)) {
      if (!phpMinor.test(candidate) || !isSupportDay(through) || today > through) continue;
      if (compareDataSeries(candidate, version, 2) !== 1) continue;
      if (next === undefined || compareDataSeries(candidate, next, 2) === -1) next = candidate;
    }
    warnings.push({
      code: "LANDO_PHP_EOL",
      context: { service: service.name, version, eolDate },
      message: `Service ${service.name} uses PHP ${version}. Upstream security support ended on ${eolDate}. Rebuilding alone keeps this version.`,
      remediation:
        next === undefined
          ? "Check whether a newer Lando release offers a supported PHP version compatible with your app."
          : `Set services.${service.name}.type to php:${next} or a newer supported version compatible with your app, then run \`lando rebuild\`.`,
    } satisfies LandoCommandWarning);
  }
  return warnings;
});
