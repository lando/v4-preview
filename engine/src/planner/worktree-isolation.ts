import { physicalPublications } from "@lando/container-runtime/physical-publications";
import type { NormalizedRoute } from "@lando/landofile/route-normalize";
import {
  type AppPlanBase,
  BindAddress,
  type EndpointPlan,
  PortNumber,
  RouteHostname,
  canonicalBindAddress,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { suffixScratchHostname } from "../scratch-app/hostnames.ts";
import { WorkspaceId } from "../workspaces/intent.ts";
import type { PlannerIssue } from "./resolved-validation.ts";

export const WORKTREE_ISOLATION_KEY = "x-lando-worktree";
export const WORKTREE_ISOLATION_PLAN_KEY = "@lando/core/worktree-isolation";

const WorktreeIsolation = Schema.Struct({
  slug: Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)),
  hostnames: Schema.Array(RouteHostname),
  ports: Schema.Array(
    Schema.Struct({
      hostPort: PortNumber,
      bindAddress: BindAddress,
      transport: Schema.Literals(["tcp", "udp"]),
    }),
  ),
  workspace: Schema.optionalKey(WorkspaceId),
});
export type WorktreeIsolation = typeof WorktreeIsolation.Type;

/** Capture only collision coordinates; subsequent plans need no access to the source checkout. */
export const worktreeIsolation = (base: AppPlanBase, slug: string): WorktreeIsolation => {
  const { isolation: inherited } = decodeWorktreeIsolation(base.extensions[WORKTREE_ISOLATION_PLAN_KEY]);
  const currentPorts = physicalPublications(
    Object.values(base.services).flatMap(({ endpoints }) => endpoints),
  ).flatMap(({ hostPort, bindAddress, transport }) =>
    hostPort === undefined ? [] : [{ hostPort, bindAddress, transport }],
  );
  return {
    slug,
    hostnames: [
      ...new Set([
        ...(inherited?.hostnames ?? []),
        ...base.routes.map(({ hostname }) => hostname.toLowerCase()),
      ]),
    ].sort(),
    ports: [...(inherited?.ports ?? []), ...currentPorts],
  };
};

export const decodeWorktreeIsolation = (value: unknown) => {
  if (value === undefined) return { isolation: undefined, issues: [] };
  const decoded = Schema.decodeUnknownResult(WorktreeIsolation, { onExcessProperty: "error" })(value);
  if (Result.isSuccess(decoded)) return { isolation: decoded.success, issues: [] };
  const issue: PlannerIssue = {
    rule: "landofile.route",
    path: [WORKTREE_ISOLATION_KEY],
    message: "The worktree isolation marker is malformed.",
    suggestion: "Restore the managed .lando.local.yml written by `lando worktree:create`.",
  };
  return { isolation: undefined, issues: [issue] };
};

export const isolateWorktreeRoutes = (
  routes: ReadonlyMap<string, readonly NormalizedRoute[] | undefined>,
  isolation: WorktreeIsolation | undefined,
  defaultDomain: string,
) => {
  const issues: PlannerIssue[] = [];
  if (isolation === undefined || isolation.hostnames.length === 0) return { routes, issues };

  const occupied = new Set(isolation.hostnames.map((hostname) => hostname.toLowerCase()));
  const outputs = new Map<string, string>();
  const rewritten = new Map<string, readonly NormalizedRoute[] | undefined>();
  for (const [service, entries] of routes) {
    rewritten.set(
      service,
      entries?.map((route, index) => {
        const original = route.hostname.toLowerCase();
        const hostname = occupied.has(original)
          ? suffixScratchHostname(original, isolation.slug, defaultDomain)
          : original;
        const issue = (message: string) => {
          issues.push({
            rule: "landofile.route",
            path: route.source?.path ?? ["services", service, "routes", index],
            message,
            suggestion: "Give the worktree service a distinct hostname on its routes.",
          });
          return route;
        };
        if (hostname === undefined || !Schema.is(RouteHostname)(hostname))
          return issue(`Cannot suffix worktree route ${original} for service ${service} within DNS limits.`);
        if (occupied.has(hostname))
          return issue(`Worktree route ${original} for service ${service} still collides at ${hostname}.`);
        const previous = outputs.get(hostname);
        if (previous !== undefined && previous !== original)
          return issue(`Worktree routes ${original} and ${previous} both resolve to ${hostname}.`);
        outputs.set(hostname, original);
        return hostname === route.hostname ? route : { ...route, hostname };
      }),
    );
  }
  return { routes: rewritten, issues };
};

const overlappingBindAddress = (left: string, right: string): boolean =>
  left === right ||
  left === "::" ||
  right === "::" ||
  (left === "0.0.0.0" && !right.includes(":")) ||
  (right === "0.0.0.0" && !left.includes(":"));

export const isolateWorktreePorts = (
  endpoints: EndpointPlan[],
  isolation: WorktreeIsolation | undefined,
): EndpointPlan[] =>
  isolation === undefined || isolation.ports.length === 0
    ? endpoints
    : endpoints.map((endpoint) => {
        if (endpoint.kind !== "published" || endpoint.publication.hostPort === undefined) return endpoint;
        const { hostPort, ...publication } = endpoint.publication;
        const address = canonicalBindAddress(publication.bindAddress ?? "127.0.0.1");
        const transport = endpoint.protocol === "udp" ? "udp" : "tcp";
        return isolation.ports.some(
          (base) =>
            base.hostPort === hostPort &&
            base.transport === transport &&
            overlappingBindAddress(canonicalBindAddress(base.bindAddress), address),
        )
          ? { ...endpoint, publication }
          : endpoint;
      });
