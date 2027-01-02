import { type MountPlan, PortablePath, mountTargetCovers } from "@lando/sdk/schema";
import type { ServiceMountIntent } from "@lando/sdk/services";
import type { SettingsIssue, SettingsRendering } from "@lando/sdk/settings";
import { ServiceConfigIssue, ServiceConfigIssues } from "./_feature-helpers.ts";

/** Landofile keys that carry server or runtime settings. */
export type SettingsField = "ini" | "cnf" | "conf";

/** The authored map, or `undefined` when it sets nothing. */
export const authoredSettings = <Settings extends object>(settings: Settings | undefined) =>
  settings === undefined || Object.keys(settings).length === 0 ? undefined : settings;

export const settingsHeader = (field: SettingsField): string =>
  `Lando writes this file from the ${field}: settings of this service in the Landofile.\nChange them there, then run lando restart.`;

export const throwAll = (issues: ReadonlyArray<ServiceConfigIssue>): void => {
  const [first, ...rest] = issues;
  if (first !== undefined) throw new ServiceConfigIssues([first, ...rest]);
};

/**
 * What is wrong with a setting's name: Lando manages it, or another key in the map is the
 * same setting to the server, whose names compare through `nameOf`.
 */
export const settingNameIssue = (input: {
  readonly field: SettingsField;
  readonly noun: "option" | "setting";
  readonly settings: object;
  readonly nameOf: (key: string) => string;
  /** Managed names, and what to do instead of setting each. */
  readonly managed: ReadonlyMap<string, string>;
  readonly sameNameRule: string;
}): ((key: string) => ServiceConfigIssue | undefined) => {
  const { field, noun, nameOf } = input;
  const spellings = Map.groupBy(Object.keys(input.settings).sort(), nameOf);
  return (key) => {
    const name = nameOf(key);
    const issue = (message: string, reason: string, suggestion: string) =>
      new ServiceConfigIssue([field, key], message, { reason, suggestion });
    const managed = input.managed.get(name);
    if (managed !== undefined)
      return issue(`${field} sets ${key}, which Lando manages.`, "settings.managed-key", managed);
    const names = spellings.get(name) ?? [];
    return names.length < 2
      ? undefined
      : issue(
          `${field} sets one ${noun} under ${names.length} names: ${names.join(" and ")}. ${input.sameNameRule}, so only one of them would apply.`,
          "settings.not-repeatable",
          `Keep one spelling, ${name}, in every Landofile that sets it.`,
        );
  };
};

const settingsIssue =
  (field: SettingsField) =>
  ({ path, message, suggestion, reason }: SettingsIssue): ServiceConfigIssue =>
    new ServiceConfigIssue([field, ...path], message, {
      reason,
      ...(suggestion === undefined ? {} : { suggestion }),
    });

/** What a rendering refused, at each setting's authored path. */
export const settingsRenderingIssues = (
  field: SettingsField,
  rendering: SettingsRendering,
): ReadonlyArray<ServiceConfigIssue> =>
  rendering._tag === "Invalid" ? rendering.issues.map(settingsIssue(field)) : [];

/** The text of a rendering, or its issues thrown together. */
export const settingsText = (field: SettingsField, rendering: SettingsRendering): string => {
  if (rendering._tag === "Rendered") return rendering.text;
  const [first, ...rest] = rendering.issues;
  throw new ServiceConfigIssues([settingsIssue(field)(first), ...rest.map(settingsIssue(field))]);
};

/** Refuse an authored mount that would replace a file Lando mounts, or a directory holding it. */
export const assertMountTargetFree = (input: {
  readonly path: ReadonlyArray<string>;
  readonly target: string;
  /** What Lando does with the file, such as `writes this service's ini: settings`. */
  readonly holds: string;
  readonly authoredMounts: ReadonlyArray<{ readonly target: string }>;
  readonly suggestion: string;
}): void =>
  throwAll(
    input.authoredMounts
      .filter((mount) => mountTargetCovers(mount.target, input.target))
      .map(
        (mount) =>
          new ServiceConfigIssue(
            input.path,
            `An authored mount at ${mount.target} would replace ${input.target}, where Lando ${input.holds}.`,
            { reason: "settings.reserved-mount", suggestion: input.suggestion },
          ),
      ),
  );

/** The read-only mount that delivers a settings file, refused by `assertMountTargetFree`. */
export const settingsFileMount = (input: {
  readonly field: SettingsField | "xhprof";
  readonly target: string;
  readonly content: string;
  readonly authoredMounts: ReadonlyArray<MountPlan>;
  readonly reservedMountSuggestion: string;
}): ServiceMountIntent => {
  const { field, target } = input;
  assertMountTargetFree({
    path: [field],
    target,
    holds: `writes this service's ${field}: settings`,
    authoredMounts: input.authoredMounts,
    suggestion: input.reservedMountSuggestion,
  });
  return {
    type: "inline",
    target: PortablePath.make(target),
    content: input.content,
    mode: 0o444,
    readOnly: true,
  };
};
