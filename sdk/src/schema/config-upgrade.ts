import { Schema } from "effect";
import { parseConfigSelector } from "./validation-issue.ts";

export const ConfigUpgradeId = Schema.String.pipe(
  Schema.check(Schema.isMaxLength(128)),
  Schema.check(
    Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*$/u, {
      message: "Config upgrade ids must be namespaced, for example plugin-id.change.",
    }),
  ),
).annotate({
  identifier: "ConfigUpgradeId",
  description: "Upgrade id, namespaced by its plugin and unique across loaded plugins.",
  examples: ["plugin.change"],
});
export type ConfigUpgradeId = typeof ConfigUpgradeId.Type;

const keysOf = (path: string): readonly string[] | undefined => {
  const keys: string[] = [];
  for (const segment of parseConfigSelector(path) ?? []) {
    if (segment._tag !== "Key") return undefined;
    keys.push(segment.key);
  }
  return keys.length === 0 ? undefined : keys;
};

const ConfigUpgradePath = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.makeFilter((path) => keysOf(path) !== undefined, {
    message: "Use map keys only, for example `environment.NAME`. List entries cannot be addressed.",
  }),
);

const startsWith = (path: readonly string[], prefix: readonly string[]) =>
  prefix.every((key, index) => path[index] === key);

/** Overlapping changes undo each other, so the upgrade would stay needed after it is applied. */
const changesAreIndependent = (changes: ReadonlyArray<{ readonly path: string }>): boolean => {
  const paths = changes.map(({ path }) => keysOf(path) ?? []);
  return paths.every((path, index) =>
    paths.slice(index + 1).every((other) => !startsWith(path, other) && !startsWith(other, path)),
  );
};

export const ConfigUpgradeChange = Schema.Struct({
  op: Schema.Literals(["set", "unset"]).annotate({
    description:
      "`set` writes `value` when the path has no value. `unset` removes the path while it still equals `value`.",
  }),
  path: ConfigUpgradePath.annotate({
    description: "Key-only selector, relative to the service in a manifest entry.",
  }),
  value: Schema.Json.annotate({ description: "Value to write, or the value to remove." }),
}).annotate({
  identifier: "ConfigUpgradeChange",
  description: "One Landofile edit. It never replaces or removes a different value the user chose.",
});
export type ConfigUpgradeChange = typeof ConfigUpgradeChange.Type;

const ConfigUpgradeFieldConstraint = Schema.Union([
  Schema.Struct({ absent: Schema.Literal(true) }),
  Schema.Struct({ equals: Schema.Json }),
]);

const Names = Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(64)));

export const ConfigUpgradeAppliesTo = Schema.Struct({
  recipes: Names.annotate({ description: "Matching recipe ids." }),
  serviceTypes: Names.annotate({ description: "Matching service types without a version, for example php." }),
  versions: Names.annotate({ description: "Matching service type versions, for example 8.3." }),
  fields: Schema.optionalKey(
    Schema.Record(ConfigUpgradePath, ConfigUpgradeFieldConstraint).check(Schema.isMaxProperties(32)),
  ).annotate({
    description: "Key-only selectors relative to the service that must be absent or equal a value.",
  }),
  image: Schema.optionalKey(Schema.Literals(["stock", "custom"])).annotate({
    description: "Whether the service uses its type's own image or one the Landofile supplies.",
  }),
}).annotate({
  identifier: "ConfigUpgradeAppliesTo",
  description: "Conditions on the effective service. All given keys must match.",
});
export type ConfigUpgradeAppliesTo = typeof ConfigUpgradeAppliesTo.Type;

const DocsUrl = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))).annotate({
  description: "Documentation for the change.",
});

export const ConfigUpgrade = Schema.Struct({
  id: ConfigUpgradeId,
  reason: Schema.NonEmptyString.check(Schema.isMaxLength(2_000)).annotate({
    description: "Why the user should apply this upgrade.",
  }),
  docsUrl: DocsUrl,
  appliesTo: Schema.optionalKey(ConfigUpgradeAppliesTo).annotate({
    description: "Services the upgrade applies to; every service when omitted.",
  }),
  changes: Schema.Array(ConfigUpgradeChange)
    .check(
      Schema.isMinLength(1),
      Schema.isMaxLength(32),
      Schema.makeFilter(changesAreIndependent, {
        message: "Config upgrade changes must not repeat or contain each other's path.",
      }),
    )
    .annotate({ description: "Edits for each matched service." }),
}).annotate({
  identifier: "ConfigUpgrade",
  description: "A Landofile change a plugin recommends. It is data: no plugin code runs to read or apply it.",
});
export type ConfigUpgrade = typeof ConfigUpgrade.Type;

export const ConfigUpgradeListing = Schema.Struct({
  id: ConfigUpgradeId,
  reason: Schema.String,
  docsUrl: DocsUrl,
  status: Schema.Literals(["pending", "dismissed"]),
  changes: Schema.Array(ConfigUpgradeChange).annotate({
    description: "Edits the app still needs, with full Landofile paths.",
  }),
  conflictsWith: Schema.optionalKey(Schema.Array(ConfigUpgradeId)).annotate({
    description: "Other pending upgrades that set a different value at the same path. Apply one of them.",
  }),
  command: Schema.String.annotate({ description: "Command that applies this upgrade." }),
}).annotate({
  identifier: "ConfigUpgradeListing",
  description: "One upgrade the app still needs.",
});
export type ConfigUpgradeListing = typeof ConfigUpgradeListing.Type;

export const ConfigUpgradeListResult = Schema.Struct({
  upgrades: Schema.Array(ConfigUpgradeListing).annotate({
    description: "Upgrades the app still needs, sorted by id.",
  }),
}).annotate({
  identifier: "ConfigUpgradeListResult",
  description: "Recommended Landofile upgrades for the current app.",
});
export type ConfigUpgradeListResult = typeof ConfigUpgradeListResult.Type;

export const ConfigUpgradeApplyResult = Schema.Struct({
  id: ConfigUpgradeId,
  changed: Schema.Boolean.annotate({
    description: "Whether the file changed, or would change when `dryRun` is true.",
  }),
  dryRun: Schema.Boolean,
  filePath: Schema.String.annotate({ description: "Landofile the command writes." }),
  changes: Schema.Array(ConfigUpgradeChange).annotate({
    description:
      "Edits written, or that would be written when `dryRun` is true, with full Landofile paths. Empty when nothing changed.",
  }),
}).annotate({
  identifier: "ConfigUpgradeApplyResult",
  description: "Outcome of applying one upgrade.",
});
export type ConfigUpgradeApplyResult = typeof ConfigUpgradeApplyResult.Type;

export const ConfigUpgradeDismissResult = Schema.Struct({
  id: ConfigUpgradeId,
  dismissed: Schema.Literal(true),
}).annotate({
  identifier: "ConfigUpgradeDismissResult",
  description: "Outcome of dismissing one upgrade.",
});
export type ConfigUpgradeDismissResult = typeof ConfigUpgradeDismissResult.Type;

export const ConfigUpgradeCommandResult = Schema.Union([
  ConfigUpgradeListResult,
  ConfigUpgradeApplyResult,
  ConfigUpgradeDismissResult,
]).annotate({
  identifier: "ConfigUpgradeCommandResult",
  description: "Result of `lando app:config:upgrade`.",
});
export type ConfigUpgradeCommandResult = typeof ConfigUpgradeCommandResult.Type;
