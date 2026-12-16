import type { ExpressionTemplate } from "../expressions/ast.ts";
import { expressionScopeMembers } from "../expressions/scopes.ts";
import { PUBLIC_ROUTE_FACTS, type PublicRouteFact } from "../schema/environment-value.ts";
import { isServiceEnvironmentValuePath } from "./execution-site-paths.ts";
import {
  type ServiceUrlReadRefusal,
  isPublicRouteFact,
  isServiceUrlInvocationPath,
  serviceUrlReads,
} from "./service-url-reads.ts";

export const ROUTE_URL_SITE_REMEDIATION = `Read a public route fact with {{ services.<name>.<fact> }} (${PUBLIC_ROUTE_FACTS.join(", ")}) in a tooling command, cmds step, env value, or var, or in an event step's cmd, defer, env, or if, where Lando resolves it when the step runs. A service's map-form environment also accepts these facts as {{ service.<fact> }}. Placement fields (service, user, dir), Lando command inputs, and include conditions cannot read them.`;

const selfRemediation = (fact: string) =>
  `{{ service.${fact} }} is only available in a service's map-form environment. Name the service instead: {{ services.<name>.${fact} }}.`;

const literalServiceRemediation = (fact: PublicRouteFact) =>
  `Name the service literally, for example {{ services.web.${fact} }}.`;

const refusalText: Record<
  Exclude<ServiceUrlReadRefusal, "computed-service">,
  { readonly message: string; readonly suggestion: string }
> = {
  "computed-member": {
    message: "A services read with a computed member",
    suggestion: "Name the member literally, for example {{ services.web.url }}.",
  },
  "whole-service": {
    message: "A read of a whole services entry",
    suggestion: `Read one published fact: {{ services.web.<fact> }} (${PUBLIC_ROUTE_FACTS.join(", ")}), {{ services.web.port }}, or {{ services.web.creds.user }}.`,
  },
};

export const routeReadRefusal = (
  template: ExpressionTemplate,
  path: readonly (string | number)[],
): { readonly message: string; readonly suggestion: string } | undefined => {
  if (isServiceEnvironmentValuePath(path)) return undefined;
  const where = path.join(".");
  const self = [...expressionScopeMembers(template, "service").members].find(isPublicRouteFact);
  if (self !== undefined)
    return { message: `service.${self} is not supported at ${where}.`, suggestion: selfRemediation(self) };
  const reads = serviceUrlReads(template);
  if (isServiceUrlInvocationPath(path)) {
    if (reads.refusal === undefined) return undefined;
    if (reads.refusal === "computed-service")
      return {
        message: `A services read with a computed service name is not supported at ${where}.`,
        suggestion: literalServiceRemediation(reads.fact),
      };
    const text = refusalText[reads.refusal];
    return { message: `${text.message} is not supported at ${where}.`, suggestion: text.suggestion };
  }
  const [named] = reads.services;
  if (named !== undefined) {
    const [service, facts] = named;
    return {
      message: `services.${service}.${[...facts][0] ?? "url"} is not supported at ${where}.`,
      suggestion: ROUTE_URL_SITE_REMEDIATION,
    };
  }
  return reads.refusal === "computed-service"
    ? {
        message: `A services route-fact read with a computed service name is not supported at ${where}.`,
        suggestion: `${ROUTE_URL_SITE_REMEDIATION} ${literalServiceRemediation(reads.fact)}`,
      }
    : undefined;
};
