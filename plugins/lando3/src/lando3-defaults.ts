/**
 * The database logins Lando 3 ran when a file set none.
 *
 * An app's own settings name these users, passwords, and databases, and Lando 4's defaults differ, so
 * conversion writes them under whatever the app sets itself.
 */
import { DATABASE_FAMILY_ENV_KEYS, type DatabaseFamily } from "@lando/sdk/database-creds";
import { reset } from "@lando/sdk/landofile";
import { DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import { catalogTypeId } from "./catalog.ts";
import { equal } from "./layer-delta-values.ts";
import { type V4Wire, mapping } from "./lowering-contract.ts";

export interface Lando3Login {
  readonly creds: Readonly<Record<string, string>>;
  readonly environment: Readonly<Record<string, string>>;
}

const typeId = (type: unknown): string =>
  typeof type === "string" ? catalogTypeId(type.split(":")[0] ?? type) : "";
const isFamily = (id: string): id is DatabaseFamily => Object.hasOwn(DATABASE_FAMILY_ENV_KEYS, id);
const familyOf = (type: unknown): DatabaseFamily | undefined => {
  const id = typeId(type);
  return isFamily(id) ? id : undefined;
};

/** A database's default login. A recipe's own name replaced the type's defaults in the one it made. */
export const lando3Login = (family: DatabaseFamily, recipe?: string): Lando3Login | undefined => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return {
        creds: { user: recipe ?? family, password: recipe ?? family, database: recipe ?? "database" },
        environment: {},
      };
    // Lando 3 ignored any other user, and took connections without a password.
    case "postgres":
      return {
        creds: { user: "postgres", database: recipe ?? "database" },
        environment: { POSTGRES_HOST_AUTH_METHOD: "trust" },
      };
    // SQL Server refuses a recipe's name as a password, so only the type's own ever worked.
    case "mssql":
      return { creds: { password: "he11oTHERE" }, environment: {} };
    case "mongodb":
      return undefined;
    default:
      return family satisfies never;
  }
};

/** What the image's own variables already set, which Lando 4 reads as creds. */
const nativeMembers = (family: DatabaseFamily, environment: V4Wire): ReadonlySet<string> => {
  const variables: Readonly<Record<string, readonly string[]>> = DATABASE_FAMILY_ENV_KEYS[family];
  const members = Object.entries(variables).flatMap(([member, names]) =>
    names.some((name) => environment[name] !== undefined) ? [member] : [],
  );
  return new Set(family === "mssql" && members.length > 0 ? [...members, "password"] : members);
};

const under = (own: unknown, added: V4Wire, removed: V4Wire = {}): V4Wire => ({
  ...Object.fromEntries(
    Object.keys(removed)
      .filter((key) => !Object.hasOwn(added, key))
      .map((key) => [key, reset()]),
  ),
  ...added,
  ...mapping(own),
});

/** The login that replaces the one an established file holds, when conversion wrote that for another type. */
const replacedLogin = (established: V4Wire, family: DatabaseFamily) => {
  const before = familyOf(established.type);
  if (before === undefined || before === family) return undefined;
  const { database } = mapping(established.creds);
  for (const recipe of [undefined, ...(typeof database === "string" ? [database] : [])]) {
    const removed = lando3Login(before, recipe);
    const login = lando3Login(family, recipe);
    if (login !== undefined && removed !== undefined && equal(removed.creds, established.creds))
      return { login, removed };
  }
  return undefined;
};

export interface LoginContext {
  /** The recipe the Lando 3 files name, as they spell it. */
  readonly recipe: string | undefined;
  /** A service of the converted app, with the files below it. */
  readonly effective: (name: string) => V4Wire;
  /** What the Lando 4 files below hold for a service they define. */
  readonly established: (name: string) => V4Wire | undefined;
  readonly report: (kind: "generated" | "needs-review", message: string, remediation: string) => void;
}

const withDatabaseLogin = (
  name: string,
  patch: V4Wire,
  family: DatabaseFamily,
  { recipe, established, report }: LoginContext,
): V4Wire => {
  const below = established(name);
  if (below !== undefined) {
    const replaced = replacedLogin(below, family);
    if (replaced === undefined) return patch;
    const { login, removed } = replaced;
    const environment = under(patch.environment, login.environment, removed.environment);
    return {
      ...patch,
      creds: under(patch.creds, login.creds, removed.creds),
      ...(Object.keys(environment).length === 0 ? {} : { environment }),
    };
  }
  const login = lando3Login(family, name === "database" ? recipe : undefined);
  if (login === undefined) {
    report(
      "needs-review",
      `Lando 3 ran ${name} without a login. Lando 4 always gives MongoDB one.`,
      `Add the login to the app's MongoDB connection, with authSource=admin. lando info ${name} shows it, and services.${name}.creds changes it.`,
    );
    return patch;
  }
  const environment = mapping(patch.environment);
  const native = nativeMembers(family, environment);
  const creds = Object.fromEntries(
    Object.entries(login.creds).filter(
      ([member]) => !native.has(member) && !Object.hasOwn(mapping(patch.creds), member),
    ),
  );
  const isWritten = Object.keys(creds).length > 0;
  const kept = `Kept the login Lando 3 gave ${name} where this app sets none.`;
  const change = `To use another login, change services.${name}.creds.`;
  if ((family === "mysql" || family === "mariadb") && !native.has("rootPassword"))
    report(
      "needs-review",
      `${isWritten ? `${kept} ` : ""}Its root user had no password in Lando 3, and has the password ${DEFAULT_PASSWORD} in Lando 4.`,
      `If the app or a script signs in as root, give it that password.${isWritten ? ` ${change}` : ""}`,
    );
  else if (isWritten) report("generated", kept, change);
  const variables = native.has("password") ? environment : { ...login.environment, ...environment };
  return {
    ...patch,
    ...(isWritten ? { creds: under(patch.creds, creds) } : {}),
    ...(Object.keys(variables).length === 0 ? {} : { environment: variables }),
  };
};

/** Lando 3's phpMyAdmin signed in as root, so it showed every database whatever the app's own login was. */
const withAdminLogin = (patch: V4Wire, { effective, established }: LoginContext): V4Wire => {
  const hosts = patch.hosts === undefined ? ["database"] : [patch.hosts].flat();
  const names = hosts.filter((host): host is string => typeof host === "string");
  if (names.some((name) => established(name) !== undefined)) return patch;
  const passwords = names.map((name): unknown => {
    const service = effective(name);
    // Another host than the app's own still has whatever login Lando 3 used.
    if (familyOf(service.type) === undefined) return "";
    const { MYSQL_ROOT_PASSWORD, MARIADB_ROOT_PASSWORD } = mapping(service.environment);
    return MYSQL_ROOT_PASSWORD ?? MARIADB_ROOT_PASSWORD ?? DEFAULT_PASSWORD;
  });
  return { ...patch, creds: { user: "root", password: passwords[0] ?? DEFAULT_PASSWORD } };
};

/** A service's settings with the login Lando 3 ran, under what the app sets. */
export const withLando3Login = (name: string, patch: V4Wire, ctx: LoginContext): V4Wire => {
  const type = patch.type ?? ctx.effective(name).type;
  const family = familyOf(type);
  if (family !== undefined) return withDatabaseLogin(name, patch, family, ctx);
  return typeId(type) === "phpmyadmin" && ctx.established(name) === undefined
    ? withAdminLogin(patch, ctx)
    : patch;
};
