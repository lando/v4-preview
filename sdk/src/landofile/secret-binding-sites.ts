import { SchemaAST as AST } from "effect";
import { LandofileShape } from "../schema/landofile.ts";
import { type SecretReferenceSiteKind, getSecretReferenceSite } from "../schema/secret-site-annotation.ts";
import { type ExecutionSiteMatch, executionSiteAt } from "./execution-site-paths.ts";
import { landofilePolicyPath } from "./variant-path.ts";

type ConfigPath = readonly (string | number)[];

const expandAst = (node: AST.AST): ReadonlyArray<AST.AST> => {
  const ast = AST.toEncoded(node);
  switch (ast._tag) {
    case "Union":
      return ast.types.flatMap(expandAst);
    case "Suspend":
      return expandAst(ast.thunk());
    case "Declaration":
      return ast.typeParameters.flatMap(expandAst);
    default:
      return [ast];
  }
};

const stepSchemaChildren = (node: AST.AST, key: string | number): ReadonlyArray<AST.AST> => {
  const ast = AST.toEncoded(node);
  switch (ast._tag) {
    case "Union":
      return ast.types.flatMap((member) => stepSchemaChildren(member, key));
    case "Suspend":
      return stepSchemaChildren(ast.thunk(), key);
    case "Declaration":
      return ast.typeParameters.flatMap((parameter) => stepSchemaChildren(parameter, key));
    case "Arrays": {
      if (typeof key !== "number") return [];
      const element = ast.elements[key] ?? ast.rest[0];
      return element === undefined ? [] : [element];
    }
    case "Objects": {
      if (typeof key !== "string") return [];
      const properties = ast.propertySignatures
        .filter((property) => property.name === key)
        .map((property) => property.type);
      // Named fields take precedence over open `x-*` index signatures; index signatures stay
      // key-pattern-agnostic so an invalid sibling map key does not trigger spurious secret errors.
      return properties.length > 0 ? properties : ast.indexSignatures.map((index) => index.type);
    }
    default:
      return [];
  }
};

/**
 * Where a Landofile value admits a direct `${secret:...}` reference, derived directly from the
 * canonical `LandofileShape` schema annotations: a `binding` or `grant` site turns it into a secret
 * binding, a `lowered-command` site substitutes it when the command runs.
 */
export const secretReferenceSite = (path: ConfigPath): SecretReferenceSiteKind | undefined => {
  let nodes: ReadonlyArray<AST.AST> = [LandofileShape.ast];
  for (const segment of landofilePolicyPath(path)) {
    nodes = nodes.flatMap((node) => stepSchemaChildren(node, segment));
    if (nodes.length === 0) return undefined;
  }
  const stringLeaves = nodes
    .flatMap(expandAst)
    .filter((ast) => ast._tag === "String" || ast._tag === "TemplateLiteral");
  const [firstLeaf] = stringLeaves;
  if (firstLeaf === undefined) return undefined;
  const first = getSecretReferenceSite(firstLeaf);
  if (first === undefined) return undefined;
  return stringLeaves.every((leaf) => getSecretReferenceSite(leaf) === first) ? first : undefined;
};

/** The authored value sites where `${secret:...}` creates a binding, in documentation order. */
export const SECRET_BINDING_SITES: ReadonlyArray<{
  readonly label: string;
  readonly paths: ReadonlyArray<string>;
  readonly matches: (path: ConfigPath) => boolean;
}> = [
  {
    label: "a service `environment` value",
    paths: ["services.<name>.environment.<KEY>"],
    matches: (path) => path[0] === "services" && path[2] === "environment" && path.length === 4,
  },
  {
    label: "a database password",
    paths: ["services.<name>.creds.password", "services.<name>.creds.rootPassword"],
    matches: (path) =>
      path[0] === "services" &&
      path[2] === "creds" &&
      path.length === 4 &&
      (path[3] === "password" || path[3] === "rootPassword"),
  },
  {
    label: "the `content` of a top-level secret",
    paths: ["secrets.<name>.content"],
    matches: (path) => path[0] === "secrets" && path[2] === "content" && path.length === 3,
  },
  {
    label: "an entry of a service's `secrets` or `build.secrets` list",
    paths: [
      "services.<name>.secrets.<index>",
      "services.<name>.secrets.<index>.source",
      "services.<name>.build.secrets.<index>",
      "services.<name>.build.secrets.<index>.source",
    ],
    matches: (path) => {
      const [index, leaf, ...rest] = path.slice(path[2] === "build" ? 4 : 3);
      return (
        path[0] === "services" &&
        (path[2] === "secrets" || (path[2] === "build" && path[3] === "secrets")) &&
        typeof index === "number" &&
        (leaf === undefined || leaf === "source") &&
        rest.length === 0
      );
    },
  },
  {
    label: "a tooling `env` value",
    paths: ["tooling.<task>.env.<KEY>", "tooling.<task>.cmds.<index>.env.<KEY>", "toolingDefaults.env.<KEY>"],
    matches: (path) =>
      (path[0] === "tooling" &&
        ((path[2] === "env" && path.length === 4) ||
          (path[2] === "cmds" && typeof path[3] === "number" && path[4] === "env" && path.length === 6))) ||
      (path[0] === "toolingDefaults" && path[1] === "env" && path.length === 3),
  },
  {
    label: "a tooling var `env` value",
    paths: ["tooling.<task>.vars.<name>.env.<KEY>"],
    matches: (path) => path[0] === "tooling" && path[2] === "vars" && path[4] === "env" && path.length === 6,
  },
  {
    label: "an event step `env` value",
    paths: ["events.<event>.<index>.env.<KEY>"],
    matches: (path) =>
      path[0] === "events" && typeof path[2] === "number" && path[3] === "env" && path.length === 5,
  },
];

export const eligibleBindingPath = (path: ConfigPath): boolean => {
  const site = secretReferenceSite(path);
  return site === "binding" || site === "grant";
};

/**
 * Shell command strings Lando lowers itself when the task or step runs: the generated command
 * reads each `${secret:...}` from a per-invocation variable. argv forms stay refused.
 */
export const SECRET_LOWERED_COMMAND_SITES: ReadonlyArray<{
  readonly label: string;
  readonly paths: ReadonlyArray<string>;
  readonly matches: (match: ExecutionSiteMatch, path: ConfigPath) => boolean;
  /** The env map that reaches the command, and whether a shorthand must become an object to hold it. */
  readonly binding: (path: ConfigPath) => SecretCommandBinding;
}> = [
  {
    label: "a tooling `cmd` string or string task shorthand",
    paths: ["tooling.<task>.cmd", "tooling.<task>"],
    matches: (match) =>
      (match.site === "tooling-cmd" || match.site === "tooling-task") && match.relativePath.length === 0,
    binding: (path) => ({ env: [...path.slice(0, 2), "env"], objectForm: path.length === 2 }),
  },
  {
    label: "a tooling `cmds` step",
    paths: ["tooling.<task>.cmds.<index>", "tooling.<task>.cmds.<index>.cmd"],
    matches: ({ site, relativePath: [index, leaf, ...rest] }) =>
      site === "tooling-cmds" &&
      typeof index === "number" &&
      (leaf === undefined || leaf === "cmd") &&
      rest.length === 0,
    // A step object's own env overlays the task env; a string step reads the task env.
    binding: (path) => ({
      env: path.at(-1) === "cmd" ? [...path.slice(0, -1), "env"] : [...path.slice(0, 2), "env"],
      objectForm: false,
    }),
  },
  {
    label: "a tooling var `sh` command",
    paths: ["tooling.<task>.vars.<name>.sh"],
    matches: (match) => match.site === "tooling-var" && match.relativePath.length === 0,
    binding: (path) => ({ env: [...path.slice(0, -1), "env"], objectForm: false }),
  },
  {
    label: "an event step command",
    paths: ["events.<event>.<index>", "events.<event>.<index>.cmd", "events.<event>.<index>.defer"],
    matches: (match, path) => {
      const leaf = path.at(-1);
      return (
        match.site === "event-step" &&
        match.relativePath.length === 0 &&
        (typeof leaf === "number" || leaf === "cmd" || leaf === "defer")
      );
    },
    binding: (path) => ({ env: [...path.slice(0, 3), "env"], objectForm: path.length === 3 }),
  },
];

/** Where to bind a secret for the command at a lowered command site. */
interface SecretCommandBinding {
  readonly env: ConfigPath;
  readonly objectForm: boolean;
}

/** The env binding that reaches the command at `path`, or undefined when `path` is not a lowered command site. */
export const secretCommandBinding = (path: ConfigPath): SecretCommandBinding | undefined => {
  if (secretReferenceSite(path) !== "lowered-command") return undefined;
  const match = executionSiteAt(path);
  return match === undefined
    ? undefined
    : SECRET_LOWERED_COMMAND_SITES.find((site) => site.matches(match, path))?.binding(path);
};

const disjunction = (sites: ReadonlyArray<{ readonly label: string }>) =>
  new Intl.ListFormat("en", { type: "disjunction" }).format(
    sites.map((site) => site.label.replaceAll("`", "")),
  );

const secretSites = `${disjunction(SECRET_BINDING_SITES)}, or in the command text of ${disjunction(SECRET_LOWERED_COMMAND_SITES)}`;

/** The remediation for an expression that reads a secret at a site that admits none. */
export const SECRET_EXPRESSION_SITES_SUGGESTION = `Use a secret, or an expression that reads one, only in ${secretSites}.`;

/** The remediation for a secret reference at a site that admits none. */
export const SECRET_BINDING_SITES_SUGGESTION = `Use \${secret:...} only in ${secretSites}. Write $\${secret:...} to keep the text literal.`;
