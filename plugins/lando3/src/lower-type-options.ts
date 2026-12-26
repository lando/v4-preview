import { type ConfigTranslateDiagnostic, canonicalImageReference } from "@lando/sdk/schema";
import { type ClaimCursor, serviceCursor } from "./claims.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  asStringArray,
  hasPlainObjectPrototype,
  isInheritedServiceOverlay,
} from "./lowering-contract.ts";
import { droppedServiceKey, rewrittenServiceKey, unsupportedServiceKey } from "./service-diagnostics.ts";
import { lando3Webroot } from "./unmounted-app.ts";

type MysqlRuntime = {
  /** Lando 4 refuses `cnf` on any other image, whose option files it cannot know. */
  readonly official: boolean;
  /** How the release treats mysql_native_password; `undefined` when the image does not say which release runs. */
  readonly nativePassword: "default-option" | "opt-in" | "removed" | undefined;
};

const nativePasswordSupport = (version: string | undefined): MysqlRuntime["nativePassword"] => {
  const [, major, minor] = /^(\d+)(?:\.(\d+))?(?:[.-]|$)/u.exec(version ?? "") ?? [];
  if (major === undefined) return undefined;
  if (Number(major) !== 8) return Number(major) < 8 ? "default-option" : "removed";
  if (minor === undefined) return undefined;
  return Number(minor) < 4 ? "default-option" : "opt-in";
};

/** The MySQL release the converted service runs: its image wins over its type. */
const mysqlRuntime = (
  authored: Record<string, unknown>,
  { inherited }: ServiceLoweringContext,
  typeVersion: string | undefined,
): MysqlRuntime => {
  const overrides = hasPlainObjectPrototype(authored.overrides) ? authored.overrides : {};
  const image = overrides.image ?? inherited?.image;
  const builds =
    overrides.build !== undefined ||
    (hasPlainObjectPrototype(inherited?.build) && Object.hasOwn(inherited.build, "context"));
  if (builds) return { official: false, nativePassword: undefined };
  if (image === undefined) return { official: true, nativePassword: nativePasswordSupport(typeVersion) };
  const [, tag] =
    typeof image === "string"
      ? (/^docker\.io\/library\/mysql[:@]([^/]+)$/u.exec(canonicalImageReference(image)) ?? [])
      : [];
  return { official: tag !== undefined, nativePassword: nativePasswordSupport(tag) };
};

const lowerMysqlAuthentication = (
  plugin: string,
  runtime: MysqlRuntime,
  cursor: ClaimCursor,
): { readonly patch: Record<string, unknown>; readonly diagnostic: ConfigTranslateDiagnostic } => {
  const path = ["authentication"];
  const { nativePassword } = runtime;
  if (nativePassword === "opt-in" || nativePassword === "removed") {
    if (plugin === "caching_sha2_password")
      return {
        patch: {},
        diagnostic: cursor.dropTree(
          path,
          "caching_sha2_password is already the default on this MySQL version, so authentication has no effect.",
          "Remove authentication; nothing replaces it.",
        ),
      };
    if (plugin !== "mysql_native_password")
      return {
        patch: {},
        diagnostic: cursor.rejectTree(
          path,
          `MySQL 8.4 and later have no option that makes ${plugin} the default, so authentication was left out.`,
          `Create the accounts that need it with CREATE USER ... IDENTIFIED WITH ${plugin}, or keep the default, caching_sha2_password.`,
        ),
      };
    return nativePassword === "opt-in"
      ? {
          patch: { cnf: { mysql_native_password: true } },
          diagnostic: cursor.rewriteTree(
            path,
            "authentication becomes the mysql_native_password server option under cnf. It lets accounts that use that plugin log in on MySQL 8.4. It does not make it the default: new accounts, including the one Lando creates, use caching_sha2_password.",
            "Use a client that supports caching_sha2_password. For one that does not, run ALTER USER ... IDENTIFIED WITH mysql_native_password BY '<password>' on its account. MySQL 9 removes the plugin.",
          ),
        }
      : {
          patch: {},
          diagnostic: cursor.dropTree(
            path,
            "MySQL 9 removed the mysql_native_password plugin, so authentication was left out. Accounts use caching_sha2_password.",
            "Use a client that supports caching_sha2_password, or set type: mysql:8.4, which still has the plugin.",
          ),
        };
  }
  // The server skips a loose_ option it does not know, so an unknown version still starts.
  const option =
    nativePassword === undefined ? "loose_default_authentication_plugin" : "default_authentication_plugin";
  const unknown =
    nativePassword === undefined
      ? " Conversion cannot tell which MySQL version this service runs; 8.4 and later ignore the option."
      : "";
  if (runtime.official)
    return {
      patch: { cnf: { [option]: plugin } },
      diagnostic: cursor.rewriteTree(
        path,
        `authentication becomes the ${option} server option under cnf.${unknown}`,
        "Review cnf before starting the database.",
      ),
    };
  const directive = `${option}=${plugin}`;
  const run = `mkdir -p /etc/mysql/conf.d && printf '%s\\n' '[mysqld]' '${directive}' > /etc/mysql/conf.d/99-lando.cnf`;
  return {
    patch: { build: { artifact: [{ user: "root", run }] } },
    diagnostic: cursor.rewriteTree(
      path,
      `Authentication is written to /etc/mysql/conf.d/99-lando.cnf as ${directive}.${unknown}`,
      "Review the generated artifact step before starting the database.",
    ),
  };
};

/** Lower only catalog-specific options; shared service fields belong to other lowerers. */
export const lowerTypeOptions = (
  catalogId: string,
  authored: Record<string, unknown>,
  ctx: ServiceLoweringContext,
  version?: string,
): LoweringPatch => {
  const cursor = serviceCursor(authored, ctx);
  const service = Object.fromEntries(
    Object.entries(authored).filter(
      ([key]) => !Object.hasOwn(TYPE_OPTION_OWNERS, key) || TYPE_OPTION_OWNERS[key]?.includes(catalogId),
    ),
  );
  // Local accumulators keep field precedence and diagnostic order explicit.
  const patch: Record<string, unknown> = {};
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  let blocked = false;

  switch (catalogId) {
    case "mysql":
    case "mariadb": {
      cursor.take(["authentication"]);
      if (typeof service.authentication === "string") {
        if (!/^[A-Za-z0-9_]+$/u.test(service.authentication)) {
          diagnostics.push(
            unsupportedServiceKey({
              ctx,
              relative: ["authentication"],
              message: "Authentication plugin names must be explicit identifiers.",
              remediation: "Use a plugin name such as mysql_native_password.",
            }),
          );
          break;
        }
        const lowered = lowerMysqlAuthentication(
          service.authentication,
          mysqlRuntime(authored, ctx, version),
          cursor,
        );
        Object.assign(patch, lowered.patch);
        diagnostics.push(lowered.diagnostic);
      }
      break;
    }
    case "solr": {
      cursor.take(["core"]);
      cursor.mapTo(["cores"]);
      if (typeof service.core === "string") {
        patch.cores = [service.core];
        diagnostics.push(
          rewrittenServiceKey({
            ctx,
            relative: ["core"],
            message: "The Solr core is now an entry in cores.",
            remediation: "Use cores to configure the Solr core names.",
          }),
        );
      }
      const cores = asStringArray(service.cores);
      if (cores !== undefined) patch.cores = cores;
      break;
    }
    case "mailpit":
    case "mailhog": {
      // Canonical mailFrom wins over sendFrom, which wins over hogfrom.
      for (const key of ["hogfrom", "sendFrom", "mailFrom"]) {
        cursor.mapTo([key]);
        const value = service[key];
        const mailFrom = value === false ? false : asStringArray(value);
        if (mailFrom === undefined) continue;
        patch.mailFrom = mailFrom;
        if (key !== "mailFrom") {
          diagnostics.push(
            rewrittenServiceKey({
              ctx,
              relative: [key],
              message: `${key} is renamed to mailFrom.`,
              remediation: "Use mailFrom with a service-name list, or false to disable mail routing.",
            }),
          );
        }
      }
      if (typeof service.maxMessages === "number") {
        cursor.take(["maxMessages"]);
        patch.environment = { MP_MAX_MESSAGES: String(service.maxMessages) };
        diagnostics.push(
          rewrittenServiceKey({
            ctx,
            relative: ["maxMessages"],
            message: "maxMessages becomes the MP_MAX_MESSAGES environment variable.",
            remediation: "Set environment.MP_MAX_MESSAGES to change the message limit.",
          }),
        );
      }
      break;
    }
    case "redis":
      cursor.take(["password"]);
      cursor.take(["persist"]);
      if (typeof service.password === "string") patch.creds = { password: service.password };
      if (typeof service.persist === "boolean") patch.persist = service.persist;
      break;
    case "node":
      if (hasPlainObjectPrototype(service.globals)) {
        cursor.mapTo(["globals"]);
        patch.globals = Object.fromEntries(
          Object.entries(service.globals).map(([name, version]) => [name, String(version)]),
        );
        diagnostics.push(
          rewrittenServiceKey({
            ctx,
            relative: ["globals"],
            message: "Node globals become npm global installs with string versions.",
            remediation: "Review globals package versions for the npm global installs.",
          }),
        );
      }
      break;
    case "phpmyadmin": {
      cursor.mapTo(["hosts"]);
      const hosts = asStringArray(service.hosts);
      if (hosts !== undefined) patch.hosts = hosts;
      break;
    }
    case "varnish": {
      cursor.mapTo(["backends"]);
      cursor.take(["backend"]);
      const backends = asStringArray(service.backends);
      if (backends !== undefined && backends.length > 1) {
        blocked = true;
        diagnostics.push(
          unsupportedServiceKey({
            ctx,
            relative: ["backends"],
            message: "Lando 4 Varnish supports a single backend; multiple backends cannot be converted.",
            remediation:
              "Configure a single backend, or author a custom Varnish service for multiple backends.",
          }),
        );
      } else if (backends?.length === 1) {
        patch.backend = backends[0];
        diagnostics.push(
          rewrittenServiceKey({
            ctx,
            relative: ["backends"],
            message: "The single backends entry becomes backend.",
            remediation: "Use backend with the target service name.",
          }),
        );
      }
      if (typeof service.backend === "string") patch.backend = service.backend;
      if (
        !isInheritedServiceOverlay(authored, ctx) &&
        service.backend === undefined &&
        service.backends === undefined
      ) {
        patch.backend = "appserver";
        diagnostics.push(
          rewrittenServiceKey({
            ctx,
            relative: ["type"],
            message: "Made Lando 3's implicit Varnish backend appserver explicit.",
            remediation: "Keep backend: appserver to preserve the default backend on port 80.",
          }),
        );
      }
      if (Object.hasOwn(service, "backend_port")) {
        diagnostics.push(
          droppedServiceKey({
            ctx,
            relative: ["backend_port"],
            message:
              "Lando 3 sent requests to the backend at this port. Lando 4 uses the port of the backend service.",
            remediation: "Set port on the backend service if it listens somewhere else.",
          }),
        );
      }
      break;
    }
    case "nginx":
      if (typeof service.webroot === "string") patch.webroot = lando3Webroot(service.webroot);
      cursor.take(["webroot"]);
      break;
    case "apache":
      if (typeof service.webroot === "string") patch.webroot = lando3Webroot(service.webroot);
      if (typeof service.allowOverride === "boolean") patch.allowOverride = service.allowOverride;
      cursor.take(["webroot"]);
      cursor.take(["allowOverride"]);
      break;
    default:
      break;
  }

  for (const [key, owners] of Object.entries(TYPE_OPTION_OWNERS)) {
    if (Object.hasOwn(authored, key) && !owners.includes(catalogId))
      diagnostics.push(
        cursor.dropTree(
          [key],
          `Lando 3 ignored this option on ${catalogId}; it belongs to ${owners.join(", ")}.`,
          "Configure the intended behavior by hand on an appropriate Lando 4 service.",
        ),
      );
  }
  return { patch, claims: cursor.claims, diagnostics, ...(blocked ? { blocked: true as const } : {}) };
};

const TYPE_OPTION_OWNERS: Readonly<Record<string, readonly string[]>> = {
  via: ["php"],
  xdebug: ["php"],
  composer_version: ["php"],
  composer: ["php"],
  db_client: ["php"],
  authentication: ["mysql"],
  globals: ["node"],
  password: ["redis"],
  persist: ["redis"],
  core: ["solr"],
  mailFrom: ["mailpit"],
  hogfrom: ["mailhog"],
  maxMessages: ["mailpit"],
  hosts: ["phpmyadmin"],
  backends: ["varnish"],
  backend: ["varnish"],
  backend_port: ["varnish"],
  allowOverride: ["apache"],
};
