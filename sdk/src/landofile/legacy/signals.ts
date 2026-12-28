import type { ValidationIssue } from "../../schema/validation-issue.ts";
import { isPlainRecord } from "../record.ts";
import { type LegacyDocument, isLegacyTagged } from "./contract.ts";

const SERVICE_KEYS = [
  ["overrides", "service-overrides"],
  ["build_as_root", "build-as-root"],
  ["run_as_root", "run-as-root"],
  ["build_internal", "build-internal"],
  ["run_internal", "run-internal"],
  ["portforward", "service-portforward"],
] as const;

const ROOT_KEYS = [
  ["compose", "compose"],
  ["pluginDirs", "plugin-dirs"],
  ["plugins", "plugins"],
  ["excludes", "excludes"],
] as const;

type LegacySignal =
  | (typeof SERVICE_KEYS)[number][1]
  | (typeof ROOT_KEYS)[number][1]
  | "recipe-name"
  | "service-api-3"
  | "nested-services"
  | "http-port"
  | "proxy"
  | "tooling-options"
  | "tooling-service-commands"
  | "l337";

const isMapping = (value: unknown): value is Readonly<Record<string, unknown>> =>
  isPlainRecord(value) && !isLegacyTagged(value);
const mappings = (value: unknown) => (isMapping(value) ? Object.values(value).filter(isMapping) : []);

/** Lando 3 had no `lando` version range. A number is a range someone forgot to quote. */
const hasVersionRange = ({ lando }: Readonly<Record<string, unknown>>): boolean =>
  typeof lando === "string" || typeof lando === "number";

/** Only Lando 4 services have `routes`. */
const hasServiceRoutes = (root: Readonly<Record<string, unknown>>): boolean =>
  mappings(root.services).some((service) => Object.hasOwn(service, "routes"));

const isServiceCommand = (value: unknown): boolean => {
  if (!isMapping(value)) return false;
  const values = Object.values(value);
  const command = values[0];
  return (
    values.length === 1 &&
    (typeof command === "string" ||
      (isLegacyTagged(command) &&
        typeof command.value === "string" &&
        (command.tag === "!load" || command.tag === "!import")))
  );
};

/**
 * Inspect parsed structure, never resolving references or interpreting a tag. Every signal is something
 * Lando 4 refuses, so a file Lando 4 can use never has one.
 */
export const legacyLandofileSignals = ({
  value: root,
}: Pick<LegacyDocument, "value">): {
  readonly signals: readonly LegacySignal[];
  readonly hasConfig: boolean;
} => {
  if (!isMapping(root)) return { signals: [], hasConfig: false };
  const signals = new Set<LegacySignal>();
  const hasConfig = isMapping(root.config);
  const isMarked = hasVersionRange(root);
  for (const service of mappings(root.services)) {
    if (service.api === 3) signals.add("service-api-3");
    // The schema takes any type name, but Lando 4 has no service type called l337.
    if (service.type === "l337") signals.add("l337");
    // Omitted api defaults to 3 for these raw services. Explicit api 4 is not evidence.
    if (
      (service.api === 3 || !Object.hasOwn(service, "api")) &&
      (service.type === "lando" || service.type === "compose") &&
      isMapping(service.services)
    )
      signals.add("nested-services");
    // Lando 3 named the protocol a published port speaks. In a file marked as Lando 4 it is a mistake.
    if (
      !isMarked &&
      Array.isArray(service.ports) &&
      service.ports.some((port) => typeof port === "string" && /\/https?$/u.test(port))
    )
      signals.add("http-port");
    for (const [key, signal] of SERVICE_KEYS) if (Object.hasOwn(service, key)) signals.add(signal);
  }
  for (const tooling of mappings(root.tooling)) {
    if (Object.hasOwn(tooling, "options")) signals.add("tooling-options");
    if (Array.isArray(tooling.cmd) && tooling.cmd.length > 0 && tooling.cmd.every(isServiceCommand))
      signals.add("tooling-service-commands");
  }
  for (const [key, signal] of ROOT_KEYS) if (Object.hasOwn(root, key)) signals.add(signal);
  // Lando 4 has routes on each service. In a Lando 4 file the old key is a mistake.
  if (!isMarked && Object.hasOwn(root, "proxy") && !hasServiceRoutes(root)) signals.add("proxy");
  // Lando 4 records a recipe as a mapping. Beside a `lando` range alone, the name is a mistake in a Lando 4 file.
  if (typeof root.recipe === "string" && (!isMarked || hasConfig || signals.size > 0))
    signals.add("recipe-name");
  return { signals: [...signals], hasConfig };
};

/**
 * A `lando` version range, or routes on a service beside `proxy`, with nothing from Lando 3 beside it. A plain
 * recipe name or `proxy` there is a mistake, not Lando 3.
 */
export const isLando4WithoutSignals = (root: unknown): boolean => {
  if (!isMapping(root)) return false;
  if (!hasVersionRange(root) && !(Object.hasOwn(root, "proxy") && hasServiceRoutes(root))) return false;
  const { signals, hasConfig } = legacyLandofileSignals({ value: root });
  return !hasConfig && signals.length === 0;
};

/** Lando 3 used API 4 for raw services, not for its catalog types. */
export const isOlderLando4ServiceApi = (root: unknown, issues: readonly ValidationIssue[]): boolean =>
  issues.length > 0 &&
  issues.every(({ reason }) => reason === "key.renamed") &&
  isMapping(root) &&
  mappings(root.services).some(
    ({ api, type }) => api === 4 && type !== undefined && type !== "lando" && type !== "l337",
  );
