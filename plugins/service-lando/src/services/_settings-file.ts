import { type MountPlan, PortablePath, mountTargetCovers } from "@lando/sdk/schema";
import type { ServiceMountIntent } from "@lando/sdk/services";
import type { SettingsIssue, SettingsRendering } from "@lando/sdk/settings";
import { ServiceConfigIssue, ServiceConfigIssues } from "./_feature-helpers.ts";

/** Landofile keys whose settings a service type writes to one file in the container. */
export type SettingsField = "ini" | "cnf";

/** The authored map, or `undefined` when it sets nothing. */
export const authoredSettings = <Settings extends object>(settings: Settings | undefined) =>
  settings === undefined || Object.keys(settings).length === 0 ? undefined : settings;

export const settingsHeader = (field: SettingsField): string =>
  `Lando writes this file from the ${field}: settings of this service in the Landofile.\nChange them there, then run lando restart.`;

export const throwAll = (issues: ReadonlyArray<ServiceConfigIssue>): void => {
  const [first, ...rest] = issues;
  if (first !== undefined) throw new ServiceConfigIssues([first, ...rest]);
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

/**
 * The read-only mount that delivers a settings file. Throws when an authored
 * mount would replace the file or a directory holding it.
 */
export const settingsFileMount = (input: {
  readonly field: SettingsField;
  readonly target: string;
  readonly content: string;
  readonly authoredMounts: ReadonlyArray<MountPlan>;
  readonly reservedMountSuggestion: string;
}): ServiceMountIntent => {
  const { field, target } = input;
  throwAll(
    input.authoredMounts
      .filter((mount) => mountTargetCovers(mount.target, target))
      .map(
        (mount) =>
          new ServiceConfigIssue(
            [field],
            `An authored mount at ${mount.target} would replace ${target}, where Lando writes this service's ${field}: settings.`,
            { reason: "settings.reserved-mount", suggestion: input.reservedMountSuggestion },
          ),
      ),
  );
  return {
    type: "inline",
    target: PortablePath.make(target),
    content: input.content,
    mode: 0o444,
    readOnly: true,
  };
};
