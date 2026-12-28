/** Settings a recipe or service type brings that the app's own services make Lando 4 refuse. */
import { isLandofileOverride, isLandofileReset, isPlainRecord, override, reset } from "@lando/sdk/landofile";
import { typeId } from "./catalog.ts";
import { type V4Wire, asList, definesService } from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { phpSettingsMount } from "./service-config-mount.ts";
import { hasOwnApacheSite } from "./web-server-files.ts";

const APACHE_SETTINGS = ["allowOverride", "uploadDirs"] as const;

/**
 * What to remove where Lando 4 refuses it. It writes the Apache config only for its own image and command, and
 * PHP that only runs commands has no web server at all, so it takes no address either.
 */
export const withoutApacheSettings = (patch: V4Wire, inherited: V4Wire): V4Wire | undefined => {
  const type = String(patch.type ?? inherited.type);
  if (!/^(?:php|apache)(?::|$)/u.test(type)) return undefined;
  const isCli = type.startsWith("php") && (patch.via ?? inherited.via) === "cli";
  const isOwn =
    definesService({ image: patch.image, build: patch.build }) ||
    patch.command !== undefined ||
    patch.entrypoint !== undefined;
  const refused = [
    ...(isCli || isOwn ? APACHE_SETTINGS : []),
    ...(isCli ? ["routes", ...(inherited.port === 80 ? ["port"] : [])] : []),
  ].filter((key) => inherited[key] !== undefined && patch[key] === undefined);
  return refused.length > 0
    ? { ...patch, ...Object.fromEntries(refused.map((key) => [key, reset()])) }
    : undefined;
};

/**
 * Lando 4 installs `extensions` and loads `configFiles.php` only in its own PHP image. An app's own image brings the
 * extensions it needs, and gets the file as a plain mount.
 */
export const withoutPhpImageSettings = (patch: V4Wire, inherited: V4Wire): V4Wire | undefined => {
  const { build = inherited.build, image = inherited.image, type = inherited.type } = patch;
  if (typeId(type) !== "php" || !definesService({ build, image })) return undefined;
  const { php } = mapping(inherited.configFiles);
  const file = typeof php === "string" ? phpSettingsMount(php) : undefined;
  if (inherited.extensions === undefined && file === undefined) return undefined;
  const own = asList(patch.mounts);
  // A later file's own settings file takes the same place.
  const mounts = own.some((mount) => mapping(mount).target === file?.target) ? own : [file, ...own];
  return {
    ...patch,
    ...(inherited.extensions === undefined ? {} : { extensions: reset() }),
    ...(file === undefined ? {} : { configFiles: reset(), mounts }),
  };
};

/**
 * Lando 4's Apache has a site of its own for HTTPS, which would answer in place of the app's. Without a
 * certificate the router sends HTTPS requests to the app's site too, as Lando 3 did.
 */
export const withOwnApacheSite = (patch: V4Wire, inherited: V4Wire): V4Wire | undefined => {
  if (patch.mounts === undefined && patch.tls === undefined) return undefined;
  const { mounts } = inherited;
  if (!hasOwnApacheSite(patch) && !hasOwnApacheSite({ mounts })) return undefined;
  if (!["php", "apache"].includes(typeId(patch.type ?? inherited.type))) return undefined;
  return (mapping(patch.tls).cert ?? mapping(inherited.tls).cert) === false
    ? undefined
    : { ...patch, tls: { ...mapping(patch.tls), cert: false } };
};

/** Settings Lando makes part of the server's own command, so they do nothing beside another one. */
const IN_COMMAND: Readonly<
  Record<string, { readonly key: string; readonly message: string; readonly remediation: string }>
> = {
  redis: {
    key: "persist",
    message: "Lando 3 made persist part of the Redis command, which this app replaces, so it did nothing.",
    remediation: "To keep the data, add --appendonly yes to the command.",
  },
};

/** The service without a setting that its own command leaves out, and what to say about it. */
export const withoutUnusedSetting = (patch: V4Wire, inherited: V4Wire) => {
  const service = { ...inherited, ...patch };
  const setting = IN_COMMAND[typeId(service.type)];
  if (setting === undefined || service[setting.key] === undefined || service[setting.key] === false)
    return undefined;
  if (![service.command, service.entrypoint].some((own) => own !== undefined && !isLandofileReset(own)))
    return undefined;
  if (isLandofileReset(patch[setting.key])) return undefined;
  const { [setting.key]: _dropped, ...rest } = patch;
  return {
    ...setting,
    patch: inherited[setting.key] === undefined ? rest : { ...rest, [setting.key]: reset() },
  };
};

const WITHOUT_CHECK = /^(?:compose|dotnet|go|lando|mailhog|node|python|ruby)(?::|$)/u;

const isChecked = ({ type, readiness, healthcheck, via }: V4Wire): boolean => {
  const check = readiness ?? healthcheck;
  return check === undefined ? !WITHOUT_CHECK.test(String(type)) && via !== "cli" : check !== false;
};

/**
 * Lando 4's Varnish and nginx wait for their backend to be healthy, which a service without a check never is. Lando 3
 * waited only for it to start.
 */
export const withStartedBackend = (
  patch: V4Wire,
  inherited: V4Wire,
  serviceNamed: (name: string) => V4Wire | undefined,
): V4Wire | undefined => {
  const { type = inherited.type, backend = inherited.backend, depends_on: own } = patch;
  if (!/^(?:nginx|varnish)(?::|$)/u.test(String(type)) || typeof backend !== "string") return undefined;
  const service = serviceNamed(backend);
  if (service === undefined || isChecked(service)) return undefined;
  // A file that takes a service out of the list writes the rest whole, or removes the list.
  const isWhole = isLandofileOverride(own) || isLandofileReset(own);
  const written = isLandofileOverride(own) ? own.value : isWhole ? undefined : own;
  const existing = written ?? (isWhole ? undefined : inherited.depends_on);
  if (Array.isArray(existing) ? existing.includes(backend) : Object.hasOwn(mapping(existing), backend))
    return undefined;
  const added = isPlainRecord(written)
    ? { ...written, [backend]: { condition: "service_started" } }
    : [...asList(written), backend];
  return { ...patch, depends_on: isWhole ? override(added) : added };
};
