import { Schema } from "effect";

import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { ServiceReplacementReason } from "./service-info.ts";

/**
 * Something `apply` can still settle in more than one way, so whether it replaces the container is not
 * known yet: the image a build or pull gives, the host-proxy or agent session a container binds, the
 * public URLs in its environment, the private copies of mounted files, the content of its secret
 * files, or whether a host port Lando chose earlier is still free. `other-settings` accompanies such a
 * fact when no record of the container tells whether its remaining settings changed.
 */
export const ServiceChangeFact = Schema.Literals([
  "image-build",
  "host-proxy",
  "agent-forwarding",
  "route-urls",
  "private-file-copies",
  "secret-files",
  "host-port",
  "other-settings",
]);
export type ServiceChangeFact = typeof ServiceChangeFact.Type;

const service = Schema.String.annotate({ description: "Service name." });

export const PreviewedService = Schema.Union([
  Schema.Struct({
    service,
    action: Schema.Literals(["keep", "start", "create", "idle"]).annotate({
      description:
        "`start` uses the existing container, `create` makes one, and `idle` is a one-shot job that does not run.",
    }),
  }),
  Schema.Struct({
    service,
    action: Schema.Literal("replace").annotate({ description: "Lando makes a new container." }),
    reason: Schema.Union([ServiceReplacementReason, Schema.Literal("file-sync")]).annotate({
      description: "Why. `file-sync`: the app's accelerated file sync changed.",
    }),
    changedSettings: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "Names of the settings that changed, such as `environment.API_URL`, when Lando knows them.",
    }),
  }),
  Schema.Struct({
    service,
    action: Schema.Literal("undecided").annotate({
      description: "Lando does not know yet.",
    }),
    otherwise: Schema.Literals(["keep", "start", "idle"]).annotate({
      description: "What happens if nothing in `open` changed.",
    }),
    open: Schema.NonEmptyArray(ServiceChangeFact).annotate({
      description: "What only the real command finds out.",
    }),
  }),
  Schema.Struct({
    service,
    action: Schema.Literal("unknown").annotate({
      description: "A note says why.",
    }),
  }),
]);
export type PreviewedService = typeof PreviewedService.Type;

export const PreviewedSecret = Schema.Struct({
  name: Schema.String.annotate({
    description: "The secret reference, host file path, or host variable name; never a value.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  source: Schema.Literals(["store", "host-file", "host-variable"]).annotate({
    description: "Where Lando reads the secret from.",
  }),
  store: Schema.optionalKey(Schema.String).annotate({
    description:
      "For `store`, the scheme of the reference, or the default store id. Absent when neither is known.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  services: Schema.Array(Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: true })).annotate({
    description: "Services that need the secret.",
  }),
  needed: Schema.Literals(["yes", "maybe"]).annotate({
    description: "`maybe` when it depends on something Lando cannot know yet.",
  }),
  status: Schema.Literals(["available", "missing", "unchecked"]).annotate({
    description:
      "Only host files, host variables, and the `env` store are read. A secret from any other store is `unchecked`.",
  }),
  message: Schema.optionalKey(Schema.String).annotate({
    description: "Why the secret is missing.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  remediation: Schema.optionalKey(Schema.String).annotate({
    description: "How to provide a missing secret.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
}).annotate({
  description: "`status` of the secret `name`: `available`, `missing`, or `unchecked`.",
});
export type PreviewedSecret = typeof PreviewedSecret.Type;

export const PreviewNote = Schema.Struct({
  code: Schema.Literals([
    "runtime-not-observed",
    "provider-cannot-preview",
    "events-not-run",
    "data-version-unchecked",
    "volume-owner-unchecked",
    "unfinished-start",
    "certificate-renewal",
    "secret-file-can-appear",
    "build-input-can-appear",
  ]).annotate({ description: "Stable code for the note." }),
  message: Schema.String.annotate({ description: "The note in plain words." }),
}).annotate({ description: "A stable `code` and a `message`." });
export type PreviewNote = typeof PreviewNote.Type;

export const PreviewAppResult = Schema.Struct({
  dryRun: Schema.Literal(true).annotate({ description: "Nothing was changed." }),
  app: Schema.String.annotate({ description: "Name of the app." }),
  operation: Schema.Literals(["start", "restart", "rebuild"]).annotate({
    description: "The command this previews.",
  }),
  runtime: Schema.Literals(["running", "idle", "unavailable"]).annotate({
    description: "Container runtime. Lando reads containers only when it is `running`.",
  }),
  services: Schema.Array(PreviewedService).annotate({
    description: "What the command would do to each service it covers.",
  }),
  imageBuilds: Schema.Array(Schema.String).annotate({
    description: "Services whose image Lando would build first.",
  }),
  removed: Schema.Array(
    Schema.Struct({
      service: Schema.String.annotate({ description: "Service the container belongs to." }),
      earlierApp: Schema.optionalKey(Schema.String).annotate({
        description: "The app's earlier name, when the container still runs under it.",
      }),
      observed: Schema.Boolean.annotate({
        description: "`false` when only Lando's record of the last start names it.",
      }),
    }),
  ).annotate({
    description:
      "Containers the command would remove, by `service`: the app dropped the service or changed its name.",
  }),
  volumesLeftUnused: Schema.Array(Schema.String).annotate({
    description: "Data volumes left without a service. Lando keeps their data.",
  }),
  secrets: Schema.Array(PreviewedSecret).annotate({
    description: "Secrets the command needs, by name only.",
  }),
  notes: Schema.Array(PreviewNote).annotate({
    description: "What else happens or stays open.",
  }),
}).annotate({ description: "What start, restart, or rebuild would change; nothing was changed." });
export type PreviewAppResult = typeof PreviewAppResult.Type;
