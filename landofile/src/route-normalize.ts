import { parseRouteHostname, parseRoutePathPrefix, parseRouteShorthand } from "@lando/sdk/landofile";
import {
  PortNumber,
  type RouteFilter,
  type RouteInput,
  type RouteObjectInput,
  type ValidationIssue,
  type ValidationIssuePath,
  type ValidationIssueSource,
  formatValidationIssuePath,
  routeHostnameUrlProblem,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

export { parseRouteShorthand } from "@lando/sdk/landofile";

export interface NormalizedRoute {
  readonly source?: {
    readonly path: ValidationIssuePath;
    readonly file?: string;
    readonly provenance?: ValidationIssueSource;
  };
  readonly hostname: string;
  readonly scheme?: "http" | "https" | "both";
  readonly endpoint?: string | number;
  readonly pathPrefix?: string;
  readonly filters: ReadonlyArray<RouteFilter>;
}

type RouteContext = {
  readonly path: ValidationIssuePath;
  readonly file?: string;
  readonly provenance?: ValidationIssueSource;
};

const routeSource = (ctx: RouteContext) => ({
  path: ctx.path,
  ...(ctx.file === undefined ? {} : { file: ctx.file }),
  ...(ctx.provenance === undefined ? {} : { provenance: ctx.provenance }),
});

const objectFieldErrors = (route: RouteObjectInput, ctx: RouteContext): ReadonlyArray<ValidationIssue> => {
  const keyPath = formatValidationIssuePath(ctx.path);
  const hostname = parseRouteHostname(route.hostname);
  const pathPrefix = route.pathPrefix === undefined ? undefined : parseRoutePathPrefix(route.pathPrefix);
  const urlProblem = Result.isSuccess(hostname) ? routeHostnameUrlProblem(route.hostname) : undefined;
  return [
    ...(Result.isFailure(hostname)
      ? [
          {
            path: [...ctx.path, "hostname"],
            message: hostname.failure,
            suggestion: `Set ${keyPath}.hostname to the host pattern only, such as app.lndo.site; put a scheme, port, or path in scheme, endpoint, or pathPrefix, or write the route as hostname[:port][/pathPrefix] shorthand.`,
          },
        ]
      : []),
    ...(urlProblem === undefined
      ? []
      : [
          { path: [...ctx.path, "hostname"], message: urlProblem.message, suggestion: urlProblem.suggestion },
        ]),
    ...(pathPrefix !== undefined && Result.isFailure(pathPrefix)
      ? [
          {
            path: [...ctx.path, "pathPrefix"],
            message: pathPrefix.failure,
            suggestion: `Correct ${keyPath}.pathPrefix to begin with / and contain no whitespace, query string, or fragment.`,
          },
        ]
      : []),
    ...(typeof route.endpoint === "number" && !Schema.is(PortNumber)(route.endpoint)
      ? [
          {
            path: [...ctx.path, "endpoint"],
            message: "A numeric route endpoint must be an integer from 1 to 65535.",
            suggestion: `Set ${keyPath}.endpoint to a valid container port or an endpoint name.`,
          },
        ]
      : []),
  ];
};

export const normalizeRoute = (
  route: RouteInput,
  ctx: RouteContext,
): Result.Result<NormalizedRoute, ReadonlyArray<ValidationIssue>> => {
  const source = routeSource(ctx);
  if (typeof route !== "string") {
    const errors = objectFieldErrors(route, ctx);
    if (errors.length > 0) return Result.fail(errors);
    return Result.succeed({
      hostname: route.hostname,
      source,
      ...(route.scheme === undefined ? {} : { scheme: route.scheme }),
      ...(route.endpoint === undefined ? {} : { endpoint: route.endpoint }),
      ...(route.pathPrefix === undefined ? {} : { pathPrefix: route.pathPrefix }),
      filters: route.filters ?? [],
    });
  }
  return Result.match(parseRouteShorthand(route), {
    onSuccess: (normalized) => {
      const urlProblem = routeHostnameUrlProblem(normalized.hostname);
      return urlProblem === undefined
        ? Result.succeed({ ...normalized, filters: [], source })
        : Result.fail([{ path: ctx.path, message: urlProblem.message, suggestion: urlProblem.suggestion }]);
    },
    onFailure: (message) =>
      Result.fail([
        {
          path: ctx.path,
          message,
          suggestion: `Correct ${formatValidationIssuePath(ctx.path)} using hostname[:port][/pathPrefix]. ${message}`,
        },
      ]),
  });
};
