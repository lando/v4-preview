import type { ExpressionNode, ExpressionTemplate } from "@lando/sdk/expressions";
import { expressionScopeMembers, expressionScopeRoots } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { ParsedPendingSite, ValidationIssuePath } from "@lando/sdk/schema";
import type { AuthoredOrigin } from "./provenance.ts";
import { pathHasPrefix } from "./validation-path.ts";

/** Names the load read, or the full environment when enumeration was required. */
export type EnvironmentDependencies =
  | { readonly _tag: "Names"; readonly names: readonly string[] }
  | { readonly _tag: "Complete" };

export interface EnvironmentRead {
  readonly name: string;
  readonly source: AuthoredOrigin;
}

const harmless = new Set([
  "USER",
  "LOGNAME",
  "HOME",
  "UID",
  "GID",
  "LANG",
  "LC_ALL",
  "TZ",
  "PWD",
  "SHELL",
  "TERM",
  "CI",
  "CI_PIPELINE_ID",
  "CI_JOB_ID",
  "CI_COMMIT_SHA",
  "GITHUB_RUN_ID",
  "GITHUB_RUN_NUMBER",
  "GITHUB_RUN_ATTEMPT",
  "GITHUB_SHA",
]);

/** The first use of each name that gives the project something from the host, or of all names at once. */
export const projectEnvironmentReads = (
  env: Readonly<Record<string, string | undefined>>,
  reads: Iterable<EnvironmentRead>,
): readonly EnvironmentRead[] => {
  const needsApproval = (name: string) =>
    !harmless.has(name) && Object.hasOwn(env, name) && env[name] !== undefined;
  const first = new Map<string, EnvironmentRead>();
  for (const read of reads) {
    if (first.has(read.name)) continue;
    if (read.name === "*" ? Object.keys(env).some(needsApproval) : needsApproval(read.name))
      first.set(read.name, read);
  }
  const any = first.get("*");
  return any === undefined ? [...first.values()] : [any];
};

export const emptyEnvironmentDependencies = (): EnvironmentDependencies => ({
  _tag: "Names",
  names: [],
});

/** Merge dependency sets; any `Complete` arm wins. */
export const unionEnvironmentDependencies = (
  ...parts: readonly EnvironmentDependencies[]
): EnvironmentDependencies => {
  const names = new Set<string>();
  for (const part of parts) {
    if (part._tag === "Complete") return { _tag: "Complete" };
    for (const name of part.names) names.add(name);
  }
  return { _tag: "Names", names: [...names].sort() };
};

export interface EnvironmentRecorder {
  /**
   * Read-only view over the captured environment. `get` / `has` /
   * `getOwnPropertyDescriptor` with a string key record that name; `ownKeys`
   * records `Complete`; mutation traps return false. Symbol keys are ignored.
   */
  readonly view: Readonly<Record<string, string | undefined>>;
  /** Template rendering uses a source-attributed view, separate from TypeScript's view. */
  viewAt(source: AuthoredOrigin): Readonly<Record<string, string | undefined>>;
  /** Snapshot of names recorded so far (or `Complete`). Does not clear. */
  dependencies(): EnvironmentDependencies;
  /** Record statically known names (unset names still count). No-op once Complete. */
  recordNames(names: Iterable<string>): void;
  /** Mark the dependency set as the complete environment. */
  recordComplete(): void;
  /** Values that read the environment, as the project wrote them. Several loads can add to one list. */
  readonly sites: ParsedPendingSite[];
  /** Load-only sites that disappear from the composed document. */
  readonly loadReads: EnvironmentRead[];
}

/**
 * Build a recorder over a captured environment snapshot.
 * `env` must already be the caller's captured copy — never live `process.env`.
 */
export const recordEnvironment = (env: Readonly<Record<string, string | undefined>>): EnvironmentRecorder => {
  const target: Record<string, string | undefined> = { ...env };
  const names = new Set<string>();
  let complete = false;

  const recordName = (key: string | symbol): void => {
    if (complete || typeof key !== "string") return;
    names.add(key);
  };

  const loadReads: EnvironmentRead[] = [];
  const makeView = (source?: AuthoredOrigin) => {
    const report = (key: string | symbol) => {
      recordName(key);
      if (source !== undefined && typeof key === "string" && Object.hasOwn(target, key)) {
        loadReads.push({ name: key, source });
      }
    };
    return new Proxy(target, {
      get(source, property, receiver) {
        report(property);
        return Reflect.get(source, property, receiver);
      },
      has(source, property) {
        report(property);
        return Reflect.has(source, property);
      },
      getOwnPropertyDescriptor(source, property) {
        report(property);
        return Reflect.getOwnPropertyDescriptor(source, property);
      },
      ownKeys(target) {
        complete = true;
        if (source !== undefined) {
          loadReads.push({ name: "*", source });
        }
        return Reflect.ownKeys(target);
      },
      set() {
        return false;
      },
      defineProperty() {
        return false;
      },
      deleteProperty() {
        return false;
      },
    });
  };

  return {
    view: makeView(),
    viewAt: makeView,
    loadReads,
    sites: [],
    dependencies: () => (complete ? { _tag: "Complete" } : { _tag: "Names", names: [...names].sort() }),
    recordNames: (next) => {
      if (complete) return;
      for (const name of next) names.add(name);
    },
    recordComplete: () => {
      complete = true;
    },
  };
};

/**
 * Record env members named by a parsed expression, including `${NAME}` shell
 * parameters. Unanalyzable members mark `Complete`. Call for every env-scoped
 * site the load parses, deferred or not.
 */
export const expressionEnvironmentNames = (ast: ExpressionTemplate | ExpressionNode): readonly string[] => {
  const members = expressionScopeMembers(ast, "env");
  if (!members.analyzable) return ["*"];
  return [
    ...members.members,
    ...("whole" in ast
      ? ast.segments.flatMap((part) => (part.kind === "ShellParamSegment" ? [part.name] : []))
      : []),
  ];
};

export const recordExpressionEnvironment = (
  recorder: EnvironmentRecorder,
  ast: ExpressionTemplate | ExpressionNode,
): readonly string[] => {
  const names = expressionEnvironmentNames(ast);
  if (names.includes("*")) recorder.recordComplete();
  else recorder.recordNames(names);
  return names;
};

/** Whether an expression shows the user's environment: `env`, or a `${NAME}` parameter. */
export const readsEnvironment = (template: ExpressionTemplate): boolean =>
  expressionScopeRoots(template).has("env") ||
  template.segments.some(({ kind }) => kind === "ShellParamSegment");

export const readsServices = (template: ExpressionTemplate): boolean =>
  expressionScopeRoots(template).has("services");

/** The strings and numbers a project writes under `services`, unless nothing there reads the environment. */
export const writtenServiceValues = (
  services: unknown,
  environmentSites: readonly ParsedPendingSite[],
): readonly string[] | undefined => {
  if (!environmentSites.some(({ path }) => path[0] === "services")) return undefined;
  const visit = (value: unknown, path: ValidationIssuePath): readonly string[] => {
    if (environmentSites.some((site) => pathHasPrefix(path, site.path))) return [];
    if (typeof value === "string" || typeof value === "number") return [String(value)];
    if (Array.isArray(value)) return value.flatMap((entry, index) => visit(entry, [...path, index]));
    return isPlainRecord(value)
      ? Object.entries(value).flatMap(([key, entry]) => visit(entry, [...path, key]))
      : [];
  };
  return visit(services, ["services"]);
};
