import { Schema } from "effect";
import { LandofileSourceValue } from "./landofile-source.ts";

export const ConfigUpgradeId = Schema.String.pipe(
  Schema.check(Schema.isMinLength(3)),
  Schema.check(Schema.isMaxLength(128)),
  Schema.check(
    Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*$/u, {
      message: "Config upgrade ids must be namespaced, for example plugin-id.change.",
    }),
  ),
).annotate({
  identifier: "ConfigUpgradeId",
  description: "Namespaced plugin contribution id, for example service-lando.php-trixie.",
  examples: ["plugin.change"],
});
export type ConfigUpgradeId = typeof ConfigUpgradeId.Type;

export const ConfigUpgradeOp = Schema.Literals(["set", "unset", "append"]).annotate({
  identifier: "ConfigUpgradeOp",
  description: "YamlEdit operation applied under each matched service.",
});
export type ConfigUpgradeOp = typeof ConfigUpgradeOp.Type;

export const ConfigUpgradeChange = Schema.Struct({
  op: ConfigUpgradeOp.annotate({ description: "Edit operation relative to the matched service." }),
  path: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1)),
    Schema.check(Schema.isMaxLength(512)),
  ).annotate({
    description: "Config selector relative to the matched service, for example environment.FOO.",
  }),
  value: Schema.optionalKey(LandofileSourceValue).annotate({
    description: "Value for set and append. Unset ignores it.",
  }),
}).annotate({
  identifier: "ConfigUpgradeChange",
  description: "One declarative Landofile edit relative to a matched service.",
});
export type ConfigUpgradeChange = typeof ConfigUpgradeChange.Type;

export const ConfigUpgradeFieldAbsent = Schema.Struct({
  absent: Schema.Literal(true).annotate({ description: "The field is missing on the matched service." }),
});
export const ConfigUpgradeFieldEquals = Schema.Struct({
  equals: LandofileSourceValue.annotate({ description: "The field equals this JSON value." }),
});
export const ConfigUpgradeFieldConstraint = Schema.Union([
  ConfigUpgradeFieldAbsent,
  ConfigUpgradeFieldEquals,
]).annotate({
  identifier: "ConfigUpgradeFieldConstraint",
  description: "A field that must be absent, or equal a value, on the matched service.",
});
export type ConfigUpgradeFieldConstraint = typeof ConfigUpgradeFieldConstraint.Type;

export const ConfigUpgradeAppliesTo = Schema.Struct({
  recipes: Schema.optionalKey(
    Schema.Array(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))).check(Schema.isMaxLength(64)),
  ).annotate({
    description: "Recipe ids that match. Omitted means any recipe, including none.",
  }),
  serviceTypes: Schema.optionalKey(
    Schema.Array(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))).check(Schema.isMaxLength(64)),
  ).annotate({
    description: "Service type ids without a version, for example php. Omitted means any type.",
  }),
  versions: Schema.optionalKey(
    Schema.Array(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))).check(Schema.isMaxLength(64)),
  ).annotate({
    description: "Service type versions, for example 8.3. Omitted means any version.",
  }),
  fields: Schema.optionalKey(
    Schema.Record(Schema.String.pipe(Schema.check(Schema.isMinLength(1))), ConfigUpgradeFieldConstraint).pipe(
      Schema.check(Schema.isMaxProperties(32)),
    ),
  ).annotate({
    description: "Selectors relative to the service that must be absent or equal a value.",
  }),
  image: Schema.optionalKey(Schema.Literals(["stock", "custom"])).annotate({
    description: "Match stock typed images, or services with an authored image or build context.",
  }),
}).annotate({
  identifier: "ConfigUpgradeAppliesTo",
  description: "Declarative match against the effective resolved Landofile.",
});
export type ConfigUpgradeAppliesTo = typeof ConfigUpgradeAppliesTo.Type;

export const ConfigUpgrade = Schema.Struct({
  id: ConfigUpgradeId.annotate({ description: "Unique contribution id across every loaded plugin." }),
  reason: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1)),
    Schema.check(Schema.isMaxLength(2_000)),
  ).annotate({
    description: "Why the user should apply this upgrade.",
  }),
  docsUrl: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(2_000)))).annotate({
    description: "Optional documentation URL.",
  }),
  appliesTo: Schema.optionalKey(ConfigUpgradeAppliesTo).annotate({
    description: "When omitted, every service in the resolved Landofile matches.",
  }),
  changes: Schema.Array(ConfigUpgradeChange)
    .pipe(Schema.check(Schema.isMinLength(1)), Schema.check(Schema.isMaxLength(32)))
    .annotate({
      description: "Edits applied under each matched service. Paths stay relative to that service.",
    }),
  rebuild: Schema.Boolean.annotate({
    description: "Whether applying this upgrade needs `lando rebuild` before it takes effect.",
  }),
}).annotate({
  identifier: "ConfigUpgrade",
  description:
    "A plugin-registered Landofile upgrade recommendation. Entries are data only; core never runs plugin code to list, document, or apply them.",
});
export type ConfigUpgrade = typeof ConfigUpgrade.Type;

export const ConfigUpgradeStatus = Schema.Literals(["pending", "conflicting", "dismissed"]).annotate({
  identifier: "ConfigUpgradeStatus",
  description:
    "pending is applyable, conflicting targets the same path as another upgrade with a different value, dismissed stays listed after the user hid the notice.",
});
export type ConfigUpgradeStatus = typeof ConfigUpgradeStatus.Type;

export const ConfigUpgradeListing = Schema.Struct({
  id: ConfigUpgradeId,
  reason: Schema.String,
  docsUrl: Schema.optionalKey(Schema.String),
  rebuild: Schema.Boolean,
  services: Schema.Array(Schema.String).annotate({ description: "Matched service names, sorted." }),
  status: ConfigUpgradeStatus,
  command: Schema.String.annotate({
    description: "Exact CLI command that applies this upgrade.",
  }),
}).annotate({
  identifier: "ConfigUpgradeListing",
  description: "One evaluated upgrade as listing, doctor, MCP, and the start notice read it.",
});
export type ConfigUpgradeListing = typeof ConfigUpgradeListing.Type;

export const ConfigUpgradeListResult = Schema.Struct({
  upgrades: Schema.Array(ConfigUpgradeListing).annotate({
    description: "Pending, conflicting, and dismissed upgrades, sorted by id.",
  }),
}).annotate({
  identifier: "ConfigUpgradeListResult",
  description: "Listing of recommended Landofile upgrades for the current app.",
});
export type ConfigUpgradeListResult = typeof ConfigUpgradeListResult.Type;

export const ConfigUpgradeApplyResult = Schema.Struct({
  id: ConfigUpgradeId,
  changed: Schema.Boolean.annotate({ description: "False when the write was a no-op or a dry run preview." }),
  dryRun: Schema.Boolean,
  rebuild: Schema.Boolean,
  file: Schema.String.annotate({ description: "Authored file that would be or was written." }),
  services: Schema.Array(Schema.String),
  snippet: Schema.optionalKey(Schema.String).annotate({
    description: "YAML to add by hand when the file cannot be edited in place.",
  }),
}).annotate({
  identifier: "ConfigUpgradeApplyResult",
  description: "Outcome of applying or dismissing one Landofile upgrade.",
});
export type ConfigUpgradeApplyResult = typeof ConfigUpgradeApplyResult.Type;

export const ConfigUpgradeDismissResult = Schema.Struct({
  id: ConfigUpgradeId,
  dismissed: Schema.Literal(true),
}).annotate({
  identifier: "ConfigUpgradeDismissResult",
  description: "Outcome of hiding the start notice for one upgrade.",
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
