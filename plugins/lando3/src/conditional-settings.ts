/**
 * Converted settings that only make sense while a recipe option is on.
 *
 * A recipe variant can define a service or task the rest of the recipe does not. When the Lando 3
 * file customizes one, the customization has to appear and disappear with it: left unconditional, it
 * would become a partial service, or a route to a service that no longer exists, as soon as the
 * option changes.
 */
import { isLandofileOverride, isPlainRecord, override } from "@lando/sdk/landofile";
import { type V4Wire, definesService, mapping } from "./lowering-contract.ts";

export interface ConditionalSettings {
  /** Settings that hold for every option. */
  readonly always: V4Wire;
  /** Settings to apply with a recipe variant, by that variant's own condition. */
  readonly byCondition: ReadonlyMap<string, V4Wire>;
}

interface Definitions {
  readonly base: V4Wire;
  /** The recipe's conditional configs, and whether the converted options select each. */
  readonly variants: readonly {
    readonly when: string;
    readonly config: V4Wire;
    readonly selected: boolean;
  }[];
}

const unwrap = (value: unknown): unknown => (isLandofileOverride(value) ? value.value : value);
const definesTask = (task: unknown): boolean => {
  const { cmd, cmds } = mapping(unwrap(task));
  return cmd !== undefined || cmds !== undefined;
};

const PATHS = { services: definesService, tooling: definesTask } as const;

/** Names only variants define, with the condition of each variant that does. */
const variantOnly = (
  { base, variants }: Definitions,
  authored: V4Wire,
  section: keyof typeof PATHS,
): ReadonlyMap<string, readonly Definitions["variants"][number][]> => {
  const defines = PATHS[section];
  const own = mapping(authored[section]);
  const names = new Map<string, Definitions["variants"][number][]>();
  for (const variant of variants)
    for (const [name, value] of Object.entries(mapping(unwrap(variant.config[section]))))
      if (defines(unwrap(value)) && !defines(mapping(base[section])[name]) && !defines(own[name]))
        names.set(name, [...(names.get(name) ?? []), variant]);
  return names;
};

const place = (target: Record<string, unknown>, [head, ...tail]: readonly string[], value: unknown): void => {
  if (head === undefined) return;
  if (tail.length === 0) {
    target[head] = value;
    return;
  }
  const child = { ...mapping(target[head]) };
  place(child, tail, value);
  target[head] = child;
};

const withoutKeys = (value: V4Wire, keys: ReadonlySet<string>): V4Wire =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.has(key)));

const taskTargets = (task: V4Wire): readonly string[] =>
  [task, ...(Array.isArray(task.cmds) ? task.cmds : [])].flatMap((entry: unknown) => {
    const { service } = mapping(entry);
    return typeof service === "string" ? [service] : [];
  });

/** Separate the settings that depend on a service or task only the recipe's variants define. */
export const conditionalSettings = (authored: V4Wire, recipe: Definitions): ConditionalSettings => {
  const live = (names: ReturnType<typeof variantOnly>) =>
    new Map(
      [...names].flatMap(([name, variants]) =>
        variants.some(({ selected }) => selected)
          ? [[name, [...new Set(variants.map(({ when }) => when))]] as const]
          : [],
      ),
    );
  const services = live(variantOnly(recipe, authored, "services"));
  const tasks = live(variantOnly(recipe, authored, "tooling"));
  if (services.size === 0 && tasks.size === 0) return { always: authored, byCondition: new Map() };

  const conditional = new Map<string, Record<string, unknown>>();
  const add = (conditions: readonly string[], path: readonly string[], value: unknown) => {
    for (const when of conditions) {
      const config = conditional.get(when) ?? {};
      place(config, path, value);
      conditional.set(when, config);
    }
  };
  const move = (
    section: string,
    conditionsOf: (name: string, value: unknown) => readonly string[] | undefined,
  ) => {
    const moved = new Set<string>();
    const values = mapping(authored[section]);
    for (const [name, value] of Object.entries(values)) {
      const conditions = conditionsOf(name, value);
      if (conditions === undefined) continue;
      add(conditions, [section, name], value);
      moved.add(name);
    }
    return withoutKeys(values, moved);
  };

  const sections: Record<string, V4Wire> = {
    proxy: move("proxy", (name) => services.get(name)),
    tooling: move("tooling", (name, task) => {
      if (!isPlainRecord(task)) return undefined;
      const target = taskTargets(task).find((service) => services.has(service));
      return target === undefined ? tasks.get(name) : services.get(target);
    }),
    events: move("events", (name, steps) => {
      const task = /^(?:pre|post)-(.+)$/u.exec(name)?.[1];
      const conditions = task === undefined ? undefined : tasks.get(task);
      if (conditions !== undefined || !Array.isArray(steps)) return conditions;
      const targets = steps.map((step: unknown) => mapping(step).service);
      const [first] = targets;
      return typeof first === "string" && targets.every((target) => target === first)
        ? services.get(first)
        : undefined;
    }),
    services: move("services", (name) => services.get(name)),
  };

  // A list keeps its order only if the conditional names come last and no variant adds to it.
  const kept = Object.entries(sections.services ?? {}).map(([name, value]) => {
    if (!isPlainRecord(value)) return [name, value] as const;
    const dependencies: unknown = value.depends_on;
    if (
      !Array.isArray(dependencies) ||
      recipe.variants.some(({ config }) => {
        const service = unwrap(mapping(unwrap(config.services))[name]);
        return isPlainRecord(service) && Object.hasOwn(service, "depends_on");
      })
    )
      return [name, value] as const;
    const names = dependencies.map((entry: unknown) => (typeof entry === "string" ? entry : ""));
    const first = names.findIndex((entry) => services.has(entry));
    if (first < 0 || !names.slice(first).every((entry) => services.has(entry))) return [name, value] as const;
    for (const entry of names.slice(first)) {
      const conditions = services.get(entry) ?? [];
      for (const when of conditions) {
        const placed = mapping(mapping(conditional.get(when)?.services)[name]).depends_on;
        add([when], ["services", name, "depends_on"], [...(Array.isArray(placed) ? placed : []), entry]);
      }
    }
    const { depends_on: _dependencies, ...rest } = value;
    return [name, first === 0 ? rest : { ...rest, depends_on: dependencies.slice(0, first) }] as const;
  });
  // An overlay whose only setting moved has nothing left to say.
  sections.services = Object.fromEntries(
    kept.filter(
      ([name, value]) => value === sections.services?.[name] || Object.keys(mapping(value)).length > 0,
    ),
  );

  return {
    always: {
      ...withoutKeys(authored, new Set(Object.keys(sections))),
      ...Object.fromEntries(Object.entries(sections).filter(([, value]) => Object.keys(value).length > 0)),
    },
    byCondition: new Map(
      recipe.variants.flatMap(({ when }) => {
        const config = conditional.get(when);
        return config === undefined ? [] : [[when, config] as const];
      }),
    ),
  };
};

/**
 * A service the file defines completely while the recipe's own is off belongs to the user: turning
 * the option on later must not mix the recipe's settings into it.
 */
export const ownServices = (authored: V4Wire, { base, variants }: Definitions): V4Wire => {
  const recipeServices = [base, ...variants.filter(({ selected }) => selected).map(({ config }) => config)];
  const defined = (configs: readonly V4Wire[], name: string) =>
    configs.some(({ services }) => definesService(mapping(unwrap(services))[name]));
  const services = mapping(authored.services);
  const owned = Object.entries(services).filter(
    ([name, service]) =>
      definesService(service) &&
      !defined(recipeServices, name) &&
      defined(
        variants.map(({ config }) => config),
        name,
      ),
  );
  return owned.length === 0
    ? authored
    : {
        ...authored,
        services: {
          ...services,
          ...Object.fromEntries(owned.map(([name, service]) => [name, override(service)])),
        },
      };
};
