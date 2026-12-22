import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import type { ConfigTranslateDiagnostic, RecipeOptionType } from "@lando/sdk/schema";
import type { ComposerFacts } from "./contract.ts";

type ComposerTarget = {
  readonly key: string;
  readonly phpVersion: string | undefined;
  readonly option?: RecipeOptionType;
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
  if (suffix !== undefined && !pins.includes(requested)) {
    return {
      value: major,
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
  const value = suffix === undefined ? major : requested;
  return {
    value,
    diagnostic: {
      kind: "rewritten",
      message:
        requested === value
          ? `composer_version "${requested}" moved to ${target.key}.`
          : `Converted composer_version "${requested}" to "${value}".`,
      remediation: `Review the Composer selection at ${target.key} if you need to change it.`,
    },
  };
};

const isAppserverComposerTask = (task: unknown): boolean => {
  if (!isPlainRecord(task) || task.service !== "appserver") return false;
  const command: unknown = task.cmd ?? (Array.isArray(task.cmds) ? task.cmds[0] : undefined);
  const program: unknown = Array.isArray(command) ? command[0] : command;
  return program === "composer" || program === "lando-create-project";
};

export const withRecipeServiceComposer = (
  fragment: Readonly<Record<string, unknown>>,
  composer: string | false,
  facts: ComposerFacts | undefined,
): Readonly<Record<string, unknown>> => {
  const appserver = isPlainRecord(fragment.services) ? fragment.services.appserver : undefined;
  const current = isPlainRecord(appserver) ? appserver.composer : undefined;
  const currentVersion = isPlainRecord(current) ? current.version : current;
  const selectsDefault =
    typeof composer === "string" &&
    facts?.majors[composer] !== undefined &&
    facts.majors[composer] === facts.defaultVersion;
  const updated =
    composer === currentVersion || (currentVersion === undefined && selectsDefault)
      ? fragment
      : mergeLandofiles([
          fragment,
          { services: { appserver: { composer: composer === false ? false : { version: composer } } } },
        ]);
  if (composer !== false || !isPlainRecord(updated.tooling)) return updated;
  return {
    ...updated,
    tooling: Object.fromEntries(
      Object.entries(updated.tooling).filter(([, task]) => !isAppserverComposerTask(task)),
    ),
  };
};
