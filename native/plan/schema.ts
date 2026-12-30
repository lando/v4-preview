import { Schema } from "effect";
import { COMMAND_SUPERVISION_MODE } from "../../container-runtime/src/command-supervision.ts";
import { EnvironmentSettings } from "../../container-runtime/src/create-fingerprint.ts";
import { CertsProvenance } from "../../engine/src/operations/info-service-metadata.ts";
import { EffectiveToolingPlan } from "../../engine/src/planner/effective-tooling.ts";
import { InvocationAuthorityExtension } from "../../engine/src/planner/invocation-authority.ts";
import { RouteHostnameEnvExtension } from "../../engine/src/planner/route-hostname-env.ts";
import { ServiceFeaturesExtension } from "../../engine/src/planner/service-features-extension.ts";
import { GpgAgentPlanExtension } from "../../engine/src/subsystems/gpg-agent/intent.ts";
import { SshAgentPlanExtension } from "../../engine/src/subsystems/ssh/intent.ts";
import { InvocationSite } from "../../landofile/src/invocation-sites.ts";
import { DependencyEnvironmentJob } from "../../sdk/src/schema/dependency-environment.ts";
import { AppPlan, AppliedAppPlan, CurrentExecutableAppPlan } from "../../sdk/src/schema/index.ts";
import { getJsonSchemaWithDeprecations } from "../../sdk/src/schema/json-schema-deprecations.ts";
import { unrepresentedFilters } from "./filter-audit.ts";

// The invocation evaluator owns the recursive expression AST and captured values.
const invocation = Schema.Struct({
  ...InvocationSite.fields,
  template: Schema.Unknown,
  captures: Schema.Record(Schema.String, Schema.Unknown),
});
const extensions = {
  ServiceFeatures: ServiceFeaturesExtension,
  EffectiveTooling: EffectiveToolingPlan,
  InvocationAuthority: Schema.Struct({
    ...InvocationAuthorityExtension.fields,
    sites: Schema.Array(invocation),
    environmentSites: Schema.optionalKey(Schema.Array(invocation)),
  }),
  EnvironmentKeys: EnvironmentSettings,
  RouteHostnameEnvironment: RouteHostnameEnvExtension,
  DependencyEnvironment: DependencyEnvironmentJob,
  GpgAgent: GpgAgentPlanExtension,
  SshAgent: SshAgentPlanExtension,
  CommandSupervision: Schema.Literal(COMMAND_SUPERVISION_MODE),
  CertsProvenance,
};
const wire = Schema.Struct({ AppPlan, AppliedAppPlan, ...extensions });
const admission = Schema.Struct({ CurrentExecutableAppPlan });
export const buildWireSchemaJson = (): string =>
  JSON.stringify({
    ...getJsonSchemaWithDeprecations(wire),
    "x-native-filters": [
      ...new Set([...unrepresentedFilters(wire.ast), ...unrepresentedFilters(admission.ast)]),
    ].sort(),
  });

if (import.meta.main) console.log(buildWireSchemaJson());
