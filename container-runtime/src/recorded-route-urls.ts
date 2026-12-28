import {
  type AppPlanBase,
  type EnvironmentValue,
  type PublicRouteFact,
  type RouteText,
  type ServicePlan,
  encodeUriComponent,
  routeUrlPartFact,
} from "@lando/sdk/schema";
import { Predicate, Result } from "effect";

type RouteFacts = Readonly<Record<PublicRouteFact, string>>;

export const isRouteText = (value: EnvironmentValue): value is RouteText =>
  typeof value !== "string" && value._tag === "RouteText";

/** Records in an applied service the URL it was started with for each service whose route it reads. */
export const ROUTE_URL_EVIDENCE_KEY = "@lando/engine/realized-route-urls";

/** A route URL: scheme, a hostname with no port separator, an optional port, then the path. */
const RECORDED_URL = /^(https?):\/\/([^/:]+)(?::(\d+))?(\/.*)?$/u;

/**
 * The route facts a consumer was started with for a target, projected from the URL recorded as
 * evidence. Every other fact is a pure function of that URL, so the evidence stays URL-only;
 * the projection splits it by hand, never through `new URL()`, which rewrites or rejects hostnames
 * routes admit. Undefined when the consumer has no evidence for the target.
 */
export const recordedRouteFacts = (consumer: ServicePlan, target: string): RouteFacts | undefined => {
  const evidence = consumer.extensions[ROUTE_URL_EVIDENCE_KEY];
  if (!Predicate.isObject(evidence) || !Object.hasOwn(evidence, target)) return undefined;
  const url = evidence[target];
  const match = typeof url === "string" ? RECORDED_URL.exec(url) : null;
  if (match === null) return undefined;
  const [recordedUrl, scheme, hostname, port] = match;
  if (scheme === undefined || hostname === undefined) return undefined;
  return {
    url: recordedUrl,
    hostname,
    origin: `${scheme}://${hostname}${port === undefined ? "" : `:${port}`}`,
    publicPort: port ?? (scheme === "https" ? "443" : "80"),
    scheme,
  };
};

/** The text a container gets for a route value, or the first service whose route facts are not known. */
export const lowerRouteText = (
  { parts }: RouteText,
  factsOf: (service: string) => RouteFacts | undefined,
): Result.Result<string, string> => {
  let text = "";
  for (const part of parts) {
    if (typeof part === "string") {
      text += part;
      continue;
    }
    const fact = factsOf(part.service)?.[routeUrlPartFact(part)];
    if (fact === undefined) return Result.fail(part.service);
    text += part.encoding === "raw" ? fact : encodeUriComponent(fact);
  }
  return Result.succeed(text);
};

/** `plan` with the route values its services were last started with. One without a record stays open. */
export const withRecordedRouteUrls = <P extends AppPlanBase>(plan: P, applied: AppPlanBase): P => ({
  ...plan,
  services: Object.fromEntries(
    Object.entries(plan.services).map(([name, service]) => {
      const recorded = applied.services[service.name];
      if (recorded === undefined || !Object.values(service.environment).some(isRouteText))
        return [name, service];
      const lowered = Object.entries(service.environment).map(([key, value]) => [
        key,
        isRouteText(value)
          ? Result.getOrElse(
              lowerRouteText(value, (target) => recordedRouteFacts(recorded, target)),
              () => value,
            )
          : value,
      ]);
      return [name, { ...service, environment: Object.fromEntries(lowered) }];
    }),
  ),
});
