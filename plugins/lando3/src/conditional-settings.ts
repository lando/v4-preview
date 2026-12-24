/**
 * Converted settings that only make sense while a recipe option is on.
 *
 * A recipe variant can define a service or task the rest of the recipe does not. When the Lando 3
 * file customizes one, the customization has to appear and disappear with it: left unconditional, it
 * would become a partial service, or a route to a service that no longer exists, as soon as the
 * option changes.
 */
import { isLandofileOverride, isPlainRecord, override } from "@lando/sdk/landofile";
import { equal } from "./layer-delta-values.ts";
import { type V4Wire, definesService, mapping } from "./lowering-contract.ts";

export interface ConditionalSettings {
  /** Settings that hold for every option. */
  readonly always: V4Wire;
  /** Settings to apply with a recipe variant, by that variant's own condition. */
  readonly byCondition: ReadonlyMap<string, V4Wire>;
  /** References to a conditional service that no condition can hold, still in `always`. */
  readonly ungated: readonly UngatedReference[];
}

/** One event step or dependency that needs a service only a recipe variant defines. */
export interface UngatedReference {
  readonly path: readonly (string | number)[];
  readonly service: string;
  readonly when: readonly string[];
}

export interface Definitions {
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
      if (defines(unwrap(value)) && !defines(mapping(base[section])[name]) && !defines(unwrap(own[name])))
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

/** The task an event runs around. */
const bracketedTask = (event: string): string | undefined => /^(?:pre|post)-(.+)$/u.exec(event)?.[1];

const taskTargets = (task: V4Wire): readonly string[] =>
  [task, ...(Array.isArray(task.cmds) ? task.cmds : [])].flatMap((entry: unknown) => {
    const { service } = mapping(entry);
    return typeof service === "string" ? [service] : [];
  });

const stepService = (step: unknown): string => {
  const { service } = mapping(step);
  return typeof service === "string" ? service : "";
};

/** The settings without what needs one of these services or tasks. */
export const withoutServices = (
  settings: V4Wire,
  services: ReadonlySet<string>,
  tasks: ReadonlySet<string> = new Set(),
): V4Wire => {
  if (services.size === 0 && tasks.size === 0) return settings;
  const filled = (entries: readonly (readonly [string, unknown])[]) =>
    entries.filter(([, value]) => !Array.isArray(value) || value.length > 0);
  const sections = {
    services: Object.entries(mapping(settings.services)).flatMap(([name, service]) => {
      if (services.has(name)) return [];
      if (!isPlainRecord(service) || service.depends_on === undefined) return [[name, service] as const];
      const { depends_on: written, ...rest } = service;
      const dependencies: unknown = isLandofileOverride(written) ? written.value : written;
      const kept: unknown = Array.isArray(dependencies)
        ? dependencies.filter((entry: unknown) => typeof entry !== "string" || !services.has(entry))
        : isPlainRecord(dependencies)
          ? withoutKeys(dependencies, services)
          : dependencies;
      const removed =
        !equal(kept, dependencies) && (Array.isArray(kept) ? kept : Object.keys(mapping(kept))).length === 0;
      return removed && Object.keys(rest).length === 0
        ? []
        : [
            [
              name,
              removed ? rest : { ...rest, depends_on: isLandofileOverride(written) ? override(kept) : kept },
            ] as const,
          ];
    }),
    proxy: Object.entries(withoutKeys(mapping(settings.proxy), services)),
    tooling: Object.entries(mapping(settings.tooling)).filter(
      ([name, task]) =>
        !isPlainRecord(task) ||
        !(tasks.has(name) || taskTargets(task).some((target) => services.has(target))),
    ),
    events: filled(
      Object.entries(mapping(settings.events))
        .filter(([name]) => !tasks.has(bracketedTask(name) ?? ""))
        .map(([name, steps]) => [
          name,
          Array.isArray(steps) ? steps.filter((step: unknown) => !services.has(stepService(step))) : steps,
        ]),
    ),
  };
  return {
    ...withoutKeys(settings, new Set(Object.keys(sections))),
    ...Object.fromEntries(
      Object.entries(sections).flatMap(([section, entries]) =>
        entries.length === 0 ? [] : [[section, Object.fromEntries(entries)]],
      ),
    ),
  };
};

/** The settings that apply at the current options: without those for variants that are switched off. */
export const settingsInForce = (authored: V4Wire, recipe: Definitions): V4Wire => {
  const off = (section: keyof typeof PATHS) =>
    new Set(
      [...variantOnly(recipe, authored, section)].flatMap(([name, variants]) =>
        variants.some(({ selected }) => selected) ? [] : [name],
      ),
    );
  return withoutServices(authored, off("services"), off("tooling"));
};

/** Separate the settings that depend on a service or task only the recipe's variants define. */
export const conditionalSettings = (authored: V4Wire, recipe: Definitions): ConditionalSettings => {
  const conditionsOf = (names: ReturnType<typeof variantOnly>) =>
    new Map(
      [...names].map(([name, variants]) => [name, [...new Set(variants.map(({ when }) => when))]] as const),
    );
  const services = conditionsOf(variantOnly(recipe, authored, "services"));
  const tasks = conditionsOf(variantOnly(recipe, authored, "tooling"));
  if (services.size === 0 && tasks.size === 0)
    return { always: authored, byCondition: new Map(), ungated: [] };

  const ungated: UngatedReference[] = [];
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
    conditionsFor: (name: string, value: unknown) => readonly string[] | undefined,
  ) => {
    const moved = new Set<string>();
    const values = mapping(authored[section]);
    for (const [name, value] of Object.entries(values)) {
      const conditions = conditionsFor(name, value);
      if (conditions === undefined) continue;
      add(conditions, [section, name], value);
      moved.add(name);
    }
    return withoutKeys(values, moved);
  };
  const variantSets = (...path: readonly string[]) =>
    recipe.variants.some(
      ({ config }) => path.reduce<unknown>((value, key) => mapping(unwrap(value))[key], config) !== undefined,
    );

  /** Report uses of a conditional service from settings that follow other conditions. */
  const outside = (needs: readonly UngatedReference[], conditions: readonly string[]) =>
    ungated.push(...needs.filter(({ when }) => !conditions.every((condition) => when.includes(condition))));
  const needed = (names: readonly string[], path: (index: number) => UngatedReference["path"]) =>
    names.flatMap((service, index): readonly UngatedReference[] => {
      const when = services.get(service);
      return when === undefined ? [] : [{ path: path(index), service, when }];
    });
  const dependencyNames = (dependencies: unknown): readonly string[] =>
    Array.isArray(dependencies)
      ? dependencies.map((entry: unknown) => (typeof entry === "string" ? entry : ""))
      : Object.keys(mapping(dependencies));
  const dependencyUses = (name: string, service: unknown) => {
    const { depends_on: dependencies } = mapping(service);
    const names = dependencyNames(dependencies);
    return needed(names, (index) => [
      "services",
      name,
      "depends_on",
      Array.isArray(dependencies) ? index : (names[index] ?? ""),
    ]);
  };

  const events = Object.entries(mapping(authored.events)).flatMap(([name, steps]) => {
    const task = bracketedTask(name);
    const whole = task === undefined ? undefined : tasks.get(task);
    const needs = needed(Array.isArray(steps) ? steps.map(stepService) : [], (index) => [
      "events",
      name,
      index,
    ]);
    if (whole !== undefined) {
      add(whole, ["events", name], steps);
      outside(needs, whole);
      return [];
    }
    if (!Array.isArray(steps)) return [[name, steps] as const];
    const [first] = needs;
    if (first === undefined) return [[name, steps] as const];
    // A list replaces the one below it, so the condition holds the complete list. Only one can win.
    if (variantSets("events", name) || needs.some(({ when }) => !equal(when, first.when))) {
      ungated.push(...needs);
      return [[name, steps] as const];
    }
    add(first.when, ["events", name], steps);
    const kept = steps.filter((step: unknown) => !services.has(stepService(step)));
    return kept.length === 0 ? [] : [[name, kept] as const];
  });

  const sections: Record<string, V4Wire> = {
    proxy: move("proxy", (name) => services.get(name)),
    tooling: move("tooling", (name, task) => {
      if (!isPlainRecord(task)) return undefined;
      const needs = needed(taskTargets(task), () => ["tooling", name]);
      const conditions = tasks.get(name) ?? needs[0]?.when;
      if (conditions !== undefined) outside(needs, conditions);
      return conditions;
    }),
    events: Object.fromEntries(events),
    services: move("services", (name, service) => {
      const conditions = services.get(name);
      if (conditions !== undefined) outside(dependencyUses(name, service), conditions);
      return conditions;
    }),
  };

  const kept = Object.entries(sections.services ?? {}).map(([name, value]) => {
    if (!isPlainRecord(value)) return [name, value] as const;
    const dependencies: unknown = value.depends_on;
    const listed = Array.isArray(dependencies);
    const names = dependencyNames(dependencies);
    const first = names.findIndex((entry) => services.has(entry));
    if (first < 0) return [name, value] as const;
    // A list keeps its order only if the conditional names come last and no variant adds to it.
    if (
      variantSets("services", name, "depends_on") ||
      (listed && !names.slice(first).every((entry) => services.has(entry)))
    ) {
      ungated.push(...dependencyUses(name, value));
      return [name, value] as const;
    }
    const path = ["services", name, "depends_on"];
    for (const entry of names)
      for (const when of services.get(entry) ?? []) {
        const placed = mapping(mapping(conditional.get(when)?.services)[name]).depends_on;
        add(
          [when],
          path,
          listed
            ? [...(Array.isArray(placed) ? placed : []), entry]
            : { ...mapping(placed), [entry]: mapping(dependencies)[entry] },
        );
      }
    const { depends_on: _dependencies, ...rest } = value;
    const always = listed
      ? dependencies.slice(0, first)
      : withoutKeys(mapping(dependencies), new Set(services.keys()));
    return [name, Object.keys(always).length === 0 ? rest : { ...rest, depends_on: always }] as const;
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
    ungated,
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
