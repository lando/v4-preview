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
  | "tooling-options"
  | "tooling-service-commands"
  | "proxy-string";

const isMapping = (value: unknown): value is Readonly<Record<string, unknown>> =>
  isPlainRecord(value) && !isLegacyTagged(value);
const mappings = (value: unknown) => (isMapping(value) ? Object.values(value).filter(isMapping) : []);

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

/** Inspect parsed structure, never resolving references or interpreting a tag. */
export const legacyLandofileSignals = (
  { value: root }: Pick<LegacyDocument, "value">,
  mode: "translation" | "native-failure",
): { readonly signals: readonly LegacySignal[]; readonly hasConfig: boolean } => {
  if (!isMapping(root)) return { signals: [], hasConfig: false };
  const signals = new Set<LegacySignal>();
  const hasConfig = isMapping(root.config);
  for (const service of mappings(root.services)) {
    if (service.api === 3) signals.add("service-api-3");
    // Omitted api defaults to 3 for these raw services. Explicit api 4 is not evidence.
    if (
      (service.api === 3 || !Object.hasOwn(service, "api")) &&
      (service.type === "lando" || service.type === "compose") &&
      isMapping(service.services)
    )
      signals.add("nested-services");
    for (const [key, signal] of SERVICE_KEYS) if (Object.hasOwn(service, key)) signals.add(signal);
  }
  for (const tooling of mappings(root.tooling)) {
    if (Object.hasOwn(tooling, "options")) signals.add("tooling-options");
    if (Array.isArray(tooling.cmd) && tooling.cmd.length > 0 && tooling.cmd.every(isServiceCommand))
      signals.add("tooling-service-commands");
  }
  // Route shorthand is valid v4 input. It is useful for explicit translation,
  // but must not turn an unrelated native failure into a dialect error.
  if (
    mode === "translation" &&
    isMapping(root.proxy) &&
    Object.values(root.proxy).some(
      (routes) => Array.isArray(routes) && routes.some((route: unknown) => typeof route === "string"),
    )
  )
    signals.add("proxy-string");
  for (const [key, signal] of ROOT_KEYS) if (Object.hasOwn(root, key)) signals.add(signal);
  // Lando 4 records a recipe as a mapping. Beside `runtime: 4` alone, the name is a mistake in a Lando 4 file.
  if (typeof root.recipe === "string" && (root.runtime !== 4 || hasConfig || signals.size > 0))
    signals.add("recipe-name");
  return { signals: [...signals], hasConfig };
};

export const isLando4WithRecipeName = (root: unknown): boolean =>
  isMapping(root) &&
  root.runtime === 4 &&
  typeof root.recipe === "string" &&
  !legacyLandofileSignals({ value: root }, "native-failure").signals.includes("recipe-name");
