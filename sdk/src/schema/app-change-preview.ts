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

const service = Schema.String.annotate({ description: "Service the entry is about." });

export const PreviewedService = Schema.Union([
  Schema.Struct({
    service,
    action: Schema.Literals(["keep", "start", "create", "idle"]).annotate({
      description:
        "`keep` leaves the container running, `start` starts the existing container, `create` makes a new one, and `idle` is a one-shot job that does not run.",
    }),
  }),
  Schema.Struct({
    service,
    action: Schema.Literal("replace").annotate({ description: "Lando replaces the container." }),
    reason: Schema.Union([ServiceReplacementReason, Schema.Literal("file-sync")]).annotate({
      description:
        "Why Lando replaces the container. `file-sync` means the app's accelerated file sync changed; the other values are the ones a start reports.",
    }),
    changedSettings: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "Names of the settings that changed since the last start, such as `environment.API_URL`, never their values. Absent when Lando has no record of that start or finds no named difference.",
    }),
  }),
  Schema.Struct({
    service,
    action: Schema.Literal("undecided").annotate({
      description: "Lando cannot know yet whether it replaces the container.",
    }),
    otherwise: Schema.Literals(["keep", "start", "idle"]).annotate({
      description: "What happens when every open fact turns out to be unchanged.",
    }),
    open: Schema.NonEmptyArray(ServiceChangeFact).annotate({
      description: "What Lando finds out only during the real command.",
    }),
  }),
  Schema.Struct({
    service,
    action: Schema.Literal("unknown").annotate({
      description: "The containers could not be read, so Lando cannot say what happens.",
    }),
  }),
]).annotate({ description: "What the command would do to one planned service." });
export type PreviewedService = typeof PreviewedService.Type;

export const PreviewedSecret = Schema.Struct({
  name: Schema.String.annotate({
    description: "The secret reference, host file path, or host variable name; never a value.",
  }),
  source: Schema.Literals(["store", "host-file", "host-variable"]).annotate({
    description: "Where Lando reads the secret from.",
  }),
  store: Schema.optionalKey(Schema.String).annotate({
    description:
      "For `store`, the scheme of the reference, or the default store id. Absent when neither is known.",
  }),
  services: Schema.Array(Schema.String).annotate({ description: "Services that need the secret." }),
  needed: Schema.Literals(["yes", "maybe"]).annotate({
    description: "`maybe` when it depends on something Lando cannot know yet.",
  }),
  status: Schema.Literals(["available", "missing", "unchecked"]).annotate({
    description:
      "Only host files, host variables, and the `env` store are read. A secret from any other store is `unchecked`.",
  }),
  message: Schema.optionalKey(Schema.String).annotate({ description: "Why the secret is missing." }),
  remediation: Schema.optionalKey(Schema.String).annotate({
    description: "How to provide a missing secret.",
  }),
}).annotate({ description: "One secret the command needs, by name." });
export type PreviewedSecret = typeof PreviewedSecret.Type;

export const PreviewNote = Schema.Struct({
  code: Schema.Literals([
    "runtime-not-observed",
    "events-not-run",
    "data-version-unchecked",
    "unfinished-start",
    "certificate-renewal",
    "secret-file-can-appear",
  ]).annotate({ description: "Stable code for the note." }),
  message: Schema.String.annotate({ description: "What the preview cannot tell." }),
}).annotate({ description: "Something this preview leaves open." });
export type PreviewNote = typeof PreviewNote.Type;

export const PreviewAppResult = Schema.Struct({
  dryRun: Schema.Literal(true).annotate({ description: "Always true: the command changed nothing." }),
  app: Schema.String.annotate({ description: "Name of the app." }),
  operation: Schema.Literals(["start", "restart", "rebuild"]).annotate({
    description: "The command this previews.",
  }),
  runtime: Schema.Literals(["running", "idle", "unavailable"]).annotate({
    description:
      "State of the container runtime. Unless it is `running`, Lando read no container and did not start the runtime.",
  }),
  services: Schema.Array(PreviewedService).annotate({
    description: "Each planned service the command covers.",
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
    description: "Containers the command would remove because the app no longer has their service or name.",
  }),
  volumesLeftUnused: Schema.Array(Schema.String).annotate({
    description:
      "Data volumes that the last start used and no service would use after the command. Lando keeps their data.",
  }),
  secrets: Schema.Array(PreviewedSecret).annotate({
    description: "Secrets the command needs, by name and never by value.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  notes: Schema.Array(PreviewNote).annotate({ description: "What the preview cannot tell." }),
}).annotate({ description: "What start, restart, or rebuild would change; nothing was changed." });
export type PreviewAppResult = typeof PreviewAppResult.Type;
