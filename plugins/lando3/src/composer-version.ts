import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import type { ConfigTranslateDiagnostic, RecipeOptionType } from "@lando/sdk/schema";
import type { ComposerFacts, LegacyOccurrence } from "./contract.ts";
import { spanOf } from "./service-diagnostics.ts";

type ComposerTarget = {
  readonly key: string;
  readonly phpVersion: string | undefined;
  readonly option?: RecipeOptionType;
  readonly recipeService?: { readonly currentVersion: unknown };
};

type ComposerTranslation = {
  readonly value: string | false | undefined;
  readonly diagnostic?: Required<Pick<ConfigTranslateDiagnostic, "kind" | "message" | "remediation">>;
};

export const translateComposerVersion = (
  input: unknown,
  facts: ComposerFacts | undefined,
  target: ComposerTarget,
): ComposerTranslation => {
  const accepts = (value: string | false) =>
    target.option === undefined || optionValueMatchesDescriptor(target.option, value);
  if (input === false && accepts(false)) return { value: false };
  if (input === null || input === true || input === "") return { value: undefined };
  const requested = typeof input === "number" || typeof input === "string" ? String(input) : undefined;
  // Lando 3 also accepted a floating minor line such as 2.2-latest.
  const [, major, suffix] = requested?.match(/^(\d+)(\.\d+(?:\.(?:\d+|x))?)?(?:-latest)?$/) ?? [];
  const majors = Object.keys(facts?.majors ?? {}).filter(accepts);
  if (facts === undefined || requested === undefined || major === undefined || !majors.includes(major)) {
    const defaultMajor = majors.find((item) => facts?.majors[item] === facts?.defaultVersion);
    return {
      value: undefined,
      diagnostic: {
        kind: "unsupported",
        message: `Lando 4 cannot convert this Composer ${major === undefined ? "setting" : `version "${requested}"`}.${majors.length === 0 ? "" : ` Supported Composer majors: ${majors.join(", ")}.`}`,
        remediation:
          defaultMajor === undefined
            ? "Remove composer_version or keep the app on Lando 3."
            : `Remove composer_version to use Composer ${defaultMajor}, or change it to a supported version.`,
      },
    };
  }
  const pins = facts.exactVersionsFor(target.phpVersion).filter(accepts);
  const narrowed = suffix !== undefined && !pins.includes(requested);
  const value = suffix === undefined || narrowed ? major : requested;
  const keepCurrent =
    target.recipeService !== undefined &&
    (target.recipeService.currentVersion === value ||
      (target.recipeService.currentVersion === undefined && facts.majors[value] === facts.defaultVersion));
  if (narrowed) {
    return {
      value: keepCurrent ? undefined : value,
      diagnostic: {
        kind: "needs-review",
        message: `Composer was pinned to "${requested}"; conversion selects major "${major}" instead.`,
        remediation:
          pins.length === 0
            ? "Review the Composer version before starting the app."
            : `To pin a supported exact version, set ${target.key} to ${pins.map((pin) => `"${pin}"`).join(" or ")}.`,
      },
    };
  }
  return {
    value: keepCurrent ? undefined : value,
    diagnostic: {
      kind: "rewritten",
      message: keepCurrent
        ? `Lando 4 already uses Composer ${value} on appserver; no setting is needed.`
        : requested === value
          ? `composer_version "${requested}" moved to ${target.key}.`
          : `Converted composer_version "${requested}" to "${value}".`,
      remediation: keepCurrent
        ? "Keep the existing Composer selection unless the app needs a different version."
        : `Review the Composer selection at ${target.key} if you need to change it.`,
    },
  };
};

export type RecipeComposerRequest = {
  readonly value: unknown;
  readonly phpVersion: string | undefined;
  readonly occurrence: LegacyOccurrence;
};

const appserverComposer = (fragment: Readonly<Record<string, unknown>>): unknown => {
  const appserver = isPlainRecord(fragment.services) ? fragment.services.appserver : undefined;
  return isPlainRecord(appserver) ? appserver.composer : undefined;
};

export const withRecipeServiceComposer = (
  fragment: Readonly<Record<string, unknown>>,
  request: RecipeComposerRequest,
  facts: ComposerFacts | undefined,
): {
  readonly fragment: Readonly<Record<string, unknown>>;
  readonly diagnostic?: ConfigTranslateDiagnostic;
} => {
  const current = appserverComposer(fragment);
  const currentVersion = isPlainRecord(current) ? current.version : current;
  const { value, diagnostic } = translateComposerVersion(request.value, facts, {
    key: "services.appserver.composer.version",
    phpVersion: request.phpVersion,
    recipeService: { currentVersion },
  });
  const { occurrence } = request;
  return {
    fragment:
      value === undefined
        ? fragment
        : mergeLandofiles([
            fragment,
            { services: { appserver: { composer: value === false ? false : { version: value } } } },
          ]),
    ...(diagnostic === undefined
      ? {}
      : {
          diagnostic: {
            ...diagnostic,
            sourceId: occurrence.sourceId,
            keyPath: occurrence.keyPath,
            ...spanOf(occurrence),
          },
        }),
  };
};

const toolingIn = (fragment: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> =>
  isPlainRecord(fragment.tooling) ? fragment.tooling : {};

const isAppserverComposerTask = (task: unknown): boolean => {
  if (!isPlainRecord(task) || task.service !== "appserver") return false;
  const command: unknown = task.cmd ?? (Array.isArray(task.cmds) ? task.cmds[0] : undefined);
  const program: unknown = Array.isArray(command) ? command[0] : command;
  return program === "composer" || program === "lando-create-project";
};

export const reconcileRecipeComposerTooling = (
  effective: Readonly<Record<string, unknown>>,
  layers: {
    readonly generated: Readonly<Record<string, unknown>> | undefined;
    readonly established: Readonly<Record<string, unknown>>;
    readonly authored: Readonly<Record<string, unknown>>;
  },
): { readonly fragment: Readonly<Record<string, unknown>>; readonly retained: readonly string[] } => {
  const composer = appserverComposer(effective);
  const options = isPlainRecord(effective.recipe) ? effective.recipe.options : undefined;
  const disabled =
    composer === false ||
    (composer === "{{ recipe.composer }}" && isPlainRecord(options) && options.composer === false);
  if (!disabled) return { fragment: effective, retained: [] };

  const generated = layers.generated === undefined ? {} : toolingIn(layers.generated);
  const established = toolingIn(layers.established);
  const authored = toolingIn(layers.authored);
  const discarded = new Set(
    Object.keys(generated).filter((name) => isAppserverComposerTask(generated[name])),
  );
  const tooling = new Map(Object.entries(toolingIn(effective)));
  for (const name of discarded) {
    if (!Object.hasOwn(established, name) && !Object.hasOwn(authored, name)) tooling.delete(name);
  }
  const retained: string[] = [];
  for (const [name, task] of Object.entries(established)) {
    if (Object.hasOwn(authored, name)) continue;
    if (discarded.has(name) || isAppserverComposerTask(task)) tooling.set(name, task);
    if (isAppserverComposerTask(task)) retained.push(name);
  }
  return discarded.size === 0 && retained.length === 0
    ? { fragment: effective, retained }
    : { fragment: { ...effective, tooling: Object.fromEntries(tooling) }, retained };
};
