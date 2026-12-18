import { Schema } from "effect";

export const DataRootResource = Schema.Struct({
  kind: Schema.Literals(["container", "network"]).annotate({
    description: "Native object kind addressed by its data-root label.",
  }),
  id: Schema.NonEmptyString.annotate({
    description: "Native container or network identifier.",
  }),
  name: Schema.NonEmptyString.annotate({
    description: "Native container or network name.",
  }),
  dataRoot: Schema.NonEmptyString.annotate({
    description: "The dev.lando.data-root label value verbatim, not validated as a path.",
  }),
  app: Schema.optionalKey(Schema.String).annotate({
    description: "Value of the dev.lando.app label when present.",
  }),
  service: Schema.optionalKey(Schema.String).annotate({
    description: "Value of the dev.lando.service label when present.",
  }),
  running: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether a container is running; containers only.",
  }),
}).annotate({
  identifier: "DataRootResource",
  description:
    "A container or network carrying a dev.lando.data-root label, as the provider lists and removes it by native id.",
});
export type DataRootResource = typeof DataRootResource.Type;

export const DataRootResourceRemoval = Schema.Literals(["removed", "absent", "changed"]).annotate({
  identifier: "DataRootResourceRemoval",
  title: "Data Root Resource Removal",
  description:
    "Outcome of removing one data-root-labeled resource: removed, already absent, or changed before removal.",
});
export type DataRootResourceRemoval = typeof DataRootResourceRemoval.Type;
