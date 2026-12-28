import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import type { ConfigTranslateDiagnostic, RecipeOptionType, RecipeOptionValue } from "@lando/sdk/schema";
import type { ComposerFacts, LegacyOccurrence } from "./contract.ts";
import type { V4Wire } from "./lowering-contract.ts";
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
  const [, requestedMajor, suffix] = requested?.match(/^(\d+)(\.\d+(?:\.(?:\d+|x))?)?(?:-latest)?$/) ?? [];
  const upgrade = requestedMajor === "1" && facts?.majors["1"] === undefined && accepts("2");
  const major = upgrade ? "2" : requestedMajor;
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
  const blockedByPhp =
    target.phpVersion !== undefined &&
    !pins.includes(requested) &&
    accepts(requested) &&
    facts.exactVersionsFor(undefined).includes(requested);
  const narrowed = upgrade || (suffix !== undefined && !pins.includes(requested));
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
        message: upgrade
          ? `Lando 4 doesn't ship Composer "${requested}"; conversion selects major "2" instead.`
          : blockedByPhp
            ? `Composer "${requested}" isn't available for PHP ${target.phpVersion}; conversion selects major "${major}" instead.`
            : `Composer was pinned to "${requested}"; conversion selects major "${major}" instead.`,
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

/** The Composer to use instead of an exact version that the PHP version can't run. */
export const incompatibleComposerPin = (
  pin: unknown,
  php: string | undefined,
  facts: ComposerFacts | undefined,
) => {
  if (
    typeof pin !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(pin) ||
    php === undefined ||
    facts === undefined ||
    facts.exactVersionsFor(php).includes(pin)
  ) {
    return undefined;
  }
  const [value] = Object.entries(facts.majors).find(([, version]) => version === facts.defaultVersion) ?? [];
  return value === undefined
    ? undefined
    : {
        value,
        diagnostic: {
          kind: "needs-review" as const,
          message: `PHP ${php} can't run Composer ${pin}, so this changed to Composer ${value}.`,
          remediation: `If the app needs an exact version, pin one that runs on PHP ${php}.`,
        },
      };
};

export type RecipeComposerRequest = {
  readonly value: unknown;
  readonly phpVersion: string | undefined;
  readonly occurrence: LegacyOccurrence;
};

const appserverOf = (fragment: V4Wire) =>
  isPlainRecord(fragment.services) && isPlainRecord(fragment.services.appserver)
    ? fragment.services.appserver
    : undefined;

/** The PHP version the appserver runs, whether or not its type still follows the recipe option. */
export const recipePhpVersion = (
  fragment: V4Wire | undefined,
  options: Readonly<Record<string, RecipeOptionValue>>,
): string | undefined => {
  const type = fragment === undefined ? undefined : appserverOf(fragment)?.type;
  if (fragment === undefined || type === "php:{{ recipe.php }}")
    return typeof options.php === "string" ? options.php : undefined;
  return typeof type === "string" ? /^php:(\d+\.\d+)$/.exec(type)?.[1] : undefined;
};

export const recipeComposerVersion = (fragment: V4Wire): unknown => {
  const composer = appserverOf(fragment)?.composer;
  return isPlainRecord(composer) ? composer.version : composer;
};

const setServiceComposer = (fragment: V4Wire, value: string | false): V4Wire =>
  mergeLandofiles([
    fragment,
    { services: { appserver: { composer: value === false ? false : { version: value } } } },
  ]);

export const withRecipeServiceComposer = (
  fragments: { readonly generated: V4Wire; readonly current: V4Wire | undefined },
  request: RecipeComposerRequest,
  facts: ComposerFacts | undefined,
): { readonly fragment: V4Wire; readonly diagnostic?: ConfigTranslateDiagnostic } => {
  const { generated, current } = fragments;
  const { value, diagnostic } = translateComposerVersion(request.value, facts, {
    key: "services.appserver.composer.version",
    phpVersion: request.phpVersion,
    recipeService: { currentVersion: recipeComposerVersion(current ?? generated) },
  });
  const { occurrence } = request;
  return {
    fragment: value === undefined ? generated : setServiceComposer(generated, value),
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

export const isAppserverComposerTask = (task: unknown): boolean => {
  if (!isPlainRecord(task) || task.service !== "appserver") return false;
  const command: unknown = task.cmd ?? (Array.isArray(task.cmds) ? task.cmds[0] : undefined);
  const program: unknown = Array.isArray(command) ? command[0] : command;
  return program === "composer" || program === "lando-create-project";
};

export const withoutComposerTooling = (fragment: V4Wire): V4Wire => {
  const tooling = isPlainRecord(fragment.tooling) ? fragment.tooling : {};
  return {
    ...fragment,
    tooling: Object.fromEntries(Object.entries(tooling).filter(([, task]) => !isAppserverComposerTask(task))),
  };
};
