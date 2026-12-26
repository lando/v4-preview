import { ROUTE_URL_EVIDENCE_KEY } from "@lando/container-runtime/recorded-route-urls";
import type { AppPlanBase, PublicRouteFact, ServicePlan } from "@lando/sdk/schema";
import type { RouteFacts } from "../operations/connection-url.ts";
import { routeUrlConsumers } from "../planner/route-url-validation.ts";
import type { PreparedRouteUrls } from "./route-url-bindings.ts";

/** Each route target a consumer's environment reads, with the facts it binds. */
export const boundRouteFacts = (consumer: ServicePlan): ReadonlyMap<string, ReadonlySet<PublicRouteFact>> => {
  const bound = new Map<string, Set<PublicRouteFact>>();
  for (const { service, fact } of routeUrlConsumers({ services: { [consumer.name]: consumer } }))
    bound.set(service, new Set([...(bound.get(service) ?? []), fact]));
  return bound;
};

/** The bound facts whose recorded value differs from the current one; all of them when there is none. */
export const changedRouteFacts = (
  bound: ReadonlySet<PublicRouteFact>,
  recorded: RouteFacts,
  current: RouteFacts | undefined,
): readonly PublicRouteFact[] => [...bound].filter((fact) => recorded[fact] !== current?.[fact]);

export const recordRouteUrlEvidence = <P extends AppPlanBase>(
  record: P,
  proof: PreparedRouteUrls | undefined,
): P => {
  if (proof === undefined) return record;
  const byConsumer = new Map<string, Map<string, string>>();
  for (const { consumer, service } of routeUrlConsumers(record)) {
    const url = proof.facts.get(service)?.url;
    if (url === undefined) continue;
    const evidence = byConsumer.get(consumer) ?? new Map<string, string>();
    evidence.set(service, url);
    byConsumer.set(consumer, evidence);
  }
  if (byConsumer.size === 0) return record;
  return {
    ...record,
    services: Object.fromEntries(
      Object.entries(record.services).map(([name, consumer]) => {
        const evidence = byConsumer.get(name);
        return [
          name,
          evidence === undefined
            ? consumer
            : {
                ...consumer,
                extensions: {
                  ...consumer.extensions,
                  [ROUTE_URL_EVIDENCE_KEY]: Object.fromEntries(evidence),
                },
              },
        ];
      }),
    ),
  };
};
