import { isLandofileReset, isLegacyTagged, isPlainRecord, landofileLayerRank } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import type { Lando3Path, MergedLegacyValue } from "./contract.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { occurrencesAt } from "./legacy-merge.ts";
import { type V4Wire, hasPlainObjectPrototype } from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";
import type { EstablishedLayer } from "./recipe-lowering.ts";
import { isDefaultRoute } from "./recipe-prefix-facts.ts";
import { spanOf } from "./service-diagnostics.ts";
import type { LoweredServicePrefix } from "./service-lowering.ts";
import { ANY, convertedPlaces } from "./setting-paths.ts";
import { formatPath } from "./source.ts";

const child = (value: MergedLegacyValue | undefined, key: string): MergedLegacyValue | undefined =>
  value?.kind === "mapping" ? value.entries.get(key) : undefined;

const SECTIONS = [
  "compose",
  "config",
  "env_file",
  "events",
  "excludes",
  "networks",
  "proxy",
  "services",
  "tooling",
  "volumes",
];
/** Sections whose entries say nothing when empty. An empty task or service can have a meaning. */
const LISTS: readonly string[] = ["events", "proxy"];

const isUnset = (value: unknown): boolean =>
  value === null ||
  (Array.isArray(value) && value.length === 0) ||
  (hasPlainObjectPrototype(value) && Object.keys(value).length === 0);

/** The document without its empty sections, which are reported here and have nothing to lower. */
export const withoutUnsetSections = (doc: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(doc).flatMap(([key, value]) => {
      if (!SECTIONS.includes(key)) return [[key, value]];
      if (isUnset(value)) return [];
      return LISTS.includes(key) && hasPlainObjectPrototype(value) && !isLegacyTagged(value)
        ? [[key, Object.fromEntries(Object.entries(value).filter(([, entry]) => !isUnset(entry)))]]
        : [[key, value]];
    }),
  );

const isEmpty = (value: MergedLegacyValue | undefined, [section, name]: readonly string[]): boolean => {
  switch (value?.kind) {
    case "scalar":
      return (
        value.value === null ||
        section === "config" ||
        (section === "services" && name !== undefined && value.value === false)
      );
    case "sequence":
      // Lando 3 joined lists, so an empty list of steps or routes changed nothing.
      return (
        (value.items.length === 0 && !(name !== undefined && LISTS.includes(section ?? ""))) ||
        section === "config"
      );
    default:
      return false;
  }
};

const isSet = (value: unknown, [key, ...rest]: Lando3Path): boolean => {
  // The recipe's own address stays without `proxy`.
  if (key === undefined) return Array.isArray(value) ? !value.every(isDefaultRoute) : value !== undefined;
  const settings = mapping(value);
  return (key === ANY ? Object.values(settings) : [settings[key]]).some((child) => isSet(child, rest));
};

/** Whether a converted file sets something, at any recipe option, where this Lando 3 path went. */
const sets = ({ variants, ...own }: V4Wire, path: readonly string[]): boolean => {
  if (path[0] === "config") return own.recipe !== undefined;
  // A service's `overrides` are the service's own settings now.
  const setting = path.slice(0, 2);
  const places = [setting, ...convertedPlaces(setting).map(({ path: place }) => place)];
  return [
    own,
    ...(Array.isArray(variants) ? variants.filter(isPlainRecord).map(({ config }) => mapping(config)) : []),
  ].some((settings) => places.some((place) => isSet(settings, place)));
};

/**
 * Sections a file leaves empty. In Lando 3 an empty section removed what the files below it set there.
 * Conversion does the same for files it converts together, but a file already converted keeps its settings.
 */
export const emptySectionDiagnostics = (
  views: readonly LegacyPrefixView[],
  established: readonly EstablishedLayer[],
  authored: readonly LoweredServicePrefix[],
): readonly ConfigTranslateDiagnostic[] =>
  views.flatMap((view) => {
    const services = child(view.merged, "services");
    const below = established.filter(
      ({ layer }) => landofileLayerRank(layer) < landofileLayerRank(view.targetLayer),
    );
    const converted = authored.find(({ targetLayer }) => targetLayer === view.targetLayer);
    const names = converted?.legacyNames ?? [];
    /** Conversion takes the service away too, so nothing of the files below is left. */
    const isRemoved = (name = "") => isLandofileReset(mapping(converted?.fragment.services)[name]);
    const renamed = new Map([...names].map(([name, [legacy]]) => [legacy, name]));
    const paths: readonly (readonly string[])[] = [
      ...SECTIONS.map((section) => [section]),
      ...LISTS.flatMap((section) => {
        const entries = child(view.merged, section);
        return entries?.kind === "mapping" ? [...entries.entries.keys()].map((name) => [section, name]) : [];
      }),
      ...(services?.kind === "mapping"
        ? [...services.entries.keys()].flatMap((name) => [
            ["services", name],
            ["services", name, "overrides"],
          ])
        : []),
    ];
    return paths.flatMap((path): readonly ConfigTranslateDiagnostic[] => {
      const occurrences = occurrencesAt(view.merged, path);
      const occurrence = occurrences.at(-1);
      const value = path.reduce<MergedLegacyValue | undefined>(
        (current, key) => child(current, key),
        view.merged,
      );
      if (occurrence === undefined || !isEmpty(value, path)) return [];
      const [section, legacy] = path;
      if (section === "services" && path.length === 2 && isRemoved(renamed.get(legacy ?? "") ?? legacy))
        return [];
      const setting = formatPath(path);
      const location = {
        sourceId: occurrence.sourceId,
        keyPath: occurrence.keyPath,
        ...spanOf(occurrence),
      };
      const target = path.map((name, index) => (index === 1 ? (renamed.get(name) ?? name) : name));
      if (below.some(({ fragment }) => sets(fragment, target)))
        return [
          {
            ...location,
            kind: "needs-review",
            message: `${setting} is empty here, so Lando 3 dropped what earlier files set there. The files already converted still set it.`,
            remediation: `If you don't want those settings, remove them from the earlier files. Keep the ones that came from the recipe.${
              setting === "services.appserver"
                ? " If the recipe's web server went with them, add it back as services.appserver-nginx, with the addresses in services.appserver.routes under services.appserver-nginx.routes. If an earlier file turned Composer off, set recipe.options.composer, and remove tooling.create-project from it, and tooling.composer if it has that."
                : ""
            }`,
          },
        ];
      return occurrences.length > 1
        ? []
        : [
            {
              ...location,
              kind: "dropped",
              message: `${setting} has no settings, so there is nothing to convert.`,
              remediation: "Remove it, or add the settings you meant.",
            },
          ];
    });
  });
