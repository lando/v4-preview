import { Schema } from "effect";
import { LauncherServiceFacts } from "../../engine/src/planner/launchers.ts";
import { ToolingProvenance } from "../../engine/src/planner/tooling-provenance.ts";
import { DependencyEnvironmentJob } from "../../sdk/src/schema/dependency-environment.ts";
import {
  AppPlan,
  AppliedAppPlan,
  CommandSpec,
  CompiledToolingTask,
  CurrentExecutableAppPlan,
  ParsedPendingSite,
} from "../../sdk/src/schema/index.ts";
import { getJsonSchemaWithDeprecations } from "../../sdk/src/schema/json-schema-deprecations.ts";
import {
  DataStoreOwnershipIntent,
  ServiceBuildAcquisition,
  ServiceBuildStepAdvisory,
  ServiceCaFileDescriptor,
} from "../../sdk/src/services/features.ts";
import { unrepresentedFilters } from "./filter-audit.ts";

const [plannedUser, eachWriter] = DataStoreOwnershipIntent.members;
const dataTree = Schema.Union([
  Schema.Struct({ target: Schema.String, ...plannedUser.fields }),
  Schema.Struct({ target: Schema.String, ...eachWriter.fields }),
  Schema.Struct({
    target: Schema.String,
    seededOwners: plannedUser.fields.seededOwners,
    owner: Schema.optionalKey(Schema.Never),
  }),
]);
const strings = Schema.Array(Schema.String);
const stringMap = Schema.Record(Schema.String, Schema.String);
const rawMap = Schema.Record(Schema.String, Schema.Unknown);
const serviceFeatures = Schema.Struct({
  featureIds: Schema.optionalKey(strings),
  dataTrees: Schema.optionalKey(Schema.Array(dataTree)),
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        phase: Schema.String,
        command: CommandSpec,
        user: Schema.optionalKey(Schema.String),
        buildKeyInputs: Schema.optionalKey(rawMap),
        caFiles: Schema.optionalKey(Schema.Array(ServiceCaFileDescriptor)),
        laterStepEnvironment: Schema.optionalKey(stringMap),
        acquisitions: Schema.optionalKey(Schema.Array(ServiceBuildAcquisition)),
        dependsOn: Schema.optionalKey(strings),
        advisory: Schema.optionalKey(ServiceBuildStepAdvisory),
      }),
    ),
  ),
});
const effectiveTooling = Schema.Struct({
  version: Schema.optionalKey(Schema.Literal(2)),
  tasks: Schema.Record(Schema.String, CompiledToolingTask),
  internalNames: strings,
  connectionClients: Schema.optionalKey(stringMap),
  launcherServices: Schema.optionalKey(LauncherServiceFacts),
  provenance: Schema.optionalKey(ToolingProvenance),
  collisions: Schema.optionalKey(Schema.Record(Schema.String, strings)),
  disabledSources: Schema.optionalKey(stringMap),
});
const invocation = Schema.Struct({
  ...ParsedPendingSite.fields,
  template: Schema.Unknown,
  expression: Schema.String,
  captures: rawMap,
});
const nonStructuredExtensions = {
  CommandSupervision: Schema.Literal("service-run"),
  CertsProvenance: Schema.Literals(["none", "custom"]),
};
const extensions = {
  ServiceFeatures: serviceFeatures,
  EffectiveTooling: effectiveTooling,
  InvocationAuthority: Schema.Struct({
    sites: Schema.Array(invocation),
    environmentSites: Schema.optionalKey(Schema.Array(invocation)),
  }),
  EnvironmentKeys: Schema.Struct({ keys: strings }),
  DependencyEnvironment: DependencyEnvironmentJob,
  GpgAgent: Schema.Struct({ forward: Schema.Boolean }),
  SshAgent: Schema.Struct({ mode: Schema.Literals(["sidecar", "host"]) }),
  ...nonStructuredExtensions,
};
const wire = Schema.Struct({ AppPlan, AppliedAppPlan, ...extensions });
const admission = Schema.Struct({ CurrentExecutableAppPlan });
console.log(
  JSON.stringify({
    ...getJsonSchemaWithDeprecations(wire),
    "x-native-filters": [
      ...new Set([...unrepresentedFilters(wire.ast), ...unrepresentedFilters(admission.ast)]),
    ].sort(),
  }),
);
