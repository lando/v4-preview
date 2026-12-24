/** Settings a recipe or service type brings that the app's own services make Lando 4 refuse. */
import { isPlainRecord, reset } from "@lando/sdk/landofile";
import { type V4Wire, definesService, mapping } from "./lowering-contract.ts";

const APACHE_SETTINGS = ["allowOverride", "uploadDirs"] as const;

/** Lando 4 writes the Apache config only for its own image and command, and refuses these settings otherwise. */
export const withoutApacheSettings = (patch: V4Wire, inherited: V4Wire): V4Wire | undefined => {
  if (!/^php(?::|$)/u.test(String(patch.type ?? inherited.type))) return undefined;
  const isOwn =
    definesService({ image: patch.image, build: patch.build }) ||
    patch.command !== undefined ||
    patch.entrypoint !== undefined;
  const refused = APACHE_SETTINGS.filter((key) => inherited[key] !== undefined && patch[key] === undefined);
  return isOwn && refused.length > 0
    ? { ...patch, ...Object.fromEntries(refused.map((key) => [key, reset()])) }
    : undefined;
};

const WITHOUT_CHECK = /^(?:compose|dotnet|go|lando|node|python|ruby)(?::|$)/u;

const isChecked = ({ type, readiness, healthcheck }: V4Wire): boolean => {
  const check = readiness ?? healthcheck;
  return check === undefined ? !WITHOUT_CHECK.test(String(type)) : check !== false;
};

/**
 * Lando 4's Varnish waits for its backend to be healthy, which a service without a check never is. Lando 3
 * waited only for it to start.
 */
export const withStartedBackend = (
  patch: V4Wire,
  inherited: V4Wire,
  serviceNamed: (name: string) => V4Wire | undefined,
): V4Wire | undefined => {
  const { type = inherited.type, backend = inherited.backend, depends_on: own } = patch;
  if (!/^varnish(?::|$)/u.test(String(type)) || typeof backend !== "string") return undefined;
  const service = serviceNamed(backend);
  if (service === undefined || isChecked(service)) return undefined;
  const existing = own ?? inherited.depends_on;
  if (Array.isArray(existing) ? existing.includes(backend) : Object.hasOwn(mapping(existing), backend))
    return undefined;
  return {
    ...patch,
    depends_on: isPlainRecord(own)
      ? { ...own, [backend]: { condition: "service_started" } }
      : [...(Array.isArray(own) ? own : []), backend],
  };
};
