import { CommandSpec } from "@lando/sdk/schema";
import {
  DataStoreOwnershipIntent,
  ServiceBuildAcquisition,
  ServiceBuildStepAdvisory,
  ServiceCaFileDescriptor,
} from "@lando/sdk/services";
import { Schema } from "effect";

export const SERVICE_FEATURES_EXTENSION_KEY = "@lando/core/service-features";

const [plannedUser, eachWriter] = DataStoreOwnershipIntent.members;
const tree = Schema.Union([
  Schema.Struct({ target: Schema.String, ...plannedUser.fields }),
  Schema.Struct({ target: Schema.String, ...eachWriter.fields }),
  Schema.Struct({
    target: Schema.String,
    seededOwners: plannedUser.fields.seededOwners,
    owner: Schema.optionalKey(Schema.Never),
  }),
]);
const buildStep = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  phase: Schema.String,
  command: CommandSpec,
  user: Schema.optionalKey(Schema.String),
  buildKeyInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  caFiles: Schema.optionalKey(Schema.Array(ServiceCaFileDescriptor)),
  laterStepEnvironment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  acquisitions: Schema.optionalKey(Schema.Array(ServiceBuildAcquisition)),
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
  advisory: Schema.optionalKey(ServiceBuildStepAdvisory),
});

export const ServiceFeaturesExtension = Schema.Struct({
  featureIds: Schema.optionalKey(Schema.Array(Schema.String)),
  dataTrees: Schema.optionalKey(Schema.Array(tree)),
  buildSteps: Schema.optionalKey(Schema.Array(buildStep)),
});
