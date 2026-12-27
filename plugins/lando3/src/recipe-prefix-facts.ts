import {
  evaluateTemplateEither,
  expressionTouchesOnlyScopes,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord, landofileLayerRank, mergeLandofiles } from "@lando/sdk/landofile";
import type { LandofileLayer, RecipeOptionType, RecipeOptionValue } from "@lando/sdk/schema";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { establishedRecipe } from "./established-recipe.ts";
import { DEFAULT_HOSTNAME } from "./frontend-move.ts";
import { fragmentDelta } from "./layer-delta.ts";
import { equal } from "./layer-delta-values.ts";
import { type V4Wire, asList, definesService, mapping } from "./lowering-contract.ts";
import type { EstablishedLayer, LoweredRecipes } from "./recipe-lowering.ts";

export interface FrontendOption {
  readonly recipeId: string;
  readonly option: string;
  readonly value: string;
  /** The nginx service the option adds. */
  readonly service: string;
}

export interface RecipePrefixFacts {
  readonly services: ReadonlyMap<string, V4Wire>;
  readonly tools: ReadonlySet<string>;
  /** Tasks that already have a command here, so a legacy task can change them without repeating it. */
  readonly runnableTasks: ReadonlySet<string>;
  /** The tasks the current options select. */
  readonly tasks: ReadonlyMap<string, V4Wire>;
  /** Every field a definition of the task sets, including definitions other options would select. */
  readonly taskFields: ReadonlyMap<string, ReadonlySet<string>>;
  readonly nginxFrontends: ReadonlyMap<string, readonly string[]>;
  /** The recipe option that would add an nginx service in front of a PHP service without one. */
  readonly frontendOptions: ReadonlyMap<string, FrontendOption>;
  /** The version that keeps a service with its own Composer packages on the recipe's option. */
  readonly composerVersion: string;
  readonly establishedServices: ReadonlySet<string>;
  /** Event steps the established files run, which a file above them adds to. */
  readonly establishedEvents: V4Wire;
  /** Services only the recipe being converted defines; one the Lando 3 files add is not inherited. */
  readonly recipeServices: ReadonlySet<string>;
  /** Routes other than the default address, which `services` holds, by service. */
  readonly ownRoutes: V4Wire;
  readonly hasRecipe: boolean;
  readonly recipeId: string | undefined;
  readonly options: V4Wire;
  readonly primary: string | undefined;
}

const definedServices = (views: readonly V4Wire[]): ReadonlySet<string> =>
  new Set(
    views.flatMap((view) =>
      Object.entries(mapping(view.services)).flatMap(([name, service]) =>
        isPlainRecord(service) && definesService(service) ? [name] : [],
      ),
    ),
  );

export const isDefaultRoute = (route: unknown): boolean => mapping(route).hostname === DEFAULT_HOSTNAME;

/** The service with only the default address, without the routes of its own beside it. */
const withDefaultRoutes = (service: V4Wire): V4Wire => {
  const { routes, ...rest } = service;
  if (!Array.isArray(routes) || routes.every(isDefaultRoute)) return service;
  const kept = routes.filter(isDefaultRoute);
  return kept.length === 0 ? rest : { ...rest, routes: kept };
};

const ownRoutes = (services: V4Wire): V4Wire =>
  Object.fromEntries(
    Object.entries(services).flatMap(([name, service]) => {
      const own = asList(mapping(service).routes).filter((route) => !isDefaultRoute(route));
      return own.length === 0 ? [] : [[name, own]];
    }),
  );

/** `null` marks a setting as present but unknown, so nothing falls back to a catalog default for it. */
const agreedSettings = (left: V4Wire, right: V4Wire): V4Wire =>
  Object.fromEntries(
    Object.keys({ ...left, ...right }).map((key) => [key, equal(left[key], right[key]) ? left[key] : null]),
  );

/** `undefined` when recipe options alone do not decide the value. */
export const recipeValue = (value: unknown, options: V4Wire): unknown => {
  if (typeof value !== "string") return value;
  const parsed = parseLandofileValueEither(value, { filePath: "established recipe" });
  if (parsed._tag === "Failure" || !expressionTouchesOnlyScopes(parsed.success, ["recipe"])) return undefined;
  const result = evaluateTemplateEither(parsed.success, { recipe: options });
  return result._tag === "Success" ? result.success : undefined;
};

const choices = (type: RecipeOptionType): readonly RecipeOptionValue[] => {
  switch (type.kind) {
    case "boolean":
      return [true, false];
    case "enum":
      return type.values;
    case "optional":
      return choices(type.inner);
    default:
      return [];
  }
};

const isNginx = (type: unknown): boolean => typeof type === "string" && /^nginx(?::|$)/u.test(type);

/** Each option value that turns on a variant with an nginx service, by the service it fronts. */
const optionalFrontends = (
  recipe: V4Wire,
  fragments: readonly V4Wire[],
  recipeOptions: Lando3TranslatorPorts["recipeOptions"],
): ReadonlyMap<string, FrontendOption> => {
  const found = new Map<string, FrontendOption>();
  const recipeId = typeof recipe.id === "string" ? recipe.id : "";
  const current = mapping(recipe.options);
  const variants = fragments.flatMap(({ variants }) =>
    Array.isArray(variants) ? variants.filter(isPlainRecord) : [],
  );
  for (const [option, type] of Object.entries(recipeOptions.get(recipeId)?.optionTypes ?? {}))
    for (const value of choices(type)) {
      const options = { ...current, [option]: value };
      for (const { when, config } of variants) {
        if (recipeValue(when, current) !== false || recipeValue(when, options) !== true) continue;
        for (const [name, service] of Object.entries(mapping(mapping(config).services))) {
          const { type: serviceType, backend } = mapping(service);
          if (
            typeof backend === "string" &&
            isNginx(recipeValue(serviceType, options)) &&
            !found.has(backend)
          )
            found.set(backend, { recipeId, option, value: String(value), service: name });
        }
      }
    }
  return found;
};

/** Packages need Composer, so an option that can turn it off falls back to the bundled major. */
const composerVersion = (
  recipeId: unknown,
  recipeOptions: Lando3TranslatorPorts["recipeOptions"],
): string => {
  const type = recipeOptions.get(String(recipeId))?.optionTypes.composer;
  return type !== undefined && choices(type).includes(false)
    ? '{{ eq(recipe.composer, false) ? "2" : recipe.composer }}'
    : "{{ recipe.composer }}";
};

export const recipePrefixFacts = (
  layer: LandofileLayer,
  established: readonly EstablishedLayer[],
  lowered: LoweredRecipes,
  recipeOptions: Lando3TranslatorPorts["recipeOptions"],
): RecipePrefixFacts => {
  const rank = landofileLayerRank(layer);
  const recipe = lowered.prefixes.findLast(({ targetLayer }) => landofileLayerRank(targetLayer) <= rank);
  const below = established
    .filter((known) => landofileLayerRank(known.layer) <= rank)
    .map(({ fragment }) => fragment);
  const layers = [
    ...below.map((fragment) => ({ fragment, established: true })),
    ...(recipe === undefined
      ? []
      : [
          {
            fragment: lowered.live ? recipe.fragment : fragmentDelta(mergeLandofiles(below), recipe.fragment),
            established: false,
          },
        ]),
  ];
  const options = mapping(mapping(mergeLandofiles(layers.map(({ fragment }) => fragment)).recipe).options);
  const selected: V4Wire[] = [];
  const possible: V4Wire[] = [];
  const establishedSelected: V4Wire[] = [];
  const establishedPossible: V4Wire[] = [];
  const taskFields = new Map<string, Set<string>>();
  const collectTaskFields = (config: V4Wire) => {
    for (const [name, task] of Object.entries(mapping(config.tooling)))
      if (isPlainRecord(task))
        taskFields.set(name, new Set([...(taskFields.get(name) ?? []), ...Object.keys(task)]));
  };
  for (const {
    fragment: { variants, ...base },
    established,
  } of layers) {
    selected.push(base);
    collectTaskFields(base);
    if (established) establishedSelected.push(base);
    if (!Array.isArray(variants)) continue;
    for (const entry of variants) {
      if (!isPlainRecord(entry) || !isPlainRecord(entry.config)) continue;
      collectTaskFields(entry.config);
      const when = entry.when === undefined ? true : recipeValue(entry.when, options);
      if (when === true) {
        selected.push(entry.config);
        if (established) establishedSelected.push(entry.config);
      } else if (when !== false) {
        const candidate = mergeLandofiles([entry.config]);
        possible.push(candidate);
        if (established) establishedPossible.push(candidate);
      }
    }
  }
  const effective = mergeLandofiles(selected);
  // Unknown conditions can supply names but cannot prove a known service or task was removed. They
  // supply a setting only while every candidate agrees on it.
  const services = new Map<string, V4Wire>();
  const tools = new Set<string>();
  for (const view of [...possible, effective]) {
    for (const [name, service] of Object.entries(mapping(view.services))) {
      if (isPlainRecord(service)) {
        const type = recipeValue(service.type, options);
        const port = recipeValue(service.port, options);
        const facts: V4Wire = {
          ...withDefaultRoutes(service),
          ...(typeof type === "string" ? { type } : {}),
          ...(typeof port === "number" ? { port } : {}),
        };
        const other = view === effective ? undefined : services.get(name);
        services.set(name, other === undefined ? facts : agreedSettings(other, facts));
      }
    }
    for (const name of Object.keys(mapping(view.tooling))) tools.add(name);
  }
  const establishedNow = mergeLandofiles(establishedSelected);
  const establishedServices = definedServices([...establishedPossible, establishedNow]);
  const recipeServices = new Set(
    [...definedServices([...possible, effective])].filter((name) => !establishedServices.has(name)),
  );
  const runnableTasks = new Set(
    Object.entries(mapping(effective.tooling)).flatMap(([name, task]) =>
      isPlainRecord(task) && (task.cmd !== undefined || task.cmds !== undefined) ? [name] : [],
    ),
  );
  const nginxFrontends = new Map<string, readonly string[]>();
  for (const name of Object.keys(mapping(effective.services))) {
    const service = services.get(name);
    if (
      !(establishedServices.has(name) || recipeServices.has(name)) ||
      !isNginx(service?.type) ||
      typeof service?.backend !== "string"
    )
      continue;
    nginxFrontends.set(service.backend, [...(nginxFrontends.get(service.backend) ?? []), name]);
  }
  return {
    services,
    tools,
    runnableTasks,
    tasks: new Map(
      Object.entries(mapping(effective.tooling)).filter((entry): entry is [string, V4Wire] =>
        isPlainRecord(entry[1]),
      ),
    ),
    taskFields,
    nginxFrontends,
    frontendOptions: optionalFrontends(
      mapping(effective.recipe),
      layers.map(({ fragment }) => fragment),
      recipeOptions,
    ),
    composerVersion: composerVersion(mapping(effective.recipe).id, recipeOptions),
    establishedServices,
    establishedEvents: mapping(establishedNow.events),
    recipeServices,
    ownRoutes: ownRoutes(mapping(effective.services)),
    hasRecipe: establishedRecipe(effective) !== undefined,
    recipeId: establishedRecipe(effective)?.provenance.id,
    options,
    primary: typeof effective.primary === "string" ? effective.primary : undefined,
  };
};
