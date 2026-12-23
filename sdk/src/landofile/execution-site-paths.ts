import { SchemaAST as AST, Schema } from "effect";
import type { ExpressionTemplate } from "../expressions/ast.ts";
import type { CommandShell } from "../expressions/cause-text.ts";
import { expressionScopeMembers } from "../expressions/scopes.ts";
import { PUBLIC_ROUTE_FACTS } from "../schema/environment-value.ts";
import { ExecutionSite, getExecutionSite } from "../schema/execution-site.ts";
import { LandofileShape } from "../schema/landofile.ts";
import { ValidationIssuePath } from "../schema/validation-issue.ts";
import { childAsts } from "./directive-paths.ts";
import { landofilePolicyPath } from "./variant-path.ts";

export const ExecutionSiteMatch = Schema.Struct({
  site: ExecutionSite.annotate({
    description: "Execution semantics of the matched string.",
  }),
  relativePath: ValidationIssuePath.annotate({
    description: "Path within the matched execution site, empty for the site itself.",
  }),
}).annotate({
  identifier: "ExecutionSiteMatch",
  title: "Execution Site Match",
  description: "Execution semantics and relative path resolved for an authored Landofile string.",
});
export type ExecutionSiteMatch = typeof ExecutionSiteMatch.Type;

interface Candidate {
  readonly ast: AST.AST;
  readonly match: { readonly site: ExecutionSite; readonly index: number } | undefined;
}

const branches = (candidate: Candidate, index: number): ReadonlyArray<Candidate> => {
  const ast = AST.toEncoded(candidate.ast);
  const site = getExecutionSite(ast) ?? getExecutionSite(candidate.ast);
  const match = site === undefined ? candidate.match : { site, index };
  const next = (node: AST.AST) => branches({ ast: node, match }, index);
  switch (ast._tag) {
    case "Union":
      return ast.types.flatMap(next);
    case "Suspend":
      return next(ast.thunk());
    case "Declaration":
      return ast.typeParameters.flatMap(next);
    default:
      return [{ ast, match }];
  }
};

export const executionSiteAt = (authored: ReadonlyArray<string | number>): ExecutionSiteMatch | undefined => {
  const path = landofilePolicyPath(authored);
  let candidates = branches({ ast: LandofileShape.ast, match: undefined }, -1);
  for (const [index, key] of path.entries()) {
    candidates = candidates.flatMap((candidate) =>
      childAsts(candidate.ast, key).flatMap((ast) => branches({ ast, match: candidate.match }, index)),
    );
  }
  const strings = candidates.filter(
    ({ ast }) => ast._tag === "String" || (ast._tag === "Literal" && typeof ast.literal === "string"),
  );
  const match = strings[0]?.match;
  if (
    match === undefined ||
    strings.some((candidate) => candidate.match?.site !== match.site || candidate.match.index !== match.index)
  )
    return undefined;
  return { site: match.site, relativePath: path.slice(match.index + 1) };
};

type ScalarKind = "string" | "number" | "boolean";

const scalarKinds = (node: AST.AST): ReadonlyArray<ScalarKind> => {
  const ast = AST.toEncoded(node);
  switch (ast._tag) {
    case "Union":
      return ast.types.flatMap(scalarKinds);
    case "Suspend":
      return scalarKinds(ast.thunk());
    case "Declaration":
      return ast.typeParameters.flatMap(scalarKinds);
    case "String":
    case "TemplateLiteral":
      return ["string"];
    case "Number":
      return ["number"];
    case "Boolean":
      return ["boolean"];
    case "Literal": {
      const kind = typeof ast.literal;
      return kind === "string" || kind === "number" || kind === "boolean" ? [kind] : [];
    }
    default:
      return [];
  }
};

/** The scalar kinds the canonical Landofile accepts at `path`. */
export const scalarKindsAt = (path: ReadonlyArray<string | number>): ReadonlySet<ScalarKind> =>
  new Set(
    landofilePolicyPath(path)
      .reduce<ReadonlyArray<AST.AST>>(
        (candidates, key) => candidates.flatMap((candidate) => childAsts(candidate, key)),
        [LandofileShape.ast],
      )
      .flatMap(scalarKinds),
  );

/** Scopes an executable tooling or event position reads when the task or step runs, never at load. */
export const INVOCATION_SCOPES = ["event", "vars", "item", "key", "flags", "args", "raw", "task"] as const;

/** Only executable declaration positions can retain invocation-time expressions. */
export const executableExpressionPath = (path: readonly (string | number)[]): boolean => {
  const [root, name, field] = path;
  if (root === "events") return typeof name === "string" && typeof field === "number";
  if (root === "toolingIncludes" || root === "includes") return field === "vars";
  if (root !== "tooling" && root !== "toolingDefaults") return false;
  const key = root === "tooling" ? field : name;
  return (
    key === undefined || ["cmd", "cmds", "service", "dir", "user", "env", "vars", "if"].includes(String(key))
  );
};

/** Which shell, if any, reads a command written at `path`. */
export const commandShellAt = (path: readonly (string | number)[]): CommandShell | undefined => {
  const [root, name, field, index, leaf] = path;
  if (typeof name !== "string") return undefined;
  if (root === "tooling")
    return (field === "cmd" && index === undefined) ||
      (field === "cmds" && typeof index === "number" && (leaf === undefined || leaf === "cmd"))
      ? "host-or-service"
      : undefined;
  if (root === "events" && typeof field === "number")
    return index === undefined || index === "cmd" || index === "defer" ? "host-or-service" : undefined;
  if (root !== "services") return undefined;
  if ((field === "readiness" || field === "healthcheck") && index === "command" && leaf === undefined)
    return "host-or-service";
  return (field === "command" || field === "readiness" || field === "healthcheck") && index === undefined
    ? "service"
    : undefined;
};

/** Fields a derived service (`from`) may declare besides `x-*` metadata; everything else comes from its parent. */
export const DERIVED_SERVICE_FIELDS: ReadonlySet<string> = new Set([
  "from",
  "command",
  "restart",
  "stop_signal",
  "stop_grace_period",
  "api",
]);

/** An `includes.<index>` or `toolingIncludes.<name>` entry. */
export const includeEntryPath = (path: readonly (string | number)[]): boolean =>
  path.length === 2 &&
  ((path[0] === "includes" && typeof path[1] === "number") ||
    (path[0] === "toolingIncludes" && typeof path[1] === "string"));

/** A list-form `services.<name>.extra_hosts.<index>` entry. */
export const extraHostListPath = (path: readonly (string | number)[]): boolean =>
  path.length === 4 && path[0] === "services" && path[2] === "extra_hosts" && typeof path[3] === "number";

export const isServiceEnvironmentValuePath = (path: readonly (string | number)[]): boolean =>
  path.length === 4 &&
  path[0] === "services" &&
  typeof path[1] === "string" &&
  path[2] === "environment" &&
  typeof path[3] === "string";

/** A `services.<name>.dotenv.values.<KEY>` destination, which takes literal text only. */
export const isServiceDotenvValuePath = (path: readonly (string | number)[]): boolean =>
  path.length === 5 &&
  path[0] === "services" &&
  typeof path[1] === "string" &&
  path[2] === "dotenv" &&
  path[3] === "values" &&
  typeof path[4] === "string";

const SELF_ROUTE_FACTS: ReadonlySet<string> = new Set(PUBLIC_ROUTE_FACTS);

/**
 * How an expression reads its own service: `route-fact` when a map-form environment value reads
 * only `service.url`, `service.hostname`, `service.origin`, `service.publicPort`, or `service.scheme`;
 * `supported` when it reads the direct `service.port` at a site that has one (an environment
 * value may mix it with route facts).
 */
export const servicePortExpression = (
  template: ExpressionTemplate,
  authored: ReadonlyArray<string | number>,
) => {
  const path = landofilePolicyPath(authored);
  const environment = isServiceEnvironmentValuePath(path);
  if (environment) {
    const self = expressionScopeMembers(template, "service");
    if (
      (self.members.size > 0 && [...self.members].every((member) => SELF_ROUTE_FACTS.has(member))) ||
      (!self.analyzable && self.members.size === 0)
    )
      return "route-fact";
  }
  const self = expressionScopeMembers(template, "service", "direct-property");
  if (!self.analyzable) return "unsupported-member";
  if (self.members.size === 0) return "absent";
  const members = environment
    ? [...self.members].filter((member) => !SELF_ROUTE_FACTS.has(member))
    : [...self.members];
  if (members.length !== 1 || members[0] !== "port") return "unsupported-member";
  if (path[0] !== "services") return "unsupported-site";
  if (isServiceEnvironmentValuePath(path)) return "supported";
  const match = executionSiteAt(path);
  if (
    match?.site === "service-command" ||
    match?.site === "service-entrypoint" ||
    match?.site === "service-extra-args"
  )
    return "supported";
  if (match?.site !== "healthcheck") return "unsupported-site";
  const [field, index] = match.relativePath;
  // Compose reserves the first test element for its probe mode marker.
  if (field === "test") return index === 0 ? "unsupported-site" : "supported";
  return field === undefined || typeof field === "number" || field === "command"
    ? "supported"
    : "unsupported-site";
};
